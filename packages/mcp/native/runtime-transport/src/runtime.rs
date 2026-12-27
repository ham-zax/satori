use crate::budget::ByteBudget;
use crate::framing::{Frame, LineDecoder};
use crate::output::OutputQueue;
use crate::process;
use crate::protocol::{self, Bootstrap, ATTACH_MAX, BUFFER_MAX, MESSAGE_MAX};
use crate::unix::{self, OwnedPath, ProcessIdentity};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const ENGINE_STARTUP_TIMEOUT_DEFAULT_MS: u64 = 120_000;
pub const ATTACH_TIMEOUT_DEFAULT_MS: u64 = 180_000;
pub const TIMEOUT_MIN_MS: u64 = 1_000;
pub const TIMEOUT_MAX_MS: u64 = 600_000;

pub fn timeout_ms_from_env(name: &str, default_ms: u64, min_ms: u64, max_ms: u64) -> Duration {
    let ms = std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(default_ms)
        .clamp(min_ms, max_ms);
    Duration::from_millis(ms)
}

pub fn owned_directory(path: &str) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !metadata.is_dir() || metadata.uid() != unsafe { libc::geteuid() } || metadata.mode() & 0o077 != 0
        || fs::canonicalize(path).map_err(|e| e.to_string())? != Path::new(path) {
        return Err("native runtime requires an owner-only canonical directory".into());
    }
    Ok(())
}
pub fn read_owned_json(path: &str, maximum: usize) -> Result<Value, String> {
    let file = OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0 || metadata.len() > maximum as u64 {
        return Err("native identity record is not a bounded owner-only file".into());
    }
    let mut bytes = Vec::new();
    file.take(maximum as u64 + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() > maximum { return Err("native identity record changed beyond its bound".into()); }
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}
pub fn write_owned_json(path: &str, value: &Value) -> Result<OwnedPath, String> {
    let temporary = format!("{path}.{}.{}.tmp", std::process::id(), process::nonce()?);
    let result = (|| {
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC).open(&temporary).map_err(|e| e.to_string())?;
        serde_json::to_writer(&mut file, value).map_err(|e| e.to_string())?;
        file.write_all(b"\n").map_err(|e| e.to_string())?;
        fs::rename(&temporary, path).map_err(|e| e.to_string())?;
        OwnedPath::capture(Path::new(path)).map_err(|e| e.to_string())
    })();
    if result.is_err() { let _ = fs::remove_file(&temporary); }
    result
}
pub fn identity_from_metadata(value: &Value) -> Option<ProcessIdentity> {
    Some(ProcessIdentity {
        pid: value["hostPid"].as_u64()?.try_into().ok()?,
        boot_id: value["bootId"].as_str()?.into(),
        process_start_time: value["processStartTime"].as_str()?.into(),
    })
}
pub fn metadata_matches(value: &Value, bootstrap: &Bootstrap) -> bool {
    value["formatVersion"] == 1 && value["protocolVersion"] == crate::shared_protocol_version()
        && value["nativeProtocolVersion"] == crate::protocol_version()
        && value["sharedRuntimeIdentityHash"] == bootstrap.runtime.hash
        && value["installedRuntimeRoot"] == bootstrap.runtime.installed_runtime_root
        && value["mcpVersion"] == bootstrap.runtime.mcp_version
        && value["socketPath"] == bootstrap.paths.socket_path
}
pub fn json_frame(value: &Value, maximum: usize, budget: &ByteBudget) -> Result<Frame, String> {
    let mut bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    if bytes.len() > maximum { return Err("native output metadata exceeds its bound".into()); }
    bytes.push(b'\n'); Frame::from_vec(bytes, budget)
}
pub fn control_parts(epoch: u64, request_id: Option<&str>, kind: &str, payload: Value, budget: &ByteBudget) -> Result<Vec<Frame>, String> {
    let maximum = if matches!(kind, "watch.ack" | "restore_checkpoint" | "hibernate_prepared") {
        protocol::WATCH_PAYLOAD_MAX
    } else {
        protocol::METADATA_MAX
    };
    Ok(vec![json_frame(&json!({"protocolVersion":crate::protocol_version(),"engineEpoch":epoch,
        "requestId":request_id,"type":kind,"payload":payload}), maximum, budget)?])
}
pub fn message_parts(epoch: u64, session: &str, token: Option<&str>, message: Frame, budget: &ByteBudget) -> Result<Vec<Frame>, String> {
    // Serialize only the fixed envelope; the message remains an immutable raw slice.
    let mut prefix = Vec::new();
    let session = serde_json::to_string(session).map_err(|e| e.to_string())?;
    write!(&mut prefix, "{{\"protocolVersion\":{},\"engineEpoch\":{},\"requestId\":null,\"type\":\"session.message\",\"payload\":{{\"sessionId\":{},",
        crate::protocol_version(), epoch, session).map_err(|e| e.to_string())?;
    if let Some(token) = token {
        let token = serde_json::to_string(token).map_err(|e| e.to_string())?;
        write!(&mut prefix, "\"requestToken\":{token},").map_err(|e| e.to_string())?;
    }
    prefix.extend_from_slice(b"\"message\":");
    Ok(vec![Frame::from_vec(prefix, budget)?, message, Frame::from_vec(b"}}\n".to_vec(), budget)?])
}
pub fn poll(fds: &mut [libc::pollfd], timeout_ms: i32) -> Result<(), String> {
    let result = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout_ms) };
    if result < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
        return Err(io::Error::last_os_error().to_string());
    }
    Ok(())
}
pub fn pollfd(fd: i32, events: i16) -> libc::pollfd { libc::pollfd { fd, events, revents: 0 } }

struct ManagedLeaseGuard { expected: protocol::ManagedLease, owned: OwnedPath }
impl ManagedLeaseGuard {
    fn new(bootstrap: &Bootstrap) -> Result<Option<Self>, String> {
        let Some(expected) = &bootstrap.managed_lease else { return Ok(None); };
        let current = unix::process_identity(std::process::id()).map_err(|e| e.to_string())?.ok_or("relay has no process identity")?;
        if expected.pid != current.pid || expected.boot_id != current.boot_id || expected.process_start_time != current.process_start_time {
            return Err("managed lease does not identify this relay process".into());
        }
        let value = read_owned_json(&expected.path, 8192)?;
        if !Self::matches(expected, &value) { return Err("managed lease record changed before exec".into()); }
        Ok(Some(Self { expected: expected.clone(), owned: OwnedPath::capture(Path::new(&expected.path)).map_err(|e| e.to_string())? }))
    }
    fn matches(expected: &protocol::ManagedLease, value: &Value) -> bool {
        value["formatVersion"] == 1 && value["leaseId"] == expected.lease_id && value["pid"] == expected.pid
            && value["bootId"] == expected.boot_id && value["processStartTime"] == expected.process_start_time
            && value["runtimeRoot"] == expected.runtime_root
    }
}
impl Drop for ManagedLeaseGuard {
    fn drop(&mut self) {
        if read_owned_json(&self.expected.path, 8192).is_ok_and(|value| Self::matches(&self.expected, &value)) {
            let _ = self.owned.remove_if_same();
        }
    }
}
fn spawn_broker(bootstrap: &Bootstrap, scoped: bool) -> Result<std::process::Child, String> {
    let mut config = bootstrap.clone(); config.managed_lease = None;
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    // setsid detaches the terminal, but stopping the caller's systemd unit still
    // kills its entire cgroup. A transient scope lives until the broker exits.
    let mut command = if scoped {
        let mut runner = Command::new("/usr/bin/systemd-run");
        runner.args(["--user", "--scope", "--quiet", "--collect", "--"]).arg(executable)
            .env("XDG_RUNTIME_DIR", format!("/run/user/{}", unsafe { libc::geteuid() }))
            .env_remove("DBUS_SESSION_BUS_ADDRESS");
        runner
    } else {
        let mut direct = Command::new(executable);
        direct.arg0(format!("satori-runtime-broker:{}", &bootstrap.runtime.hash[..12]));
        direct
    };
    command.arg("broker")
        .env("SATORI_NATIVE_BOOTSTRAP", serde_json::to_string(&config).map_err(|e| e.to_string())?)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    unsafe { command.pre_exec(|| { if libc::setsid() < 0 { return Err(io::Error::last_os_error()); } Ok(()) }); }
    command.spawn().map_err(|e| format!("cannot start native broker: {e}"))
}
fn attach(bootstrap: &Bootstrap) -> Result<(UnixStream,ProcessIdentity), String> {
    owned_directory(&bootstrap.paths.metadata_directory)?; owned_directory(&bootstrap.paths.socket_directory)?;
    let attach_timeout = timeout_ms_from_env(
        "SATORI_NATIVE_ATTACH_TIMEOUT_MS",
        ATTACH_TIMEOUT_DEFAULT_MS,
        TIMEOUT_MIN_MS,
        TIMEOUT_MAX_MS,
    );
    let deadline = Instant::now() + attach_timeout;
    let mut attempted = false;
    let mut scope: Option<std::process::Child> = None;
    loop {
        if process::stop_requested() { return Err("native relay stopped during attach".into()); }
        if Instant::now() >= deadline { return Err("native broker attach timed out".into()); }
        if let Ok(metadata) = read_owned_json(&bootstrap.paths.metadata_path, ATTACH_MAX) {
            if let Some(identity) = identity_from_metadata(&metadata) {
                if unix::identity_is_live(&identity).map_err(|e| e.to_string())? {
                    if !metadata_matches(&metadata, bootstrap) { return Err("live native broker metadata does not match this runtime".into()); }
                    let socket_metadata = match fs::symlink_metadata(&bootstrap.paths.socket_path) {
                        Ok(value) => value,
                        // A live broker restores a deleted socket; wait for it.
                        Err(error) if error.kind() == io::ErrorKind::NotFound => {
                            std::thread::sleep(Duration::from_millis(10));
                            continue;
                        }
                        Err(error) => return Err(error.to_string()),
                    };
                    if !socket_metadata.file_type().is_socket() || socket_metadata.uid() != unsafe { libc::geteuid() }
                        || socket_metadata.mode() & 0o077 != 0
                        || metadata["socketDevice"].as_u64() != Some(socket_metadata.dev())
                        || metadata["socketInode"].as_u64() != Some(socket_metadata.ino()) {
                        // The broker may have republished between the two reads.
                        if read_owned_json(&bootstrap.paths.metadata_path, ATTACH_MAX).is_ok_and(|current| current != metadata) {
                            continue;
                        }
                        return Err("native broker socket identity changed".into());
                    }
                    let mut stream = UnixStream::connect(&bootstrap.paths.socket_path).map_err(|e| e.to_string())?;
                    let peer = unix::verify_peer(&stream, unsafe { libc::geteuid() }).map_err(|e| e.to_string())?;
                    if peer.pid != identity.pid { return Err("native broker peer PID differs from metadata".into()); }
                    let remaining = deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
                    stream.set_read_timeout(Some(remaining)).map_err(|e| e.to_string())?;
                    stream.set_write_timeout(Some(remaining)).map_err(|e| e.to_string())?;
                    let challenge = process::nonce()?;
                    let policy = &bootstrap.session;
                    let request = json!({"type":"satori-shared-runtime-attach","protocolVersion":crate::shared_protocol_version(),
                        "sharedRuntimeIdentityHash":bootstrap.runtime.hash,"installedRuntimeRoot":bootstrap.runtime.installed_runtime_root,
                        "mcpVersion":bootstrap.runtime.mcp_version,"challengeNonce":challenge,
                        "workspaceRoots":policy.workspace_roots,"allowBroadRoots":policy.allow_broad_roots,
                        "allowImplicitBroadContainerRoot":policy.allow_implicit_broad_container_root,
                        "autoIndexOnStart":policy.auto_index_on_start,"compactToolProfile":policy.compact_tool_profile});
                    let bytes = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
                    if bytes.len() > ATTACH_MAX { return Err("native attach policy exceeds byte bound".into()); }
                    stream.write_all(&bytes).and_then(|_| stream.write_all(b"\n")).map_err(|e| e.to_string())?;
                    let mut bytes = Vec::new(); let mut byte = [0u8;1];
                    loop {
                        if bytes.len() > ATTACH_MAX || Instant::now() >= deadline { return Err("native broker attach response exceeded bound".into()); }
                        stream.read_exact(&mut byte).map_err(|e| e.to_string())?;
                        if byte[0] == b'\n' { break; } bytes.push(byte[0]);
                    }
                    let response: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
                    if response["type"] != "satori-shared-runtime-attached" || response["accepted"] != true
                        || response["protocolVersion"] != crate::shared_protocol_version()
                        || response["challengeNonce"] != challenge || response["hostPid"] != identity.pid
                        || response["bootId"] != identity.boot_id || response["processStartTime"] != identity.process_start_time
                        || response["sharedRuntimeIdentityHash"] != bootstrap.runtime.hash
                        || response["installedRuntimeRoot"] != bootstrap.runtime.installed_runtime_root || response["mcpVersion"] != bootstrap.runtime.mcp_version {
                        return Err("native broker rejected or failed identity attestation".into());
                    }
                    stream.set_read_timeout(None).map_err(|e| e.to_string())?; stream.set_write_timeout(None).map_err(|e| e.to_string())?;
                    stream.set_nonblocking(true).map_err(|e| e.to_string())?; return Ok((stream,identity));
                }
            }
        }
        if !attempted {
            attempted = true;
            let manager = format!("/run/user/{}/systemd/private", unsafe { libc::geteuid() });
            if Path::new(&manager).exists() {
                scope = spawn_broker(bootstrap, true).ok();
            }
            if scope.is_none() { spawn_broker(bootstrap, false)?; }
        } else if let Some(child) = scope.as_mut() {
            // A manager can reject the scope after systemd-run starts. Fall back
            // once, before publication, under the same broker election lock.
            if child.try_wait().map_err(|e| e.to_string())?.is_some() {
                scope = None;
                spawn_broker(bootstrap, false)?;
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}
pub fn relay(bootstrap: Bootstrap) -> Result<(), String> {
    process::install_signals()?;
    let _lease = ManagedLeaseGuard::new(&bootstrap)?;
    let (mut socket, broker_identity) = attach(&bootstrap)?;
    process::nonblocking(0)?; process::nonblocking(1)?;
    let budget = ByteBudget::new(BUFFER_MAX);
    let mut input = LineDecoder::new(MESSAGE_MAX, budget.clone());
    let mut received = LineDecoder::new(MESSAGE_MAX, budget.clone());
    let mut to_broker: OutputQueue<()> = OutputQueue::new(budget.clone());
    let mut to_client: OutputQueue<()> = OutputQueue::new(budget.clone());
    let mut stdin = io::stdin(); let mut stdout = io::stdout();
    let mut remote_closed = false;
    let mut buffer = [0u8;64*1024];
    while !process::stop_requested() {
        if remote_closed && to_client.is_empty() { break; }
        let mut fds = [pollfd(0, if remote_closed { 0 } else { libc::POLLIN }),
            pollfd(socket.as_raw_fd(), if remote_closed { 0 } else { libc::POLLIN } | if to_broker.is_empty() { 0 } else { libc::POLLOUT }),
            pollfd(1, if to_client.is_empty() { 0 } else { libc::POLLOUT })];
        poll(&mut fds, 1000)?;
        if fds[0].revents & (libc::POLLIN | libc::POLLHUP) != 0 {
            match stdin.read(&mut buffer) {
                Ok(0) => { input.finish()?; break; },
                Ok(count) => input.feed(&buffer[..count], |frame| to_broker.push(vec![frame, Frame::from_vec(b"\n".to_vec(), &budget)?], None))?,
                Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => {},
                Err(error) => return Err(error.to_string()),
            }
        }
        if fds[1].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
            match socket.read(&mut buffer) {
                Ok(0) => {
                    received.finish()?; remote_closed = true;
                    if let Ok(error) = read_owned_json(&bootstrap.paths.error_path, 8192) {
                        if error["runtimeIdentityHash"] == bootstrap.runtime.hash
                            && serde_json::from_value::<ProcessIdentity>(error["broker"].clone()).ok().as_ref() == Some(&broker_identity) {
                            if let Some(message) = error["message"].as_str() {
                                return Err(message.chars().take(2048).collect());
                            }
                        }
                    }
                },
                Ok(count) => received.feed(&buffer[..count], |frame| to_client.push(vec![frame, Frame::from_vec(b"\n".to_vec(), &budget)?], None))?,
                Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => {},
                Err(error) => return Err(error.to_string()),
            }
        }
        if !remote_closed && fds[1].revents & libc::POLLOUT != 0 { to_broker.flush(&mut socket).map_err(|e| e.to_string())?; }
        if fds[2].revents & (libc::POLLOUT | libc::POLLERR | libc::POLLHUP) != 0 { to_client.flush(&mut stdout).map_err(|e| e.to_string())?; }
    }
    let _ = socket.shutdown(std::net::Shutdown::Both);
    Ok(())
}
