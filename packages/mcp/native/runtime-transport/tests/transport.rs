use satori_runtime_transport::{process, unix};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
static NEXT: AtomicU64 = AtomicU64::new(0);

struct Front { socket: UnixStream, reader: BufReader<UnixStream> }
impl Front {
    fn send(&mut self, value: Value) {
        serde_json::to_writer(&mut self.socket, &value).unwrap();
        self.socket.write_all(b"\n").unwrap();
    }
    fn receive(&mut self) -> Value {
        let mut line=String::new();
        let count=self.reader.read_line(&mut line).unwrap();
        assert!(count>0,"frontend closed before its expected response");
        serde_json::from_str(&line).unwrap()
    }
    fn ping(&mut self, id: u64) {
        self.send(json!({"jsonrpc":"2.0","id":id,"method":"ping"}));
        let response=self.receive();assert_eq!(response["id"],id);assert_eq!(response["result"],json!({}));
    }
}
struct Harness { root: PathBuf, broker: Child, hash: String, socket: String, bootstrap: Value }
impl Harness {
    fn new(mode: &str) -> Self { Self::with_engine_environment(mode,None,&[]) }
    fn with_engine_environment(mode:&str,mmap_threshold:Option<u32>,environment:&[(&str,Option<&str>)])->Self{
        let root=std::env::temp_dir().join(format!("snrt-{}-{}",std::process::id(),NEXT.fetch_add(1,Ordering::Relaxed)));
        fs::create_dir(&root).unwrap();fs::set_permissions(&root,fs::Permissions::from_mode(0o700)).unwrap();
        for name in ["meta","sockets","workspace"] {fs::create_dir(root.join(name)).unwrap();fs::set_permissions(root.join(name),fs::Permissions::from_mode(0o700)).unwrap();}
        let node=Command::new("node").args(["-p","process.execPath"]).output().unwrap();
        assert!(node.status.success());let node=String::from_utf8(node.stdout).unwrap().trim().to_owned();
        let node = if mode == "missing-executable-on-wake" {
            let link = root.join("fixture-node");
            std::os::unix::fs::symlink(node, &link).unwrap();
            link.to_string_lossy().into_owned()
        } else {
            node
        };
        let hash="a".repeat(64);let socket=root.join("sockets/run.sock").to_string_lossy().into_owned();
        let mut bootstrap=json!({"protocolVersion":satori_runtime_transport::protocol_version(),
            "runtime":{"hash":hash,"installedRuntimeRoot":env!("CARGO_MANIFEST_DIR"),"mcpVersion":"fixture"},
            "paths":{"stateRoot":root,"metadataDirectory":root.join("meta"),"metadataPath":root.join("meta/host.json"),
                "errorPath":root.join("meta/error.json"),"lockPath":root.join("meta/startup.lock"),"socketDirectory":root.join("sockets"),"socketPath":socket},
            "engine":{"execPath":node,"entry":concat!(env!("CARGO_MANIFEST_DIR"),"/tests/fixture-engine.cjs"),"cwd":root},
            "session":{"workspaceRoots":[root.join("workspace")],"allowBroadRoots":false,"allowImplicitBroadContainerRoot":false,"autoIndexOnStart":false,"compactToolProfile":false},
            "idleMs":60_000});
        if let Some(value)=mmap_threshold{bootstrap["engine"]["mmapThresholdBytes"]=json!(value);}
        let mut command=Command::new(env!("CARGO_BIN_EXE_satori-runtime-transport"));command.arg("broker")
            .env("SATORI_NATIVE_BOOTSTRAP",bootstrap.to_string()).env("SATORI_TEST_PROTOCOL",satori_runtime_transport::protocol_version().to_string())
            .env("SATORI_TEST_ROOT",&root).env("SATORI_TEST_MODE",mode)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(File::create(root.join("broker.stderr")).unwrap());
        for (key,value) in environment{if let Some(value)=value{command.env(key,value);}else{command.env_remove(key);}}
        let broker=command.spawn().unwrap();
        let harness=Self{root,broker,hash,socket,bootstrap};
        let deadline=Instant::now()+Duration::from_secs(5);
        while !harness.root.join("meta/host.json").exists() {
            assert!(Instant::now()<deadline,"broker did not publish metadata: {}",harness.root.display());
            std::thread::sleep(Duration::from_millis(10));
        }
        harness
    }
    fn connect(&self) -> Front {
        let socket=UnixStream::connect(&self.socket).unwrap();socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let mut front=Front{reader:BufReader::new(socket.try_clone().unwrap()),socket};
        front.send(json!({"type":"satori-shared-runtime-attach","protocolVersion":satori_runtime_transport::shared_protocol_version(),
            "sharedRuntimeIdentityHash":self.hash,"installedRuntimeRoot":env!("CARGO_MANIFEST_DIR"),"mcpVersion":"fixture",
            "challengeNonce":process::nonce().unwrap(),"workspaceRoots":[self.root.join("workspace")],"allowBroadRoots":false,
            "allowImplicitBroadContainerRoot":false,"autoIndexOnStart":false,"compactToolProfile":false}));
        assert_eq!(front.receive()["accepted"],true);front
    }
    fn diagnostic(&self,command:&str)->Result<Value,String>{
        let mut socket=UnixStream::connect(format!("{}.control",self.socket)).map_err(|e|e.to_string())?;
        socket.set_read_timeout(Some(Duration::from_millis(500))).map_err(|e|e.to_string())?;
        let value=json!({"protocolVersion":satori_runtime_transport::protocol_version(),"runtimeIdentityHash":self.hash,"challengeNonce":process::nonce()?,"command":command});
        serde_json::to_writer(&mut socket,&value).map_err(|e|e.to_string())?;socket.write_all(b"\n").map_err(|e|e.to_string())?;
        let mut line=String::new();BufReader::new(socket).read_line(&mut line).map_err(|e|e.to_string())?;
        serde_json::from_str(&line).map_err(|e|e.to_string())
    }
    fn wait_status(&self,predicate:impl Fn(&Value)->bool)->Value{
        let deadline=Instant::now()+Duration::from_secs(5);
        loop{
            let value=self.diagnostic("status").unwrap();
            if predicate(&value["status"]){return value["status"].clone();}
            assert!(Instant::now()<deadline,"status deadline: {value}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    fn wait_for_clean_broker_exit(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(exit) = self.broker.try_wait().unwrap() {
                assert!(exit.success(), "terminal shutdown failed: {exit}");
                break;
            }
            assert!(Instant::now() < deadline, "broker failed to finish terminal shutdown");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!self.root.join("meta/error.json").exists(), "shutdown must not record a broker failure");
        assert!(!self.root.join("meta/host.json").exists(), "shutdown must remove the broker's metadata");
        assert!(self.owned().iter().all(|identity| !unix::identity_is_live(identity).unwrap()));
    }
    fn owned(&self)->Vec<unix::ProcessIdentity>{
        fs::read_to_string(self.root.join("events.jsonl")).unwrap_or_default().lines()
            .filter_map(|line|serde_json::from_str::<Value>(line).ok()).filter(|value|value["kind"]=="owned")
            .filter_map(|value|serde_json::from_value(value["identity"].clone()).ok()).collect()
    }
}
impl Drop for Harness {
    fn drop(&mut self){
        let _=self.diagnostic("shutdown");
        let deadline=Instant::now()+Duration::from_secs(2);
        while self.broker.try_wait().ok().flatten().is_none()&&Instant::now()<deadline{std::thread::sleep(Duration::from_millis(10));}
        let _=self.broker.kill();let _=self.broker.wait();
        for identity in self.owned(){
            if unix::identity_is_live(&identity).unwrap_or(false){
                unsafe{
                    if libc::getpgid(identity.pid as i32)==identity.pid as i32{libc::kill(-(identity.pid as i32),libc::SIGKILL);}
                    libc::kill(identity.pid as i32,libc::SIGKILL);
                }
            }
        }
        eprintln!("[native fixture evidence] {}",self.root.display());
    }
}

#[test]
fn stopping_the_launching_scope_preserves_other_clients() {
    let runtime = format!("/run/user/{}", unsafe { libc::geteuid() });
    if !std::path::Path::new(&runtime).join("systemd/private").exists() { return; }
    let mut harness = Harness::new("normal");
    harness.diagnostic("shutdown").unwrap();
    harness.wait_for_clean_broker_exit();
    let unit = format!("satori-test-{}.scope", std::process::id());
    let mut relay = Command::new("systemd-run")
        .args(["--user", "--quiet", "--scope", "--unit", &unit])
        .env("XDG_RUNTIME_DIR", &runtime)
        .args(["/usr/bin/env", "-u", "XDG_RUNTIME_DIR", "-u", "DBUS_SESSION_BUS_ADDRESS",
               env!("CARGO_BIN_EXE_satori-runtime-transport"), "relay"])
        .env("SATORI_NATIVE_BOOTSTRAP", harness.bootstrap.to_string())
        .env("SATORI_NATIVE_ATTACH_TIMEOUT_MS", "5000")
        .env("SATORI_TEST_PROTOCOL", satori_runtime_transport::protocol_version().to_string())
        .env("SATORI_TEST_ROOT", &harness.root).env("SATORI_TEST_MODE", "normal")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    writeln!(relay.stdin.as_mut().unwrap(), "{}", json!({"jsonrpc":"2.0","id":1,"method":"ping"})).unwrap();
    let mut line = String::new();
    BufReader::new(relay.stdout.take().unwrap()).read_line(&mut line).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&line).unwrap()["result"], json!({}));
    let mut other = harness.connect();
    other.ping(2);
    assert!(Command::new("systemctl").env("XDG_RUNTIME_DIR", runtime)
        .args(["--user", "stop", &unit]).status().unwrap().success());
    relay.wait().unwrap();
    other.ping(3);
    harness.connect().ping(4);
}

#[test]
fn a_deleted_socket_is_restored_without_dropping_sessions() {
    // A /tmp cleanup removes the sockets while the broker stays alive and recorded as live.
    let harness=Harness::new("normal");
    let mut existing=harness.connect();existing.ping(1);
    let sockets=harness.root.join("sockets");
    fs::remove_dir_all(&sockets).unwrap();
    fs::create_dir(&sockets).unwrap();fs::set_permissions(&sockets,fs::Permissions::from_mode(0o700)).unwrap();
    let mut relay=Command::new(env!("CARGO_BIN_EXE_satori-runtime-transport")).arg("relay")
        .env("SATORI_NATIVE_BOOTSTRAP",harness.bootstrap.to_string()).env("SATORI_NATIVE_ATTACH_TIMEOUT_MS","8000")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let mut input=relay.stdin.take().unwrap();
    input.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}\n").unwrap();
    let mut line=String::new();
    BufReader::new(relay.stdout.take().unwrap()).read_line(&mut line).unwrap();
    drop(input);
    let output=relay.wait_with_output().unwrap();
    assert!(!line.is_empty(),"new session failed: {}",String::from_utf8_lossy(&output.stderr));
    assert_eq!(serde_json::from_str::<Value>(&line).unwrap()["id"],2);
    existing.ping(3);
    harness.diagnostic("status").expect("the control socket is restored too");
}

#[test]
fn last_frontend_can_shutdown_with_dirty_source_observation(){
    let mut harness = Harness::new("normal");
    let mut front = harness.connect();
    front.send(json!({"jsonrpc":"2.0","id":1,"method":"test/install-watch"}));
    assert_eq!(front.receive()["result"], json!({}));
    let clean = harness.wait_status(|status| status["watches"][0]["coverageLost"] == false
        && status["watches"][0]["dirtyEpoch"] == status["watches"][0]["acknowledgedEpoch"]);
    let observed = clean["watches"][0]["dirtyEpoch"].as_u64().unwrap();
    fs::write(harness.root.join("workspace/dirty.ts"), "export const changed = true;").unwrap();
    harness.wait_status(|status| status["watches"][0]["dirtyEpoch"].as_u64().unwrap_or(0) > observed);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"], false,
        "dirty source observation must still prevent hibernation");
    drop(front);
    harness.wait_status(|status| status["sessions"].as_array().is_some_and(Vec::is_empty));
    assert_eq!(harness.owned().len(), 2, "fixture owns both engine and worker");
    assert_eq!(harness.diagnostic("shutdown").unwrap()["accepted"], true);
    harness.wait_for_clean_broker_exit();
}

#[test]
fn terminal_shutdown_of_a_sleeping_cohort_does_not_start_another_engine() {
    let mut harness = Harness::new("normal");
    let mut first = harness.connect();
    let mut second = harness.connect();
    first.ping(1);
    second.ping(2);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"], true);
    harness.wait_status(|status| status["phase"] == "sleeping");
    assert_eq!(harness.diagnostic("shutdown").unwrap()["accepted"], true);
    harness.wait_for_clean_broker_exit();
    assert_eq!(harness.owned().len(), 1);
}

#[test]
fn closing_one_idle_frontend_leaves_its_peers_asleep_until_work_arrives() {
    let harness = Harness::new("normal");
    let mut first = harness.connect();
    let mut second = harness.connect();
    first.ping(1);
    second.ping(2);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"], true);
    harness.wait_status(|status| status["phase"] == "sleeping");

    drop(second);
    let remaining = harness.wait_status(|status| status["sessions"].as_array().unwrap().len() == 1);
    assert_eq!(remaining["phase"], "sleeping");
    assert!(remaining["engine"].is_null());
    assert_eq!(harness.owned().len(), 1);
    first.ping(3);
    assert_eq!(harness.owned().len(), 2);
}

#[test]
fn a_new_frontend_can_attach_and_wait_without_waking_the_sleeping_engine() {
    let harness = Harness::new("normal");
    let mut original = harness.connect();
    original.ping(1);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"], true);
    harness.wait_status(|status| status["phase"] == "sleeping");

    let mut attached = harness.connect();
    let status = harness.wait_status(|status| status["sessions"].as_array().unwrap().len() == 2);
    assert_eq!(status["phase"], "sleeping");
    assert!(status["engine"].is_null());
    assert_eq!(harness.owned().len(), 1);
    attached.ping(2);
    original.ping(3);
    assert_eq!(harness.owned().len(), 2);
}

#[test]
fn closing_an_unready_frontend_during_restore_unblocks_its_ready_peer() {
    let harness = Harness::new("hold-new-session-on-wake");
    let mut original = harness.connect();
    original.ping(1);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"], true);
    harness.wait_status(|status| status["phase"] == "sleeping");

    let attached = harness.connect();
    original.send(json!({"jsonrpc": "2.0", "id": 2, "method": "ping"}));
    harness.wait_status(|status| {
        let sessions = status["sessions"].as_array().unwrap();
        status["phase"] == "restoring" && sessions.len() == 2
            && sessions.iter().any(|session| session["ready"] == true && session["clientPending"] == 1)
            && sessions.iter().any(|session| session["ready"] == false)
    });

    drop(attached);
    let remaining = harness.wait_status(|status| status["sessions"].as_array().unwrap().len() == 1);
    assert_eq!(remaining["phase"], "active", "the surviving session is ready");
    let response = original.receive();
    assert_eq!(response["id"], 2);
    assert_eq!(response["result"], json!({}));
    original.ping(3);
}

#[test]
fn shutdown_accepts_an_outstanding_checkpoint_acknowledgement() {
    let mut harness = Harness::new("restore-ack-on-shutdown");
    let mut front = harness.connect();
    front.ping(1);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"], true);
    harness.wait_status(|status| status["phase"] == "sleeping");

    front.send(json!({"jsonrpc": "2.0", "id": 2, "method": "ping"}));
    harness.wait_status(|status| status["phase"] == "restoring" && status["sessions"][0]["ready"] == true);
    assert_eq!(harness.diagnostic("shutdown").unwrap()["accepted"], true);
    harness.wait_for_clean_broker_exit();
}

#[test]
fn failed_engine_spawn_on_frontend_work_is_a_broker_failure() {
    let mut harness = Harness::new("missing-executable-on-wake");
    let mut front = harness.connect();
    front.ping(1);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"], true);
    harness.wait_status(|status| status["phase"] == "sleeping");

    fs::remove_file(harness.root.join("fixture-node")).unwrap();
    front.send(json!({"jsonrpc":"2.0","id":2,"method":"ping"}));
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        if let Some(exit) = harness.broker.try_wait().unwrap() {
            assert!(!exit.success());
            break;
        }
        assert!(Instant::now() < deadline, "broker masked the engine spawn failure");
        std::thread::sleep(Duration::from_millis(10));
    }
    let error: Value = serde_json::from_slice(&fs::read(harness.root.join("meta/error.json")).unwrap()).unwrap();
    assert!(error["message"].as_str().unwrap().starts_with("cannot start native engine"));
    assert!(harness.owned().iter().all(|identity| !unix::identity_is_live(identity).unwrap()));
}

fn startup_allocator_environment(pid:u32)->Value{
    let bytes=fs::read(format!("/proc/{pid}/environ")).unwrap();
    let mut value=json!({});
    for key in ["MALLOC_MMAP_THRESHOLD_","SATORI_NATIVE_ENGINE_MMAP_DEFAULT","GLIBC_TUNABLES"]{
        value[key]=bytes.split(|byte|*byte==0).find_map(|entry|{
            let entry=std::str::from_utf8(entry).ok()?;
            entry.strip_prefix(&format!("{key}=")).map(|value|json!(value))
        }).unwrap_or(Value::Null);
    }value
}

#[test]
fn configured_mmap_threshold_applies_only_to_each_spawned_engine(){
    let inherited=json!({"MALLOC_MMAP_THRESHOLD_":null,"SATORI_NATIVE_ENGINE_MMAP_DEFAULT":"stale",
        "GLIBC_TUNABLES":"glibc.malloc.arena_max=3"});
    let expected=json!({"MALLOC_MMAP_THRESHOLD_":"131072","SATORI_NATIVE_ENGINE_MMAP_DEFAULT":"1",
        "GLIBC_TUNABLES":"glibc.malloc.arena_max=3"});
    let harness=Harness::with_engine_environment("normal",Some(131_072),&[
        ("MALLOC_MMAP_THRESHOLD_",None),("SATORI_NATIVE_ENGINE_MMAP_DEFAULT",Some("stale")),
        ("GLIBC_TUNABLES",Some("glibc.malloc.arena_max=3"))]);
    let mut front=harness.connect();
    for id in 1..=2{
        front.send(json!({"jsonrpc":"2.0","id":id,"method":"test/startup-environment"}));
        assert_eq!(front.receive()["result"],expected);
        let active=harness.wait_status(|status|status["phase"]=="active"&&status["sessions"][0]["clientPending"]==0);
        assert_eq!(startup_allocator_environment(active["engine"]["pid"].as_u64().unwrap()as u32),expected);
        assert_eq!(startup_allocator_environment(harness.broker.id()),inherited,"engine defaults must not mutate broker startup environment");
        if id==1{
            assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],true);
            harness.wait_status(|status|status["phase"]=="sleeping");
        }
    }
}

#[test]
fn absent_mmap_threshold_preserves_user_environment_and_clears_only_internal_marker(){
    for threshold in [None,Some("262144")]{
        let harness=Harness::with_engine_environment("normal",None,&[
            ("MALLOC_MMAP_THRESHOLD_",threshold),("SATORI_NATIVE_ENGINE_MMAP_DEFAULT",Some("1")),
            ("GLIBC_TUNABLES",Some("glibc.malloc.mmap_threshold=524288"))]);
        let mut front=harness.connect();
        front.send(json!({"jsonrpc":"2.0","id":1,"method":"test/startup-environment"}));
        let expected=json!({"MALLOC_MMAP_THRESHOLD_":threshold,"SATORI_NATIVE_ENGINE_MMAP_DEFAULT":null,
            "GLIBC_TUNABLES":"glibc.malloc.mmap_threshold=524288"});
        assert_eq!(front.receive()["result"],expected);
        let engine=harness.wait_status(|status|status["phase"]=="active")["engine"].clone();
        assert_eq!(startup_allocator_environment(engine["pid"].as_u64().unwrap()as u32),expected);
        assert_eq!(startup_allocator_environment(harness.broker.id())["SATORI_NATIVE_ENGINE_MMAP_DEFAULT"],"1");
    }
}

#[test]
fn status_before_park_has_no_receipt_and_excludes_the_diagnostic_request(){
    let harness=Harness::new("normal");
    let response=harness.diagnostic("status").unwrap();
    assert!(response.get("reason").is_none(),"a successful diagnostic has no refusal reason");
    let status=response["status"].clone();
    assert!(status.get("lastHibernate").is_none(),"no terminal receipt exists before the first verified exit");
    assert_eq!(status["bufferedBytes"],0,"the diagnostic request is not pending MCP transport");
    assert!(status["ownedBufferBytes"].as_u64().unwrap()>0,"diagnostic custody still belongs to the global budget");
    assert!(status["ownedBufferBytes"].as_u64().unwrap()<=satori_runtime_transport::protocol::BUFFER_MAX as u64);
}

#[test]
fn parked_legacy_initialization_is_owned_custody_with_no_pending_transport(){
    let harness=Harness::new("normal");let mut front=harness.connect();
    front.send(json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{}}}));
    assert_eq!(front.receive()["id"],1);
    front.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));front.ping(2);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],true);
    let status=harness.wait_status(|status|status["phase"]=="sleeping");
    assert_eq!(status["bufferedBytes"],0);
    assert!(status["ownedBufferBytes"].as_u64().unwrap()>0);
    assert!(status["ownedBufferBytes"].as_u64().unwrap()<=satori_runtime_transport::protocol::BUFFER_MAX as u64);
    assert!(status["checkpointBytes"].as_u64().unwrap()<=satori_runtime_transport::protocol::CHECKPOINT_MAX as u64);
    assert!(status["lastHibernate"].is_object());
    front.ping(3);
}

#[test]
fn partial_checkpoint_is_charged_separately_and_never_counts_as_parked(){
    let harness=Harness::new("partial-checkpoint");let mut front=harness.connect();front.ping(1);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],true);
    let partial=harness.wait_status(|status|status["checkpointBytes"]==1024);
    assert_eq!(partial["phase"],"preparing");
    assert!(!partial["engine"].is_null());assert_eq!(partial["checkpointCommitted"],false);
    assert!(partial["bufferedBytes"].as_u64().unwrap()>0,"the incomplete checkpoint header is pending shared transport");
    assert!(partial["bufferedBytes"].as_u64().unwrap()<=partial["ownedBufferBytes"].as_u64().unwrap());
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],false);
    fs::write(harness.root.join("release-checkpoint"),b"release").unwrap();
    let asleep=harness.wait_status(|status|status["phase"]=="sleeping");
    assert_eq!(asleep["bufferedBytes"],0);assert_eq!(asleep["checkpointBytes"],1024);
    assert_eq!(asleep["checkpointCommitted"],true);
}

#[test]
fn fresh_legacy_initialize_waits_for_new_session_admission_without_becoming_restore(){
    let harness=Harness::new("normal");let mut front=harness.connect();
    front.send(json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{},"clientInfo":{"name":"fixture","version":"1"}}}));
    let response=front.receive();assert_eq!(response["id"],1);assert_eq!(response["result"]["serverInfo"]["name"],"fixture");
    front.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));front.ping(2);
}

#[test]
fn three_frontends_survive_a_committed_engine_replacement(){
    let harness=Harness::new("normal");
    let mut fronts:Vec<_>=(0..3).map(|_|harness.connect()).collect();
    for(index,front)in fronts.iter_mut().enumerate(){front.ping(index as u64+1);}
    let before=harness.wait_status(|status|status["phase"]=="active"&&status["sessions"].as_array().is_some_and(|sessions|sessions.len()==3));
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],true);
    let asleep=harness.wait_status(|status|status["phase"]=="sleeping");
    assert!(asleep["engine"].is_null());assert_eq!(asleep["checkpointCommitted"],true);
    assert_eq!(asleep["lastHibernate"]["epoch"],before["engine"]["epoch"]);
    for(index,front)in fronts.iter_mut().enumerate(){front.ping(index as u64+10);}
    let after=harness.wait_status(|status|status["phase"]=="active");
    assert!(after["engine"]["epoch"].as_u64().unwrap()>before["engine"]["epoch"].as_u64().unwrap());
    assert_eq!(after["sessions"].as_array().unwrap().len(),3);
}

#[test]
fn pending_client_and_reverse_work_block_park_until_exact_delivery(){
    let harness=Harness::new("normal");let mut front=harness.connect();front.ping(1);
    front.send(json!({"jsonrpc":"2.0","id":2,"method":"test/hold"}));
    harness.wait_status(|status|status["sessions"][0]["clientPending"]==1);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],false);
    front.send(json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}));
    assert_eq!(front.receive()["error"]["code"],-32800);
    front.send(json!({"jsonrpc":"2.0","id":3,"method":"test/reverse"}));
    let reverse=front.receive();assert_eq!(reverse["method"],"roots/list");
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],false);
    front.send(json!({"jsonrpc":"2.0","id":reverse["id"],"result":{"roots":[]}}));
    assert_eq!(front.receive()["result"]["reversed"],true);
    harness.wait_status(|status|status["sessions"][0]["clientPending"]==0&&status["sessions"][0]["reversePending"]==0);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],true);
    harness.wait_status(|status|status["phase"]=="sleeping");
}

#[test]
fn cancellation_settlement_releases_only_the_drained_typed_request(){
    let harness=Harness::new("settlement-normal");let mut front=harness.connect();front.ping(1);
    front.send(json!({"jsonrpc":"2.0","id":7,"method":"test/hold"}));
    front.send(json!({"jsonrpc":"2.0","id":"7","method":"test/hold"}));
    harness.wait_status(|status|status["sessions"][0]["clientPending"]==2);
    front.send(json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":7}}));
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],false);
    assert_eq!(harness.diagnostic("status").unwrap()["status"]["sessions"][0]["clientPending"],2);
    fs::write(harness.root.join("release-settlement"),b"handler settled").unwrap();
    harness.wait_status(|status|status["sessions"][0]["clientPending"]==1);
    front.ping(3);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],false);
    front.send(json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"7"}}));
    harness.wait_status(|status|status["sessions"][0]["clientPending"]==0);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],true);
    harness.wait_status(|status|status["phase"]=="sleeping");
    front.ping(4);
}

fn invalid_cancellation_settlement_fails(mode:&str){
    let mut harness=Harness::new(mode);
    let mut first=harness.connect();let mut peer=harness.connect();first.ping(1);peer.ping(1);
    first.send(json!({"jsonrpc":"2.0","id":7,"method":"test/hold"}));
    peer.send(json!({"jsonrpc":"2.0","id":7,"method":"test/hold"}));
    harness.wait_status(|status|status["sessions"].as_array().unwrap().iter().all(|session|session["clientPending"]==1));
    let delivered=Instant::now()+Duration::from_secs(3);
    while fs::read_to_string(harness.root.join("events.jsonl")).unwrap_or_default().lines()
        .filter_map(|line|serde_json::from_str::<Value>(line).ok()).filter(|event|event["method"]=="test/hold").count()!=2{
        assert!(Instant::now()<delivered,"both equal-ID requests must reach their distinct owners");
        std::thread::sleep(Duration::from_millis(5));
    }
    first.send(json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":7}}));
    fs::write(harness.root.join("release-settlement"),b"handler settled").unwrap();
    let deadline=Instant::now()+Duration::from_secs(3);
    loop{
        if let Some(exit)=harness.broker.try_wait().unwrap(){assert!(!exit.success());break;}
        assert!(Instant::now()<deadline,"invalid trusted settlement was accepted");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(harness.owned().iter().all(|identity|!unix::identity_is_live(identity).unwrap()));
    let error:Value=serde_json::from_slice(&fs::read(harness.root.join("meta/error.json")).unwrap()).unwrap();
    let expected=match mode{
        "settlement-wrong-owner"|"settlement-wrong-token"=>"cancelled settlement token does not match pending request",
        "settlement-duplicate"|"settlement-unsolicited"=>"cancelled settlement has no pending request",
        "settlement-malformed"=>"invalid native request settlement",
        _=>panic!("unknown settlement failure fixture")
    };
    assert_eq!(error["message"],expected,"the intended ownership guard must reject this receipt");
}
#[test]
fn cancellation_wrong_owner_cannot_retire_an_equal_id_peer(){invalid_cancellation_settlement_fails("settlement-wrong-owner");}
#[test]
fn cancellation_wrong_token_cannot_retire_a_live_request(){invalid_cancellation_settlement_fails("settlement-wrong-token");}
#[test]
fn cancellation_duplicate_receipt_cannot_retire_another_request(){invalid_cancellation_settlement_fails("settlement-duplicate");}
#[test]
fn cancellation_unsolicited_receipt_cannot_retire_a_live_request(){invalid_cancellation_settlement_fails("settlement-unsolicited");}
#[test]
fn cancellation_malformed_receipt_cannot_retire_a_live_request(){invalid_cancellation_settlement_fails("settlement-malformed");}

#[test]
fn partial_frontend_input_blocks_park_without_admitting_an_rpc(){
    let harness=Harness::new("normal");let mut front=harness.connect();front.ping(1);
    front.socket.write_all(br#"{"jsonrpc":"2.0","id":2,"method":"pi"#).unwrap();
    harness.wait_status(|status|status["sessions"][0]["partialBytes"].as_u64().unwrap_or(0)>0);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],false);
    front.socket.write_all(b"ng\"}\n").unwrap();assert_eq!(front.receive()["id"],2);
}

#[test]
fn oversized_initialization_closes_only_the_owning_session(){
    let harness=Harness::new("normal");let mut offender=harness.connect();let mut peer=harness.connect();peer.ping(1);
    offender.send(json!({"jsonrpc":"2.0","id":2,"method":"initialize","params":{"large":true}}));
    let deadline=Instant::now()+Duration::from_secs(3);
    loop{
        let status=harness.diagnostic("status").expect("one session's initialization must not kill the broker");
        if status["status"]["sessions"].as_array().unwrap().len()==1{break;}
        assert!(Instant::now()<deadline,"oversized initialization did not retire its owner");
        std::thread::sleep(Duration::from_millis(10));
    }
    peer.ping(3);
}

#[test]
fn late_error_from_an_aborted_preparation_cannot_kill_a_live_session(){
    let harness=Harness::new("late-abort-error");let mut front=harness.connect();front.ping(1);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],true);
    front.ping(2);
    std::thread::sleep(Duration::from_millis(120));
    front.ping(3);
    assert_eq!(harness.diagnostic("status").unwrap()["status"]["phase"],"active");
}

#[test]
fn rejected_commit_reconciles_new_and_closed_sessions_without_replaying_requests(){
    let harness=Harness::new("reject-commit");let mut first=harness.connect();let mut survivor=harness.connect();
    first.ping(1);survivor.ping(2);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],true);
    let deadline=Instant::now()+Duration::from_secs(3);
    while !fs::read_to_string(harness.root.join("events.jsonl")).unwrap_or_default().lines()
        .filter_map(|line|serde_json::from_str::<Value>(line).ok()).any(|event|event["type"]=="commit_hibernate"){
        assert!(Instant::now()<deadline);std::thread::sleep(Duration::from_millis(5));
    }
    let mut attached=harness.connect();drop(first);
    attached.send(json!({"jsonrpc":"2.0","id":3,"method":"ping"}));
    survivor.ping(4);assert_eq!(attached.receive()["id"],3);
    survivor.send(json!({"jsonrpc":"2.0","id":5,"method":"test/session-count"}));
    assert_eq!(survivor.receive()["result"]["sessions"],2);
    let status=harness.diagnostic("status").unwrap();
    assert_eq!(status["status"]["phase"],"active");assert_eq!(status["status"]["checkpointCommitted"],false);
}

fn assert_bad_commit_fails(mode:&str){
    let mut harness=Harness::new(mode);let mut front=harness.connect();front.ping(1);
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],true);
    let deadline=Instant::now()+Duration::from_secs(3);
    loop{
        if let Some(exit)=harness.broker.try_wait().unwrap(){assert!(!exit.success());break;}
        if let Ok(status)=harness.diagnostic("status"){assert_ne!(status["status"]["phase"],"sleeping","invalid engine boundary was counted as hibernation");}
        assert!(Instant::now()<deadline,"invalid committed engine did not fail");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(harness.owned().iter().all(|identity|!unix::identity_is_live(identity).unwrap()));
}
#[test]
fn prepared_clean_exit_without_consuming_commit_is_not_hibernation(){assert_bad_commit_fails("prepared-exit");}
#[test]
fn post_commit_reverse_request_is_not_hibernation(){assert_bad_commit_fails("tail-reverse");}
#[test]
fn post_commit_partial_control_frame_is_not_hibernation(){assert_bad_commit_fails("tail-partial");}

#[test]
fn active_engine_reaps_adopted_exits_without_stealing_its_wait_status(){
    let harness=Harness::new("normal");let mut front=harness.connect();front.ping(1);
    let engine=harness.wait_status(|status|status["phase"]=="active")["engine"].clone();
    front.send(json!({"jsonrpc":"2.0","id":2,"method":"test/drain-adopted-worker"}));
    let witness=|pid:u32|->Option<Value>{
        let stat=match fs::read_to_string(format!("/proc/{pid}/stat")){
            Ok(stat)=>stat,Err(error) if error.kind()==std::io::ErrorKind::NotFound=>return None,
            Err(error)=>panic!("cannot read process witness: {error}")
        };
        let fields:Vec<_>=stat.rsplit_once(')').unwrap().1.split_whitespace().collect();
        Some(json!({"pid":pid,"state":fields[0],"parentPid":fields[1].parse::<u32>().unwrap(),
            "processGroupId":fields[2].parse::<u32>().unwrap(),"processStartTime":fields[19]}))
    };
    let deadline=Instant::now()+Duration::from_secs(3);
    let adopted=loop{
        if let Some(value)=fs::read_to_string(harness.root.join("adopted-started.json")).ok()
            .and_then(|text|serde_json::from_str::<Value>(&text).ok()){
            if let Some(current)=witness(value["pid"].as_u64().unwrap()as u32){
                if current["parentPid"]==harness.broker.id(){break current;}
            }
        }
        assert!(Instant::now()<deadline,"the worker child was not adopted by the live broker");
        std::thread::sleep(Duration::from_millis(5));
    };
    let adopted_pid=adopted["pid"].as_u64().unwrap()as u32;
    let worker_group=adopted["processGroupId"].as_u64().unwrap()as i32;
    assert_ne!(worker_group,engine["pid"].as_i64().unwrap()as i32);
    assert_ne!(adopted["state"],"Z");
    // A reaper may collect only exited children; the adopted live child stays owned and running.
    std::thread::sleep(Duration::from_millis(150));
    let alive=witness(adopted_pid).expect("live adopted child was reaped or terminated");
    assert_eq!(alive["processStartTime"],adopted["processStartTime"]);assert_ne!(alive["state"],"Z");
    let direct_children=fs::read_to_string(format!("/proc/{0}/task/{0}/children",harness.broker.id())).unwrap();
    assert!(direct_children.split_whitespace().any(|pid|pid==adopted_pid.to_string()));
    fs::write(harness.root.join("adoption-proof.json"),serde_json::to_vec_pretty(&json!({
        "engine":engine,"adopted":adopted,"aliveAfterPoll":alive,"brokerChildren":direct_children
    })).unwrap()).unwrap();
    let released=Instant::now();fs::write(harness.root.join("release-adopted"),b"exit").unwrap();
    let mut observed_zombie=false;
    let (last,group_gone)=loop{
        let current=witness(adopted_pid);
        observed_zombie|=current.as_ref().is_some_and(|value|value["state"]=="Z");
        let absent=unsafe{libc::kill(-worker_group,0)}!=0
            &&std::io::Error::last_os_error().raw_os_error()==Some(libc::ESRCH);
        if absent{break(witness(adopted_pid),true);}
        if released.elapsed()>=Duration::from_millis(500){break(current,false);}
        std::thread::sleep(Duration::from_millis(5));
    };
    fs::write(harness.root.join("reap-proof.json"),serde_json::to_vec_pretty(&json!({
        "elapsedMs":released.elapsed().as_millis(),"observedZombie":observed_zombie,
        "lastProcess":last,"groupGone":group_gone,
        "brokerChildren":fs::read_to_string(format!("/proc/{0}/task/{0}/children",harness.broker.id())).unwrap()
    })).unwrap()).unwrap();
    assert!(group_gone,"adopted zombie kept the worker process group visible beyond the original 500ms clean-exit drain");
    assert!(last.is_none(),"the exited adopted child was not reaped");
    let response=front.receive();assert_eq!(response["id"],2);
    assert_eq!(response["result"],json!({"workerPid":worker_group,"exitCode":0,"groupGone":true}));
    front.ping(3);
    let active=harness.wait_status(|status|status["phase"]=="active"&&status["sessions"][0]["clientPending"]==0);
    assert_eq!(active["engine"],engine,"reaping an adopted child must leave the same engine alive");
    assert_eq!(harness.diagnostic("request-park").unwrap()["accepted"],true);
    let asleep=harness.wait_status(|status|status["phase"]=="sleeping");
    assert_eq!(asleep["lastHibernate"]["epoch"],engine["epoch"]);
    assert_eq!(asleep["lastHibernate"]["engine"]["pid"],engine["pid"]);
    assert_eq!(asleep["lastHibernate"]["engine"]["processStartTime"],engine["processStartTime"]);
}

#[test]
fn unexpected_engine_exit_drains_adopted_children_without_replaying_work(){
    let mut harness=Harness::new("normal");let mut front=harness.connect();front.ping(1);
    front.send(json!({"jsonrpc":"2.0","id":2,"method":"test/crash-with-child"}));
    let deadline=Instant::now()+Duration::from_secs(3);
    loop{
        if harness.broker.try_wait().unwrap().is_some(){break;}
        assert!(Instant::now()<deadline,"broker retained an orphaned engine cohort after unexpected exit");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(harness.owned().iter().all(|identity|!unix::identity_is_live(identity).unwrap()));
    let events=fs::read_to_string(harness.root.join("events.jsonl")).unwrap();
    assert_eq!(events.lines().filter_map(|line|serde_json::from_str::<Value>(line).ok()).filter(|event|event["method"]=="test/crash-with-child").count(),1);
}

#[test]
fn engine_startup_timeout_is_configurable_and_enforced() {
    // Delay exceeds configured timeout -> broker fails with startup timeout.
    let mut failing = Harness::with_engine_environment("normal", None, &[
        ("SATORI_NATIVE_ENGINE_STARTUP_TIMEOUT_MS", Some("1000")),
        ("SATORI_TEST_READY_DELAY_MS", Some("1600")),
    ]);
    let mut front = failing.connect();
    front.send(json!({"jsonrpc":"2.0","id":1,"method":"ping"}));
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(exit) = failing.broker.try_wait().unwrap() {
            assert!(!exit.success());
            break;
        }
        assert!(Instant::now() < deadline, "broker did not enforce SATORI_NATIVE_ENGINE_STARTUP_TIMEOUT_MS");
        std::thread::sleep(Duration::from_millis(20));
    }
    let error: Value = serde_json::from_slice(&fs::read(failing.root.join("meta/error.json")).unwrap()).unwrap();
    assert_eq!(error["message"], "native engine startup timed out");

    // Delay stays below configured timeout -> ping succeeds.
    let succeeding = Harness::with_engine_environment("normal", None, &[
        ("SATORI_NATIVE_ENGINE_STARTUP_TIMEOUT_MS", Some("4000")),
        ("SATORI_TEST_READY_DELAY_MS", Some("1200")),
    ]);
    let mut ok_front = succeeding.connect();
    ok_front.socket.set_read_timeout(Some(Duration::from_secs(6))).unwrap();
    ok_front.ping(1);
}

#[test]
fn per_root_watch_upsert_and_remove_isolate_failures_and_exceed_legacy_manifest_cap() {
    let harness = Harness::new("normal");
    let mut front = harness.connect();
    let root_a = harness.root.join("workspace/root-a");
    let root_b = harness.root.join("workspace/root-b");
    fs::create_dir_all(&root_a).unwrap();
    fs::create_dir_all(&root_b).unwrap();
    let mut large_dirs = vec![".".to_owned()];
    for i in 0..950 {
        let rel = format!("dir-segment-exceeding-sixty-four-kib-legacy-manifest-limit-{i:04}/sub-{i:04}");
        fs::create_dir_all(root_a.join(&rel)).unwrap();
        large_dirs.push(rel);
    }
    assert!(serde_json::to_vec(&large_dirs).unwrap().len() > 64 * 1024);

    front.send(json!({
        "jsonrpc": "2.0", "id": 1, "method": "test/upsert-watch",
        "params": { "rootId": "root-a", "canonicalRoot": root_a, "directories": large_dirs }
    }));
    assert_eq!(front.receive()["result"], json!({}));
    let clean = harness.wait_status(|status| status["watches"].as_array().is_some_and(|w|
        w.len() == 1 && w[0]["rootId"] == "root-a" && w[0]["coverageLost"] == false
            && w[0]["dirtyEpoch"] == w[0]["acknowledgedEpoch"]
    ));
    let epoch_a = clean["watches"][0]["dirtyEpoch"].as_u64().unwrap();

    // Failing upsert for root-b (missing dir) returns structured ENOENT without breaking root-a.
    front.send(json!({
        "jsonrpc": "2.0", "id": 2, "method": "test/upsert-watch",
        "params": { "rootId": "root-b", "canonicalRoot": root_b, "directories": [".", "missing"] }
    }));
    assert_eq!(front.receive()["result"], json!({}));
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let log = fs::read_to_string(harness.root.join("events.jsonl")).unwrap_or_default();
        if log.contains("\"code\":\"ENOENT\"") { break; }
        assert!(Instant::now() < deadline, "missing structured ENOENT watch error");
        std::thread::sleep(Duration::from_millis(10));
    }
    let after_err = harness.diagnostic("status").unwrap()["status"].clone();
    assert_eq!(after_err["watches"].as_array().unwrap().len(), 1);
    assert_eq!(after_err["watches"][0]["rootId"], "root-a");
    assert_eq!(after_err["watches"][0]["dirtyEpoch"], epoch_a);
    assert_eq!(after_err["watches"][0]["coverageLost"], false);

    // Valid upsert for root-b succeeds alongside root-a, and remove drops only root-b.
    front.send(json!({
        "jsonrpc": "2.0", "id": 3, "method": "test/upsert-watch",
        "params": { "rootId": "root-b", "canonicalRoot": root_b, "directories": ["."] }
    }));
    assert_eq!(front.receive()["result"], json!({}));
    harness.wait_status(|status| status["watches"].as_array().is_some_and(|w| w.len() == 2));

    front.send(json!({
        "jsonrpc": "2.0", "id": 4, "method": "test/remove-watch",
        "params": { "rootId": "root-b" }
    }));
    assert_eq!(front.receive()["result"], json!({}));
    let after_remove = harness.wait_status(|status| status["watches"].as_array().is_some_and(|w| w.len() == 1));
    assert_eq!(after_remove["watches"][0]["rootId"], "root-a");
    assert_eq!(after_remove["watches"][0]["coverageLost"], false);
}
