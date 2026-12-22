use crate::budget::ByteBudget;
use crate::framing::{Frame, LineDecoder};
use crate::requests::RpcId;
use serde::{Deserialize, Serialize};
use serde_json::{value::RawValue, Value};
use std::path::Path;

pub const METADATA_MAX: usize = 64 * 1024;
pub const WATCH_PAYLOAD_MAX: usize = 2 * 1024 * 1024;
pub const ATTACH_MAX: usize = 16 * 1024;
pub const MESSAGE_MAX: usize = 8 * 1024 * 1024;
pub const CONTROL_MAX: usize = MESSAGE_MAX + METADATA_MAX;
pub const CHECKPOINT_MAX: usize = 16 * 1024 * 1024 + METADATA_MAX;
pub const BUFFER_MAX: usize = 16 * 1024 * 1024;
pub const MAX_PENDING: usize = 16;
pub const REQUEST_TOKEN_LEN: usize = 48;
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeIdentity {
    pub hash: String,
    pub installed_runtime_root: String,
    pub mcp_version: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimePaths {
    pub state_root: String,
    pub metadata_directory: String,
    pub metadata_path: String,
    pub error_path: String,
    pub lock_path: String,
    pub socket_directory: String,
    pub socket_path: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineConfig {
    pub exec_path: String,
    pub entry: String,
    pub cwd: String,
    #[serde(default, deserialize_with = "optional_mmap_threshold", skip_serializing_if = "Option::is_none")]
    pub mmap_threshold_bytes: Option<u32>,
}
fn optional_mmap_threshold<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<u32>, D::Error> {
    u32::deserialize(deserializer).map(Some)
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPolicy {
    pub workspace_roots: Vec<String>,
    pub allow_broad_roots: bool,
    pub allow_implicit_broad_container_root: bool,
    pub auto_index_on_start: bool,
    pub compact_tool_profile: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedLease {
    pub path: String,
    pub lease_id: String,
    pub pid: u32,
    pub boot_id: String,
    pub process_start_time: String,
    pub runtime_root: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub protocol_version: u32,
    pub runtime: RuntimeIdentity,
    pub paths: RuntimePaths,
    pub engine: EngineConfig,
    pub session: SessionPolicy,
    pub idle_ms: u64,
    pub managed_lease: Option<ManagedLease>,
}
impl Bootstrap {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() > METADATA_MAX { return Err("native bootstrap exceeds its byte limit".into()); }
        let value: Self = serde_json::from_slice(bytes).map_err(|e| format!("invalid native bootstrap: {e}"))?;
        if value.protocol_version != crate::protocol_version() || !is_hex(&value.runtime.hash, 64)
            || value.runtime.mcp_version.is_empty() || value.runtime.mcp_version.len() > 128
            || value.idle_ms == 0 || value.idle_ms > 3_600_000 {
            return Err("invalid native bootstrap identity or bounds".into());
        }
        if value.engine.mmap_threshold_bytes.is_some_and(|bytes| bytes == 0 || bytes > i32::MAX as u32) {
            return Err("invalid native engine allocation threshold".into());
        }
        for path in [&value.runtime.installed_runtime_root, &value.paths.state_root,
            &value.paths.metadata_directory, &value.paths.metadata_path, &value.paths.error_path,
            &value.paths.lock_path, &value.paths.socket_directory, &value.paths.socket_path,
            &value.engine.exec_path, &value.engine.entry, &value.engine.cwd] {
            if !absolute(path) { return Err("native bootstrap paths must be absolute without NUL".into()); }
        }
        if value.paths.socket_path.len() + ".control".len() >= 108
            || value.session.workspace_roots.iter().any(|path| !absolute(path)) {
            return Err("invalid native socket or workspace path".into());
        }
        if let Some(lease) = &value.managed_lease {
            if !absolute(&lease.path) || !absolute(&lease.runtime_root) || lease.lease_id.is_empty()
                || lease.pid == 0 || lease.boot_id.is_empty() || lease.process_start_time.is_empty() {
                return Err("invalid managed lease identity".into());
            }
        }
        Ok(value)
    }
}
pub fn absolute(path: &str) -> bool { Path::new(path).is_absolute() && !path.contains('\0') }
pub fn is_hex(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Envelope<'a> {
    pub protocol_version: u32,
    pub engine_epoch: u64,
    #[serde(borrow)]
    pub request_id: &'a RawValue,
    #[serde(rename = "type")]
    pub kind: &'a str,
    #[serde(borrow)]
    pub payload: &'a RawValue,
}
impl Envelope<'_> {
    pub fn correlation(&self) -> Result<Option<String>, String> {
        let value: Option<String> = serde_json::from_str(self.request_id.get()).map_err(|_| "invalid control request ID")?;
        if value.as_ref().is_some_and(|id| id.is_empty() || id.len() > 128) {
            return Err("invalid control request ID length".into());
        }
        Ok(value)
    }
    pub fn value(&self) -> Result<Value, String> {
        serde_json::from_str(self.payload.get()).map_err(|e| e.to_string())
    }
}
pub fn parse_header(bytes: &[u8], epoch: u64) -> Result<Envelope<'_>, String> {
    let envelope: Envelope<'_> = serde_json::from_slice(bytes).map_err(|e| format!("invalid native control header: {e}"))?;
    if envelope.protocol_version != crate::protocol_version() || envelope.engine_epoch != epoch
        || epoch == 0 || epoch > MAX_SAFE_INTEGER {
        return Err("native control protocol/epoch mismatch".into());
    }
    if !matches!(envelope.kind, "engine.ready" | "engine.plan" | "engine.shutdown" | "session.open" | "session.restore"
        | "session.ready" | "session.message" | "session.settled" | "session.close" | "error" | "prepare_hibernate"
        | "hibernate_prepared" | "commit_hibernate" | "hibernate_committed" | "abort_hibernate" | "restore_checkpoint"
        | "restored" | "watch.replace" | "watch.upsert" | "watch.remove" | "watch.event" | "watch.ack") {
        return Err("unknown native control message type".into());
    }
    envelope.correlation()?;
    // A settlement carries the original RPC ID, which can exceed metadata size.
    // Watch manifests and hibernation checkpoints carry directory lists across active roots.
    let header_limit = if matches!(envelope.kind, "session.message" | "session.settled") {
        CONTROL_MAX
    } else if matches!(envelope.kind, "watch.replace" | "watch.upsert" | "watch.remove" | "watch.ack"
        | "hibernate_prepared" | "restore_checkpoint") {
        WATCH_PAYLOAD_MAX
    } else {
        METADATA_MAX
    };
    if !envelope.payload.get().starts_with('{') || bytes.len() > header_limit {
        return Err("invalid or oversized native control metadata".into());
    }
    Ok(envelope)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMessage<'a> {
    pub session_id: &'a str,
    #[serde(borrow)]
    pub message: &'a RawValue,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSettlement<'a> {
    pub session_id: &'a str,
    pub request_id: Value,
    pub request_token: &'a str,
    pub reason: &'a str,
}

pub fn raw_slice(frame: &Frame, raw: &RawValue) -> Result<Frame, String> {
    let start = (raw.get().as_ptr() as usize).checked_sub(frame.bytes().as_ptr() as usize)
        .ok_or("raw JSON is outside its owned frame")?;
    frame.slice(start..start.checked_add(raw.get().len()).ok_or("raw JSON range overflow")?)
}

#[derive(Debug)]
pub enum RpcKind { Request(RpcId), Response(RpcId), Notification }
pub struct RpcInfo { pub kind: RpcKind, pub method: Option<String>, pub successful: bool }
fn present_raw<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<&'de RawValue>, D::Error> {
    <&'de RawValue>::deserialize(deserializer).map(Some)
}
#[derive(Deserialize)]
struct Rpc<'a> {
    jsonrpc: &'a str,
    #[serde(borrow, default, deserialize_with = "present_raw")]
    id: Option<&'a RawValue>,
    method: Option<&'a str>,
    #[serde(borrow, default, deserialize_with = "present_raw")]
    result: Option<&'a RawValue>,
    #[serde(borrow, default, deserialize_with = "present_raw")]
    error: Option<&'a RawValue>,
}
pub fn inspect_rpc(bytes: &[u8]) -> Result<RpcInfo, String> {
    if bytes.len() > MESSAGE_MAX { return Err("JSON-RPC message exceeds byte limit".into()); }
    let rpc: Rpc<'_> = serde_json::from_slice(bytes).map_err(|e| format!("invalid JSON-RPC frame: {e}"))?;
    if rpc.jsonrpc != "2.0" { return Err("invalid JSON-RPC version".into()); }
    let id = rpc.id.map(|raw| serde_json::from_str::<Value>(raw.get()).map_err(|e| e.to_string())
        .and_then(|value| RpcId::from_value(&value))).transpose()?;
    let kind = if rpc.method.is_some() {
        if rpc.result.is_some() || rpc.error.is_some() { return Err("request also has response fields".into()); }
        match id { Some(id) => RpcKind::Request(id), None => RpcKind::Notification }
    } else {
        if rpc.result.is_some() == rpc.error.is_some() { return Err("response must have exactly one result or error".into()); }
        RpcKind::Response(id.ok_or("response is missing its request ID")?)
    };
    Ok(RpcInfo { kind, method: rpc.method.map(str::to_owned), successful: rpc.error.is_none() })
}

pub struct ControlFrame { pub header: Frame, pub body: Option<Frame> }
struct PendingBody { header: Frame, bytes: Vec<u8>, reservation: crate::budget::Reservation, expected: usize }
pub struct ControlDecoder {
    epoch: u64,
    line: LineDecoder,
    body_budget: ByteBudget,
    pending: Option<PendingBody>,
    failed: bool,
}
impl ControlDecoder {
    pub fn new(epoch: u64, budget: ByteBudget, body_budget: ByteBudget) -> Self {
        Self { epoch, line: LineDecoder::new(CONTROL_MAX, budget), body_budget, pending: None, failed: false }
    }
    pub fn partial_bytes(&self) -> usize {
        self.line.partial_bytes() + self.pending.as_ref().map_or(0, |pending| pending.header.len() + pending.bytes.len())
    }
    /// The pending raw body is reserved in body_budget, never the shared frame budget.
    pub fn buffered_bytes(&self) -> usize {
        self.line.partial_bytes() + self.pending.as_ref().map_or(0, |pending| pending.header.len())
    }
    pub fn feed(&mut self, input: &[u8], mut deliver: impl FnMut(ControlFrame) -> Result<(), String>) -> Result<(), String> {
        if self.failed { return Err("native control decoder is closed".into()); }
        let result = self.consume(input, &mut deliver);
        if result.is_err() { self.failed = true; self.pending = None; }
        result
    }
    fn consume(&mut self, mut input: &[u8], deliver: &mut impl FnMut(ControlFrame) -> Result<(), String>) -> Result<(), String> {
        while !input.is_empty() {
            if let Some(pending) = &mut self.pending {
                let count = (pending.expected - pending.bytes.len()).min(input.len());
                pending.bytes.extend_from_slice(&input[..count]);
                input = &input[count..];
                if pending.bytes.len() == pending.expected {
                    let pending = self.pending.take().unwrap();
                    deliver(ControlFrame { header: pending.header, body: Some(Frame::from_reserved(pending.bytes, pending.reservation)) })?;
                }
                continue;
            }
            let count = input.iter().position(|b| *b == b'\n').map_or(input.len(), |n| n + 1);
            let mut complete = None;
            self.line.feed(&input[..count], |frame| { complete = Some(frame); Ok(()) })?;
            input = &input[count..];
            if let Some(header) = complete {
                let envelope = parse_header(header.bytes(), self.epoch)?;
                let length = if envelope.kind == "hibernate_prepared" || envelope.kind == "restore_checkpoint" {
                    let payload = envelope.value()?;
                    let checkpoint = if envelope.kind == "hibernate_prepared" { &payload["checkpoint"] } else { &payload };
                    let length = checkpoint["byteLength"].as_u64().filter(|n| *n <= CHECKPOINT_MAX as u64)
                        .ok_or("invalid or oversized checkpoint body length")? as usize;
                    Some(length)
                } else { None };
                match length {
                    None => deliver(ControlFrame { header, body: None })?,
                    Some(0) => deliver(ControlFrame { header, body: Some(Frame::from_vec(Vec::new(), &self.body_budget)?) })?,
                    Some(expected) => {
                        let reservation = self.body_budget.reserve(expected)?;
                        let mut bytes = Vec::new();
                        bytes.try_reserve_exact(expected).map_err(|e| format!("cannot reserve bounded checkpoint: {e}"))?;
                        self.pending = Some(PendingBody { header, bytes, reservation, expected });
                    }
                }
            }
        }
        Ok(())
    }
    pub fn finish(&self) -> Result<(), String> {
        if self.failed || self.pending.is_some() { return Err("EOF in native checkpoint body".into()); }
        self.line.finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn header(kind: &str, payload: Value) -> Vec<u8> {
        serde_json::to_vec(&json!({"protocolVersion": crate::protocol_version(), "engineEpoch": 3, "requestId": null, "type": kind, "payload": payload})).unwrap()
    }
    fn bootstrap_with_mmap_threshold(threshold: Option<Value>) -> Value {
        let mut value = json!({
            "protocolVersion": crate::protocol_version(),
            "runtime": { "hash": "a".repeat(64), "installedRuntimeRoot": "/tmp/runtime", "mcpVersion": "fixture" },
            "paths": { "stateRoot": "/tmp/state", "metadataDirectory": "/tmp/state/meta",
                "metadataPath": "/tmp/state/meta/host.json", "errorPath": "/tmp/state/meta/error.json",
                "lockPath": "/tmp/state/meta/lock", "socketDirectory": "/tmp/state/sockets",
                "socketPath": "/tmp/state/sockets/run.sock" },
            "engine": { "execPath": "/usr/bin/node", "entry": "/tmp/runtime/engine.js", "cwd": "/tmp/runtime" },
            "session": { "workspaceRoots": ["/tmp/workspace"], "allowBroadRoots": false,
                "allowImplicitBroadContainerRoot": false, "autoIndexOnStart": false, "compactToolProfile": false },
            "idleMs": 60_000
        });
        if let Some(threshold) = threshold { value["engine"]["mmapThresholdBytes"] = threshold; }
        value
    }
    #[test]
    fn mmap_threshold_is_optional_and_round_trips_one_bounded_integer() {
        let absent = Bootstrap::parse(&serde_json::to_vec(&bootstrap_with_mmap_threshold(None)).unwrap()).unwrap();
        assert!(serde_json::to_value(absent).unwrap()["engine"].get("mmapThresholdBytes").is_none());
        for threshold in [1, 131_072, i32::MAX] {
            let value = Bootstrap::parse(&serde_json::to_vec(&bootstrap_with_mmap_threshold(Some(json!(threshold)))).unwrap()).unwrap();
            assert_eq!(serde_json::to_value(value).unwrap()["engine"]["mmapThresholdBytes"], threshold);
        }
    }
    #[test]
    fn mmap_threshold_rejects_non_integer_nonpositive_and_out_of_range_values() {
        for threshold in [json!(null), json!(0), json!(-1), json!(2_147_483_648_u64),
            json!(1.5), json!("131072"), json!(true), json!([]), json!({})] {
            let bytes = serde_json::to_vec(&bootstrap_with_mmap_threshold(Some(threshold.clone()))).unwrap();
            assert!(Bootstrap::parse(&bytes).is_err(), "invalid threshold was accepted: {threshold}");
        }
    }
    #[test]
    fn mismatched_epoch_and_unknown_type_fail_before_dispatch() {
        assert!(parse_header(&header("engine.ready", json!({})), 4).is_err());
        assert!(parse_header(&header("invented", json!({})), 3).is_err());
    }
    #[test]
    fn cancellation_settlement_uses_the_current_epoch_and_known_private_direction() {
        let bytes = header("session.settled", json!({
            "sessionId": "a".repeat(48), "requestId": 7, "requestToken": "b".repeat(48), "reason": "cancelled"
        }));
        assert!(parse_header(&bytes, 3).is_ok());
        assert!(parse_header(&bytes, 4).is_err(), "a previous engine cannot settle current work");
    }
    #[test]
    fn raw_checkpoint_can_include_newlines_without_becoming_messages() {
        let budget = ByteBudget::new(4096);
        let bodies = ByteBudget::new(128);
        let mut decoder = ControlDecoder::new(3, budget.clone(), bodies.clone());
        let mut bytes = header("hibernate_prepared", json!({"checkpoint":{"byteLength":5}}));
        bytes.push(b'\n'); bytes.extend_from_slice(b"a\n\0bc");
        bytes.extend(header("restored", json!({"checkpointId":"one"}))); bytes.push(b'\n');
        let mut frames = Vec::new();
        for chunk in bytes.chunks(3) { decoder.feed(chunk, |frame| { frames.push(frame); Ok(()) }).unwrap(); }
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].body.as_ref().unwrap().bytes(), b"a\n\0bc");
        assert!(decoder.finish().is_ok());
        assert_eq!(bodies.used(), 5);
        drop(frames);
        assert_eq!(bodies.used(), 0);
    }
    #[test]
    fn partial_and_oversized_checkpoint_never_count_as_drained() {
        for length in [4, CHECKPOINT_MAX + 1] {
            let mut decoder = ControlDecoder::new(3, ByteBudget::new(4096), ByteBudget::new(CHECKPOINT_MAX));
            let mut bytes = header("hibernate_prepared", json!({"checkpoint":{"byteLength":length}}));
            bytes.extend_from_slice(b"\nx");
            let result = decoder.feed(&bytes, |_| Ok(()));
            if length > CHECKPOINT_MAX { assert!(result.is_err()); } else { assert!(result.is_ok()); }
            assert!(decoder.finish().is_err());
        }
    }
    #[test]
    fn partial_checkpoint_separates_shared_header_from_reserved_raw_body() {
        let budget = ByteBudget::new(4096);
        let bodies = ByteBudget::new(128);
        let mut decoder = ControlDecoder::new(3, budget.clone(), bodies.clone());
        let mut bytes = header("hibernate_prepared", json!({"checkpoint":{"byteLength":8}}));
        let header_length = bytes.len();
        bytes.extend_from_slice(b"\nabc");
        decoder.feed(&bytes, |_| panic!("partial body must not be delivered")).unwrap();
        assert_eq!(decoder.buffered_bytes(), header_length);
        assert_eq!(decoder.partial_bytes(), header_length + 3);
        assert_eq!(budget.used(), header_length);assert_eq!(bodies.used(), 8);
        assert!(decoder.finish().is_err());
        let mut completed = None;
        decoder.feed(b"defgh", |frame| { completed = Some(frame); Ok(()) }).unwrap();
        assert_eq!(decoder.buffered_bytes(), 0);assert_eq!(decoder.partial_bytes(), 0);
        assert_eq!(completed.as_ref().unwrap().body.as_ref().unwrap().bytes(), b"abcdefgh");
        assert_eq!(bodies.used(), 8);
        drop(completed);assert_eq!(budget.used(), 0);assert_eq!(bodies.used(), 0);
    }
    #[test]
    fn nested_message_slice_retains_one_charge_and_original_bytes() {
        let budget = ByteBudget::new(4096);
        let original = Frame::from_vec(header("session.message", json!({"sessionId":"a","message":{"jsonrpc":"2.0","id":1,"method":"ping"}})), &budget).unwrap();
        let size = original.len();
        let envelope = parse_header(original.bytes(), 3).unwrap();
        let payload: SessionMessage<'_> = serde_json::from_str(envelope.payload.get()).unwrap();
        let message = raw_slice(&original, payload.message).unwrap();
        assert!(matches!(inspect_rpc(message.bytes()).unwrap().kind, RpcKind::Request(_)));
        drop(original);
        assert_eq!(budget.used(), size);
        drop(message);
        assert_eq!(budget.used(), 0);
    }
    #[test]
    fn null_result_is_a_valid_response_and_is_not_missing() {
        assert!(matches!(inspect_rpc(br#"{"jsonrpc":"2.0","id":1,"result":null}"#).unwrap().kind, RpcKind::Response(_)));
    }
    #[test]
    fn invalid_rpc_shapes_are_rejected_without_weakening_id_types() {
        for bytes in [r#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":1,"result":{},"error":{}}"#,
            r#"{"jsonrpc":"1.0","method":"ping"}"#, r#"[]"#] {
            assert!(inspect_rpc(bytes.as_bytes()).is_err(), "{bytes}");
        }
    }
}
