# Native runtime transport

The Rust process owns transport, process identity, quiescence, byte bounds, and
opaque checkpoint custody. The Node engine owns the MCP SDK, authorization,
root policy, continuation semantics, providers, mutation leases, and publication.

The protocol integer is defined once as SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION
in Core's runtime contract. The native build injects the environment variable
with the same name; this crate does not define a second version literal.

## Launch and public connection

The normal JavaScript launcher derives the existing runtime identity and session
policy, then replaces its process with the native binary's relay mode.
SATORI_NATIVE_BOOTSTRAP contains this JSON (maximum 64 KiB):

~~~ts
type Bootstrap = {
  protocolVersion: number;
  runtime: {
    hash: string;                 // existing shared runtime identity, 64 hex
    installedRuntimeRoot: string;
    mcpVersion: string;
  };
  paths: {
    stateRoot: string;
    metadataDirectory: string;
    metadataPath: string;
    errorPath: string;
    lockPath: string;
    socketDirectory: string;
    socketPath: string;
  };
  engine: {
    execPath: string; entry: string; cwd: string;
    mmapThresholdBytes?: number; // integer 1..2147483647; absent preserves inherited policy
  };
  session: SessionPolicy;
  idleMs: number;
  managedLease?: {
    path: string;
    leaseId: string;
    pid: number;
    bootId: string;
    processStartTime: string;
    runtimeRoot: string;
  };
};
type SessionPolicy = {
  workspaceRoots: string[];
  allowBroadRoots: boolean;
  allowImplicitBroadContainerRoot: boolean;
  autoIndexOnStart: boolean;
  compactToolProfile: boolean;
};
~~~

All filesystem paths are absolute. Native code does not resolve or broaden root
authorization. The inherited environment remains the engine's configuration
authority; credentials are not serialized into diagnostic output.

The optional engine allocation threshold is selected by the Core/Node bootstrap
only when the user has no explicit threshold or corresponding glibc tunable.
Rust has no default threshold. When the field is present, it sets
MALLOC_MMAP_THRESHOLD_ and SATORI_NATIVE_ENGINE_MMAP_DEFAULT=1 only on the engine
command. An inherited internal marker is always cleared before this step.
The Node engine validates and removes the injected default and marker from its
mutable environment before constructing providers or spawning children.
Broker and relay environments remain unchanged; an absent field preserves the
user's engine allocation settings. Explicit null, non-integers, zero and values
outside the stated bound are rejected.

The relay preserves the managed process title in argv[0], independently of the
executable path: satori-mcp:<existing cohort token prefix>. execve preserves
the PID and process start time. Managed-lease cleanup must match leaseId, PID,
bootId, processStartTime, runtimeRoot, and the observed file identity.

The shared transport byte budget is 16 MiB across queued frames, partial input,
request-ID storage, initialization transcripts, and opaque restore headers. The
separate opaque checkpoint body bound is 16 MiB + 64 KiB. Sessions are capped at
64, matching the Node owner. Each retained initialization transcript is capped
at 48 KiB so it fits the 64 KiB restore header with policy/owner metadata; an
oversized transcript closes its owning session without closing peers.

When a systemd user manager is available, the relay starts the broker in a
transient user scope so stopping the first client's unit leaves other sessions
connected. The engine inherits the broker's scope. If the manager or
`systemd-run` is unavailable or rejects the request, the relay falls back to
the detached launch, which cannot protect against caller cgroup shutdown.

The public socket retains the existing shared attach request/response fields.
The response's hostPid, bootId, and processStartTime identify the broker.
An accepted attach does not imply the engine is awake. New sessions can attach
while asleep and cause one coordinated wake when work arrives. Both socket ends
verify peer UID; paths are owner-only and process identity includes boot/start
time. A random stable sessionId belongs to exactly one frontend lifetime.

## Private engine channel

The broker creates one Unix socket pair and passes the child end as fd 3.
There is no public engine socket or second cohort election. The engine starts
without a shell, with its own process group and these environment additions:

- SATORI_RUN_MODE=native-engine
- SATORI_NATIVE_CONTROL_FD=3
- SATORI_NATIVE_ENGINE_EPOCH
- SATORI_NATIVE_ENGINE_NONCE
- Existing expected runtime hash and runtime-entry environment fields.

Every control header is one UTF-8 JSON line:

~~~ts
type Envelope<T = unknown> = {
  protocolVersion: number;
  engineEpoch: number;            // positive safe integer; changes on every spawn
  requestId: string | null;       // non-null for correlated requests/replies
  type: string;
  payload: T;
};
type Initialization = {
  request: unknown;              // original JSON-RPC initialize request
  response: unknown;             // actual successful JSON-RPC initialize response
  initialized: unknown | null;   // original initialized notification, if present
} | null;
type EngineIdentity = {
  nonce: string;
  pid: number;
  bootId: string;
  processStartTime: string;
  runtimeIdentityHash: string;
};
~~~

The first engine event is engine.ready with EngineIdentity. Epoch, nonce,
PID, boot/start time and identity must match the launched child. A new epoch
cannot acknowledge an older epoch's requests. Unknown or malformed private
messages fail the channel instead of being interpreted as MCP traffic.

### Session messages

| Direction | Type | Payload |
|---|---|---|
| Broker → engine | session.open | { sessionId, policy: SessionPolicy } |
| Broker → engine | session.restore | { sessionId, policy: SessionPolicy, initialization: Initialization, state: unknown } |
| Engine → broker | session.ready | { sessionId, restored: boolean } |
| Engine → broker | engine.plan | { plans: unknown[] } (maximum 64 KiB) |
| Broker → engine | engine.shutdown | {} (uncorrelated terminal shutdown) |
| Either | session.message | { sessionId, message: JSONRPCMessage, requestToken?: string } |
| Engine → broker | session.settled | { sessionId, requestId: string or number, requestToken, reason: "cancelled" } |
| Either | session.close | { sessionId, reason: string } |
| Either, correlated failure | error | { code: string, message: string, relatedType: string } |

The message field is nested raw JSON, not a quoted JSON string. Node performs
SDK negotiation/replay and validates the same negotiated initialize result
before reporting a restored session ready. Initialization may be null for
modern request-carried negotiation; native code must not require a legacy
initialize exchange or fabricate one.

During restore, reverse SDK requests and their matching client replies can flow
so negotiation cannot deadlock. Ordinary client requests remain queued until
all restoring sessions and the checkpoint are ready. New requests after an
unexpected engine exit are not used to replay requests whose effects are
uncertain. Client and reverse request IDs are tracked separately, including
number-versus-string identity. A normal response releases its request after
delivery. Every broker-to-engine request carries a fresh request token. When
the SDK suppresses a cancelled response, the engine sends a private settlement
after the SDK handler finishes. The broker releases the pending request only
when the current attested engine, session, typed ID, and token match and no
response is queued.

### Hibernation and checkpoint custody

| Direction | Type | Payload |
|---|---|---|
| Broker → engine | prepare_hibernate | { quiesceId, reason: "idle" or "request" or "shutdown" } |
| Engine → broker | hibernate_prepared | { quiesceId, checkpoint: CheckpointBody, sessions: Array<{sessionId: string, state: unknown}>, watchState: unknown, drain?: DrainReceipt } followed by raw body |
| Broker → engine | commit_hibernate | { quiesceId, checkpointId } |
| Engine → broker | hibernate_committed | { quiesceId, checkpointId }, same request ID, after entering accepted park custody |
| Broker → engine | abort_hibernate | { quiesceId, reason } |
| Broker → engine | restore_checkpoint | { ...CheckpointBody, expired?: true, sessionIds: string[], watchState: unknown, watches: WatchState[] } followed by raw body |
| Engine → broker | restored | { checkpointId } |

~~~ts
type DrainReceipt = {
  sessions: number;
  operations: 0;
  activeToolCalls: 0;
  watchParityReady: true;
};
type CheckpointBody = {
  checkpointId: string;
  byteLength: number;
  custodyUntilMs: number;         // engine-supplied original absolute deadline
};
~~~

The body starts immediately after the header newline and contains exactly
byteLength raw bytes. There is no extra delimiter after the body; the next byte
begins the next JSON header. The maximum body is 16 MiB + 64 KiB. No base64 or
JSON-string escaping is applied. The body is the continuation owner's
encodeSearchResultSetCheckpoint output; Rust never interprets its entries.

The prepared header, including opaque session owner bindings and host-wide
watchState, is bounded to 64 KiB. Rust does not parse either semantic state.
Checkpoint custody is staged until the matching commit. The old engine keeps
authority if preparation fails or new work aborts hibernation. Node may report
prepared only after its mutations, work, callbacks, and semantic checkpoint
are drained. Native additionally requires zero pending requests in both
directions, partial frames, queued output, and in-flight writes. No forced
shutdown counts as hibernation. The broker requires complete commit output delivery,
a matching hibernate_committed receipt, clean control-channel EOF with no partial
frame or late work, successful engine exit, and verified process-group drain
before declaring sleeping. Prepared then clean exit without consuming commit is
failure. Before the committed receipt, a correlated quiescence rejection resumes
the existing engine after explicitly reconciling session opens/closes that arrived
during the commit window; requests already sent are never replayed.

On wake, the broker sends restore_checkpoint and session restore/open messages.
Node stages the checkpoint until the specified session owners are registered,
validates disjoint scopes/owner identities, filters the checkpoint to those live
session scopes, and then replies restored. Closed-while-asleep scopes remain
unroutable bounded native custody until the next restore or original deadline.
Any session attach/close while preparing aborts preparation. Queued ordinary
requests are released only after that
reply and every required session.ready. Broker custody is released after import
acknowledgment. Original absolute entry expiry, replay reservation, owner/scope,
LRU and page offsets remain Node's authority; custody never creates a new TTL. Even an empty continuation pool uses
its real empty-entry codec body so session and watch metadata can still restore.
The watches field contains CURRENT broker observations, not the old opaque
watchState snapshot: Node must compare both before claiming source parity.
After the original custodyUntilMs has passed, the broker may discard the body
and restore with expired: true and byteLength: 0. Node validates that deadline
before restoring an empty continuation pool; session bindings and watch state
still restore. This expiry form is never used for a normal empty pool.

## Watch custody

Node supplies directories selected by its existing authorized watcher policy.
Rust does not implement ignore rules or crawl an additional scope.

~~~ts
type WatchRoot = {
  rootId: string;
  canonicalRoot: string;
  directories: string[];         // relative directory paths; "." is the root
};
type WatchState = {
  rootId: string;
  generation: number;
  dirtyEpoch: number;
  acknowledgedEpoch: number;     // last accepted parity proof, never ahead of dirtyEpoch
  coverageLost: boolean;
};
~~~

- Node sends watch.replace with { roots: WatchRoot[] }, replacing the complete
  authorized manifest. Broker replies watch.ack with
  { stage: "installed", roots: WatchState[] } and the same request ID.
- Native events send watch.event with { ...WatchState, reason: string,
  relativePath: string | null, kind: "add" | "change" | "remove" | "directory" |
  "unknown" } and request ID null. Known paths are bounded relative paths; unknown
  or unrepresentable paths require coverage loss/reconciliation. Events wake the engine promptly and overlap the existing
  Node debounce.
- After proving source parity against a post-install generation and epoch, Node
  sends watch.ack with { stage: "parity", roots: WatchState[] }.
  Broker drains queued native events before accepting a match and replies
  { stage: "parity", accepted: boolean, roots: WatchState[] }.
- Directory creation/move-in, watch removal, and inotify overflow set
  coverageLost. The gap cannot clear from a dirty counter acknowledgment alone:
  a new manifest must first be installed and Node must then prove parity at that
  generation/epoch. Events after an acknowledgment dirty the root again.
- dirtyEpoch is monotonic across manifest generations and increments on every
  replacement and coverage loss. A broker-global monotonic counter supplies
  values, so removing/re-adding a root cannot reset its epoch. Generation and
  epoch must both match an ACK; old captured epochs never clear newer gaps.
- Any authorized root with dirtyEpoch greater than acknowledgedEpoch, or with
  coverageLost, prevents preparation/commit. This includes events still waiting
  in Node's debounce timer before a mutation is admitted. An installed manifest
  is ready to observe but remains dirty until Node supplies parity.

## Owner-only diagnostics

Discovery: the diagnostic socket is paths.socketPath + ".control", also
recorded as diagnosticSocketPath in broker metadata. It uses owner-only
permissions and same-UID peer verification. One request/response per connection,
each bounded to 16 KiB:

~~~ts
type DiagnosticRequest = {
  protocolVersion: number;
  runtimeIdentityHash: string;
  challengeNonce: string;        // 48 lowercase hex characters, echoed
  command: "status" | "request-park" | "shutdown";
};
type DiagnosticResponse = {
  protocolVersion: number;
  runtimeIdentityHash: string;
  challengeNonce: string;
  accepted: boolean;
  reason?: string;
  status: {
    phase: "starting" | "restoring" | "active" | "preparing" |
      "sleeping" | "stopping" | "failed";
    broker: { pid: number; bootId: string; processStartTime: string };
    engine: {
      epoch: number; pid: number; bootId: string; processStartTime: string
    } | null;
    sessions: Array<{
      sessionId: string;
      clientPending: number;
      reversePending: number;
      inputBytes: number;
      outputBytes: number;
      partialBytes: number;
      ready: boolean;
    }>;
    bufferedBytes: number;       // pending shared-budget frontend/engine frame bytes
    ownedBufferBytes: number;    // all shared-budget custody, maximum 16 MiB
    checkpointBytes: number;    // separate raw-body reservation, maximum 16 MiB + 64 KiB
    checkpointCommitted: boolean;
    watches: WatchState[];
    inferencePlans: { epoch: number; plans: unknown[] } | null;
    lastHibernate?: {
      epoch: number;
      engine: { pid: number; bootId: string; processStartTime: string };
      quiesceId: string;
      exitedAtMs: number;
      drain?: DrainReceipt;
    };
  };
};
~~~

bufferedBytes counts queued, held, and partial frontend/engine frame bytes
charged to the shared budget. It excludes diagnostic requests/responses and
retained initialization, policy, request-ID, and checkpoint-header custody.
ownedBufferBytes reports that complete shared-budget charge, including those
retained values, diagnostic custody, and queue metadata. checkpointBytes reports
the separate raw checkpoint-body reservation, including staged/partial input,
queued transfer, and committed custody; raw bodies are excluded from both
shared counters. A zero bufferedBytes value alone is not a drain proof:
quiescence still requires pending raw-body transfers, queues, partial input,
and request ledgers to drain, and current watch parity to be clean. lastHibernate is absent until a real receipt
exists, rather than serialized as null.

Request-park uses the ordinary quiescence state machine; accepted means only
admission to that transition. Callers must observe sleeping with the old engine
gone. Busy or unsafe states are refused. Shutdown stops new admission, closes
frontend sessions through their normal engine detach/cancel path, and waits for
owned work/process drain. lastHibernate is recorded only after the matching
prepared/commit and verified engine/process-group exit. Its drain counters come
from Node after actual owner drain; they are not an independent proof that
external durable leases were released. Qualification also checks process groups
and durable owner files. Diagnostics expose no force stop or continuation
mutation operation.

## Bounds and qualification

Public attach: 16 KiB. JSON-RPC frame: 8 MiB. Pending request limit: 16 in each
direction per session. Total native input/output queues have one shared byte
accountant, including partial frames and restore/control frames. Checkpoint
custody has its separate 16 MiB + 64 KiB hard bound. The implementation must not
allocate an expanded checkpoint JSON string.

Focused native failure tests precede implementation. Release qualification uses
the normal launcher and real SDK, both qualified Linux architectures, actual
drained engine replacement, original continuation handles/pages/expiry, scoped
watch dirtiness and coverage loss, cancellation/authentication, measured PSS and
latency. The earlier disposable proof establishes only transport feasibility.
