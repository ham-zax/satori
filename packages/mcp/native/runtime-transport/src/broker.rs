use crate::budget::{ByteBudget, Reservation};
use crate::framing::{Frame, LineDecoder};
use crate::output::OutputQueue;
use crate::process::{self, EngineProcess};
use crate::protocol::{self, Bootstrap, ControlDecoder, ControlFrame, RpcKind, SessionPolicy};
use crate::requests::{Direction, RequestAdmissionError, RequestLedger, RpcId};
use crate::runtime::{self, control_parts, json_frame, message_parts, poll, pollfd};
use crate::unix::{self, ElectionLock, OwnedPath, ProcessIdentity};
use crate::watch::{WatchEvent, WatchRoot, WatchState, Watcher};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::time::{Duration, Instant};

const TRANSCRIPT_MAX: usize = 48 * 1024;
struct Initialization { id: RpcId, request: Frame, response: Option<Frame>, initialized: Option<Frame> }
impl Initialization {
    fn bytes(&self) -> usize { self.request.len() + self.response.as_ref().map_or(0, Frame::len) + self.initialized.as_ref().map_or(0, Frame::len) }
    fn value(&self) -> Result<Value, String> {
        let response = self.response.as_ref().ok_or("legacy initialization did not complete")?;
        Ok(json!({"request":serde_json::from_slice::<Value>(self.request.bytes()).map_err(|e|e.to_string())?,
            "response":serde_json::from_slice::<Value>(response.bytes()).map_err(|e|e.to_string())?,
            "initialized":self.initialized.as_ref().map(|frame|serde_json::from_slice::<Value>(frame.bytes())).transpose().map_err(|e|e.to_string())?}))
    }
}
struct Queued { frame: Frame, _overhead: Reservation }
enum FrontReadError { SessionEnded, Broker(String) }
impl From<String> for FrontReadError {
    fn from(error: String) -> Self { Self::Broker(error) }
}
struct Front {
    socket: UnixStream,
    decoder: LineDecoder,
    output: OutputQueue<RpcId>,
    ledger: RequestLedger,
    held: VecDeque<Queued>,
    session_id: Option<String>,
    policy: Option<SessionPolicy>,
    _policy_charge: Option<Reservation>,
    initialization: Option<Initialization>,
    opened: bool,
    ready: bool,
    restore_expected: bool,
    accepted_at: Instant,
    closing: bool,
    _overhead: Reservation,
}
struct Diagnostic {
    socket: UnixStream,
    decoder: LineDecoder,
    output: OutputQueue<()>,
    replied: bool,
    accepted_at: Instant,
    _overhead: Reservation,
}
struct Checkpoint {
    metadata: Frame,
    body: Option<Frame>,
    id: String,
    custody_until_ms: u64,
    committed: bool,
}
struct Preparing { id: String, started: Instant, committed: bool, commit_delivered: bool, commit_acknowledged: bool }
enum EngineDelivery { Response(String,RpcId), Commit { quiesce_id: String, checkpoint_id: String } }
#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase { Starting, Restoring, Active, Preparing, Sleeping, Stopping, Failed }
impl Phase {
    fn text(self) -> &'static str { match self { Self::Starting=>"starting",Self::Restoring=>"restoring",Self::Active=>"active",
        Self::Preparing=>"preparing",Self::Sleeping=>"sleeping",Self::Stopping=>"stopping",Self::Failed=>"failed" } }
}
struct Lifecycle { metadata: OwnedPath, socket: OwnedPath, diagnostic: OwnedPath, _lock: ElectionLock }
impl Drop for Lifecycle {
    fn drop(&mut self) { let _=self.metadata.remove_if_same(); let _=self.socket.remove_if_same(); let _=self.diagnostic.remove_if_same(); }
}
struct Broker {
    config: Bootstrap,
    identity: ProcessIdentity,
    listener: UnixListener,
    diagnostics: UnixListener,
    _lifecycle: Lifecycle,
    record: Value,
    next_socket_check: Instant,
    budget: ByteBudget,
    checkpoint_budget: ByteBudget,
    fronts: BTreeMap<u64,Front>,
    diagnostic_clients: BTreeMap<u64,Diagnostic>,
    next_connection: u64,
    engine: Option<EngineProcess>,
    engine_decoder: Option<ControlDecoder>,
    engine_output: OutputQueue<EngineDelivery>,
    engine_sessions: BTreeSet<String>,
    retired_preparations: VecDeque<String>,
    engine_ready: bool,
    engine_eof: bool,
    epoch: u64,
    phase: Phase,
    checkpoint: Option<Checkpoint>,
    preparing: Option<Preparing>,
    checkpoint_restored: bool,
    watcher: Watcher,
    pending_watch_events: Vec<WatchEvent>,
    inference_plans: Option<(u64,Frame)>,
    last_hibernate: Option<Value>,
    last_activity: Instant,
    next_park_attempt: Instant,
    stopping: bool,
    engine_shutdown_requested: bool,
    stop_started: Option<Instant>,
    engine_startup_timeout: Duration,
    front_admission_timeout: Duration,
}
fn bind_socket(path: &str) -> Result<(UnixListener,OwnedPath),String> {
    let listener=UnixListener::bind(path).map_err(|e|format!("cannot bind native runtime socket: {e}"))?;
    fs::set_permissions(path,fs::Permissions::from_mode(0o600)).map_err(|e|e.to_string())?;
    listener.set_nonblocking(true).map_err(|e|e.to_string())?;
    let owned=OwnedPath::capture(Path::new(path)).map_err(|e|e.to_string())?;
    Ok((listener,owned))
}
fn remove_stale_socket(path: &str) -> Result<(),String> {
    let metadata=match fs::symlink_metadata(path) { Ok(value)=>value,Err(error) if error.kind()==io::ErrorKind::NotFound=>return Ok(()),Err(error)=>return Err(error.to_string()) };
    if !metadata.file_type().is_socket() || metadata.uid()!=unsafe{libc::geteuid()} || metadata.mode()&0o077!=0 {
        return Err("native socket path is not an owner-only socket".into());
    }
    match UnixStream::connect(path) {
        Ok(_)=>return Err("refusing to replace a live native socket".into()),
        Err(error) if matches!(error.raw_os_error(),Some(libc::ECONNREFUSED)|Some(libc::ENOENT))=>{},
        Err(error)=>return Err(error.to_string()),
    }
    let owned=OwnedPath::capture(Path::new(path)).map_err(|e|e.to_string())?;
    owned.remove_if_same().map_err(|e|e.to_string())?; Ok(())
}
impl Broker {
    fn start(config: Bootstrap) -> Result<Option<Self>,String> {
        runtime::owned_directory(&config.paths.metadata_directory)?;
        runtime::owned_directory(&config.paths.socket_directory)?;
        let Some(lock)=ElectionLock::acquire(Path::new(&config.paths.lock_path)).map_err(|e|e.to_string())? else{return Ok(None)};
        if let Ok(metadata)=runtime::read_owned_json(&config.paths.metadata_path,protocol::ATTACH_MAX) {
            if let Some(identity)=runtime::identity_from_metadata(&metadata) {
                if unix::identity_is_live(&identity).map_err(|e|e.to_string())? { return Ok(None); }
            }
        }
        remove_stale_socket(&config.paths.socket_path)?;
        let diagnostic_path=format!("{}.control",config.paths.socket_path);
        remove_stale_socket(&diagnostic_path)?;
        let (listener,socket)=bind_socket(&config.paths.socket_path)?;
        let (diagnostics,diagnostic)=match bind_socket(&diagnostic_path) {Ok(value)=>value,Err(error)=>{let _=socket.remove_if_same();return Err(error)}};
        let identity=unix::process_identity(std::process::id()).map_err(|e|e.to_string())?.ok_or("broker has no process identity")?;
        let socket_stat=fs::symlink_metadata(&config.paths.socket_path).map_err(|e|e.to_string())?;
        let diagnostic_stat=fs::symlink_metadata(&diagnostic_path).map_err(|e|e.to_string())?;
        let record=json!({
            "formatVersion":1,"protocolVersion":crate::shared_protocol_version(),"nativeProtocolVersion":crate::protocol_version(),
            "hostPid":identity.pid,"bootId":identity.boot_id,"processStartTime":identity.process_start_time,
            "mcpVersion":config.runtime.mcp_version,"sharedRuntimeIdentityHash":config.runtime.hash,
            "installedRuntimeRoot":config.runtime.installed_runtime_root,"ownershipToken":process::nonce()?,
            "socketPath":config.paths.socket_path,"socketDevice":socket_stat.dev(),"socketInode":socket_stat.ino(),
            "diagnosticSocketPath":diagnostic_path,"diagnosticSocketDevice":diagnostic_stat.dev(),"diagnosticSocketInode":diagnostic_stat.ino(),
            "readyAt":process::timestamp()
        });
        let metadata=match runtime::write_owned_json(&config.paths.metadata_path,&record) {Ok(value)=>value,Err(error)=>{let _=socket.remove_if_same();let _=diagnostic.remove_if_same();return Err(error)}};
        let budget=ByteBudget::new(protocol::BUFFER_MAX);
        let checkpoint_budget=ByteBudget::new(protocol::CHECKPOINT_MAX);
        let engine_startup_timeout=runtime::timeout_ms_from_env(
            "SATORI_NATIVE_ENGINE_STARTUP_TIMEOUT_MS",
            runtime::ENGINE_STARTUP_TIMEOUT_DEFAULT_MS,
            runtime::TIMEOUT_MIN_MS,
            runtime::TIMEOUT_MAX_MS,
        );
        let front_admission_timeout=runtime::timeout_ms_from_env(
            "SATORI_NATIVE_ATTACH_TIMEOUT_MS",
            runtime::ATTACH_TIMEOUT_DEFAULT_MS,
            runtime::TIMEOUT_MIN_MS,
            runtime::TIMEOUT_MAX_MS,
        );
        Ok(Some(Self{config,identity,listener,diagnostics,_lifecycle:Lifecycle{metadata,socket,diagnostic,_lock:lock},record,next_socket_check:Instant::now(),
            engine_output:OutputQueue::new(budget.clone()),budget,checkpoint_budget,fronts:BTreeMap::new(),diagnostic_clients:BTreeMap::new(),
            next_connection:0,engine:None,engine_decoder:None,engine_sessions:BTreeSet::new(),retired_preparations:VecDeque::new(),engine_ready:false,engine_eof:false,epoch:0,phase:Phase::Sleeping,
            checkpoint:None,preparing:None,checkpoint_restored:true,watcher:Watcher::new()?,pending_watch_events:Vec::new(),
            inference_plans:None,last_hibernate:None,last_activity:Instant::now(),next_park_attempt:Instant::now(),stopping:false,engine_shutdown_requested:false,stop_started:None,
            engine_startup_timeout,front_admission_timeout}))
    }
    fn send(&mut self,kind:&str,payload:Value,request:Option<&str>)->Result<(),String>{
        self.engine_output.push(control_parts(self.epoch,request,kind,payload,&self.budget)?,None)
    }
    fn session_ids(&self)->Vec<String>{self.fronts.values().filter_map(|front|front.session_id.clone()).collect()}
    fn front_key(&self,id:&str)->Option<u64>{self.fronts.iter().find_map(|(key,front)|(front.session_id.as_deref()==Some(id)).then_some(*key))}
    fn transport_drained(&self)->bool{
        self.engine_output.is_empty() && self.engine_decoder.as_ref().is_none_or(|decoder|decoder.partial_bytes()==0)
            && self.fronts.values().all(|front|front.session_id.is_some() && front.ready && front.ledger.is_drained()
                && front.held.is_empty() && front.decoder.partial_bytes()==0 && front.output.is_empty()
                && front.initialization.as_ref().is_none_or(|initialization|initialization.response.is_some()))
    }
    fn park(&mut self,reason:&str)->Result<bool,String>{
        if self.stopping || self.phase!=Phase::Active {return Ok(false);}
        if self.preparing.is_some() || !self.transport_drained() || !self.watcher.table.is_clean(){return Ok(false);}
        let id=process::nonce()?;
        self.send("prepare_hibernate",json!({"quiesceId":id,"reason":reason}),Some(&id))?;
        self.preparing=Some(Preparing{id,started:Instant::now(),committed:false,commit_delivered:false,commit_acknowledged:false});self.phase=Phase::Preparing;Ok(true)
    }
    fn abort_preparation(&mut self,reason:&str)->Result<(),String>{
        if let Some(preparing)=self.preparing.as_ref(){
            if preparing.committed{return Ok(());}
            let id=preparing.id.clone();
            self.send("abort_hibernate",json!({"quiesceId":id,"reason":reason}),Some(&id))?;
            self.retire_preparation(id);
            self.preparing=None;self.checkpoint=None;self.phase=Phase::Active;
            self.next_park_attempt=Instant::now()+Duration::from_secs(1);
        }
        Ok(())
    }
    fn retire_preparation(&mut self,id:String){
        if self.retired_preparations.len()==16{self.retired_preparations.pop_front();}
        self.retired_preparations.push_back(id);
    }
    fn resume_after_rejected_preparation(&mut self)->Result<(),String>{
        let preparing=self.preparing.take().ok_or("no preparation to resume")?;
        if preparing.commit_acknowledged{return Err("engine rejected a commit it already acknowledged".into());}
        self.retire_preparation(preparing.id);self.checkpoint=None;
        self.phase=if self.stopping{Phase::Stopping}else{Phase::Active};
        let live:BTreeSet<_>=self.session_ids().into_iter().collect();
        let closed:Vec<_>=self.engine_sessions.difference(&live).cloned().collect();
        for id in closed{
            self.send("session.close",json!({"sessionId":id,"reason":"frontend closed during rejected hibernation"}),None)?;
            self.engine_sessions.remove(&id);
        }
        let keys:Vec<_>=self.fronts.iter().filter(|(_,front)|front.session_id.is_some()&&!front.opened&&!front.closing).map(|(key,_)|*key).collect();
        for key in keys{self.open_session(key)?;}
        let events=std::mem::take(&mut self.pending_watch_events);self.watch_events(events)?;
        self.next_park_attempt=Instant::now()+Duration::from_secs(1);
        Ok(())
    }
    fn wake(&mut self)->Result<(),String>{
        if self.engine.is_some() || self.stopping{return Ok(());}
        self.epoch=self.epoch.checked_add(1).filter(|epoch|*epoch<=protocol::MAX_SAFE_INTEGER).ok_or("native engine epoch exhausted")?;
        let engine=EngineProcess::spawn(&self.config,self.epoch)?;
        self.engine_decoder=Some(ControlDecoder::new(self.epoch,self.budget.clone(),self.checkpoint_budget.clone()));
        self.engine_output=OutputQueue::new(self.budget.clone());
        self.engine=Some(engine);self.engine_ready=false;self.engine_eof=false;self.engine_sessions.clear();self.retired_preparations.clear();self.phase=Phase::Starting;self.checkpoint_restored=self.checkpoint.is_none();
        for front in self.fronts.values_mut(){front.opened=false;front.ready=false;front.restore_expected=false;}
        Ok(())
    }
    fn stop(&mut self)->Result<(),String>{
        if self.stopping{return Ok(());}
        self.abort_preparation("shutdown")?;
        self.stopping=true;self.stop_started=Some(Instant::now());
        let keys:Vec<_>=self.fronts.keys().copied().collect();
        for key in keys{self.close_front(key,"broker shutdown")?;}
        // An outstanding restore can still acknowledge before the engine drains.
        if self.preparing.is_none() && self.phase!=Phase::Restoring{self.phase=Phase::Stopping;}Ok(())
    }
    fn status(&self)->Value{
        let sessions:Vec<_>=self.fronts.values().filter_map(|front|front.session_id.as_ref().map(|id|json!({
            "sessionId":id,"clientPending":front.ledger.pending(Direction::Client),"reversePending":front.ledger.pending(Direction::Engine),
            "inputBytes":front.held.iter().map(|queued|queued.frame.len()).sum::<usize>(),"outputBytes":front.output.len(),
            "partialBytes":front.decoder.partial_bytes(),"ready":front.ready}))).collect();
        // Diagnostics and retained restore metadata are owned custody, not pending MCP/engine wire bytes.
        let buffered=self.engine_output.buffered_bytes()+self.engine_decoder.as_ref().map_or(0,ControlDecoder::buffered_bytes)
            +self.fronts.values().map(|front|front.held.iter().map(|queued|queued.frame.len()).sum::<usize>()
                +front.decoder.partial_bytes()+front.output.buffered_bytes()).sum::<usize>();
        let mut status=json!({"phase":self.phase.text(),"broker":self.identity,
            "engine":self.engine.as_ref().map(|engine|json!({"epoch":engine.epoch,"pid":engine.identity.pid,"bootId":engine.identity.boot_id,"processStartTime":engine.identity.process_start_time})),
            "sessions":sessions,"bufferedBytes":buffered,"ownedBufferBytes":self.budget.used(),"checkpointBytes":self.checkpoint_budget.used(),
            "checkpointCommitted":self.checkpoint.as_ref().is_some_and(|checkpoint|checkpoint.committed),
            "watches":self.watcher.table.states(),"inferencePlans":self.inference_plans.as_ref().and_then(|(epoch,frame)|serde_json::from_slice::<Value>(frame.bytes()).ok().map(|value|json!({"epoch":epoch,"plans":value["payload"]["plans"]})))});
        if let Some(receipt)=&self.last_hibernate{status["lastHibernate"]=receipt.clone();}
        status
    }
    fn accept_fronts(&mut self)->Result<(),String>{
        for _ in 0..16{
            let (socket,_)=match self.listener.accept(){Ok(value)=>value,Err(error) if error.kind()==io::ErrorKind::WouldBlock=>break,Err(error)=>return Err(error.to_string())};
            if self.stopping || self.fronts.len()>=64 || unix::verify_peer(&socket,unsafe{libc::geteuid()}).is_err(){continue;}
            socket.set_nonblocking(true).map_err(|e|e.to_string())?;
            self.next_connection+=1;let key=self.next_connection;
            self.fronts.insert(key,Front{socket,decoder:LineDecoder::new(protocol::ATTACH_MAX,self.budget.clone()),
                output:OutputQueue::new(self.budget.clone()),ledger:RequestLedger::new(protocol::MAX_PENDING,self.budget.clone()),
                held:VecDeque::new(),session_id:None,policy:None,_policy_charge:None,initialization:None,
                opened:false,ready:false,restore_expected:false,accepted_at:Instant::now(),closing:false,
                _overhead:self.budget.reserve(4096)?});
        }Ok(())
    }
    fn attach_front(&mut self,key:u64,frame:Frame)->Result<(),FrontReadError>{
        let value:Value=serde_json::from_slice(frame.bytes()).map_err(|_|FrontReadError::SessionEnded)?;
        let roots=value["workspaceRoots"].as_array().ok_or(FrontReadError::SessionEnded)?;
        if value["type"]!="satori-shared-runtime-attach" || value["protocolVersion"]!=crate::shared_protocol_version()
            || value.get("launcherNonce").is_some() || value["sharedRuntimeIdentityHash"]!=self.config.runtime.hash
            || value["installedRuntimeRoot"]!=self.config.runtime.installed_runtime_root || value["mcpVersion"]!=self.config.runtime.mcp_version
            || !value["challengeNonce"].as_str().is_some_and(|nonce|protocol::is_hex(nonce,48))
            || roots.is_empty() || roots.len()>16 || roots.iter().any(|root|!root.as_str().is_some_and(protocol::absolute))
            || value.get("autoIndexOnStart").is_some_and(|flag|!flag.is_boolean()){
            return Err(FrontReadError::SessionEnded);
        }
        let policy=SessionPolicy{workspace_roots:roots.iter().map(|root|root.as_str().unwrap().into()).collect(),
            allow_broad_roots:value["allowBroadRoots"]==true,allow_implicit_broad_container_root:value["allowImplicitBroadContainerRoot"]==true,
            auto_index_on_start:value["autoIndexOnStart"]!=false,compact_tool_profile:value["compactToolProfile"]==true};
        let session_id=process::nonce()?;
        let response=json!({"type":"satori-shared-runtime-attached","protocolVersion":crate::shared_protocol_version(),"accepted":true,
            "sharedRuntimeIdentityHash":self.config.runtime.hash,"installedRuntimeRoot":self.config.runtime.installed_runtime_root,
            "mcpVersion":self.config.runtime.mcp_version,"hostPid":self.identity.pid,"bootId":self.identity.boot_id,
            "processStartTime":self.identity.process_start_time,"challengeNonce":value["challengeNonce"]});
        let response=json_frame(&response,protocol::ATTACH_MAX,&self.budget)?;
        self.abort_preparation("session attach")?;
        let front=self.fronts.get_mut(&key).ok_or_else(||FrontReadError::Broker("attach frontend disappeared".into()))?;
        front.session_id=Some(session_id);front._policy_charge=Some(self.budget.reserve(frame.len())?);
        front.policy=Some(policy);front.decoder=LineDecoder::new(protocol::MESSAGE_MAX,self.budget.clone());
        front.output.push(vec![response],None)?;
        self.last_activity=Instant::now();
        if self.engine_ready && self.preparing.as_ref().is_none_or(|preparing|!preparing.committed){self.open_session(key)?;}
        Ok(())
    }
    fn saved_state(&self,session_id:&str)->Result<Option<Value>,String>{
        let Some(checkpoint)=&self.checkpoint else{return Ok(None)};
        let value:Value=serde_json::from_slice(checkpoint.metadata.bytes()).map_err(|e|e.to_string())?;
        Ok(value["payload"]["sessions"].as_array().and_then(|sessions|sessions.iter().find(|session|session["sessionId"]==session_id)).map(|session|session["state"].clone()))
    }
    fn open_session(&mut self,key:u64)->Result<(),String>{
        let (id,policy)={
            let front=self.fronts.get(&key).ok_or("missing native session")?;
            if front.opened || front.closing{return Ok(());}
            (front.session_id.clone().ok_or("unattached frontend")?,front.policy.clone().ok_or("missing immutable policy")?)
        };
        let state=self.saved_state(&id)?;
        let restoring=state.is_some();
        let payload=if let Some(state)=state{
            let initialization=self.fronts[&key].initialization.as_ref().map(Initialization::value).transpose()?;
            json!({"sessionId":id,"policy":policy,"initialization":initialization,"state":state})
        }else{json!({"sessionId":id,"policy":policy})};
        self.send(if restoring{"session.restore"}else{"session.open"},payload,Some(&id))?;
        self.engine_sessions.insert(id);
        let front=self.fronts.get_mut(&key).unwrap();front.opened=true;front.restore_expected=restoring;Ok(())
    }
    fn forward(&mut self,key:u64,frame:Frame)->Result<(),String>{
        let info=protocol::inspect_rpc(frame.bytes())?;
        let front=self.fronts.get(&key).ok_or("missing message frontend")?;
        let id=front.session_id.as_ref().ok_or("unattached message frontend")?.clone();
        let (token,delivered)=match info.kind{
            RpcKind::Request(request)=>(Some(front.ledger.request_token(&request).ok_or("missing admitted request token")?),None),
            RpcKind::Response(request)=>(None,Some(EngineDelivery::Response(id.clone(),request))),
            RpcKind::Notification=>(None,None),
        };
        self.engine_output.push(message_parts(self.epoch,&id,token,frame,&self.budget)?,delivered)
    }
    fn front_message(&mut self,key:u64,frame:Frame)->Result<(),FrontReadError>{
        if self.fronts.get(&key).is_none_or(|front|front.session_id.is_none()){return self.attach_front(key,frame);}
        let info=protocol::inspect_rpc(frame.bytes()).map_err(|_|FrontReadError::SessionEnded)?;
        self.abort_preparation("client activity")?;
        let is_response=matches!(info.kind,RpcKind::Response(_));
        let front=self.fronts.get_mut(&key).ok_or_else(||FrontReadError::Broker("missing frontend".into()))?;
        if front.closing{return Ok(());}
        match &info.kind{
            RpcKind::Request(id)=>{
                front.ledger.admit_client(id.clone(),process::nonce()?).map_err(|error|match error{
                    RequestAdmissionError::Rejected(_)=>FrontReadError::SessionEnded,
                    RequestAdmissionError::Internal(error)=>FrontReadError::Broker(error),
                })?;
                if info.method.as_deref()==Some("initialize"){
                    if frame.len()>TRANSCRIPT_MAX{return Err(FrontReadError::SessionEnded);}
                    front.initialization=Some(Initialization{id:id.clone(),request:frame.clone(),response:None,initialized:None});
                }
            },
            RpcKind::Response(id)=>front.ledger.begin_response(Direction::Engine,id).map_err(|_|FrontReadError::SessionEnded)?,
            RpcKind::Notification=>{
                if info.method.as_deref()==Some("notifications/initialized"){
                    if let Some(initialization)=front.initialization.as_mut(){
                        initialization.initialized=Some(frame.clone());
                        if initialization.bytes()>TRANSCRIPT_MAX{return Err(FrontReadError::SessionEnded);}
                    }
                }
            }
        }
        self.last_activity=Instant::now();
        let deliver=self.engine_ready && front.opened && (is_response || (self.phase==Phase::Active && front.ready));
        if deliver{self.forward(key,frame)?;}
        else{
            let overhead=self.budget.reserve(128)?;
            self.fronts.get_mut(&key).unwrap().held.push_back(Queued{frame,_overhead:overhead});
            if self.engine.is_none(){self.wake()?;}
        }
        Ok(())
    }
    fn read_front(&mut self,key:u64)->Result<(),FrontReadError>{
        let mut buffer=[0u8;64*1024];
        let count=match self.fronts.get_mut(&key).unwrap().socket.read(&mut buffer){
            Ok(0)=>return Err(FrontReadError::SessionEnded),Ok(count)=>count,
            Err(error) if matches!(error.kind(),io::ErrorKind::WouldBlock|io::ErrorKind::Interrupted)=>return Ok(()),
            Err(_)=>return Err(FrontReadError::SessionEnded)};
        let mut offset=0;
        while offset<count{
            let take=buffer[offset..count].iter().position(|byte|*byte==b'\n').map_or(count-offset,|n|n+1);
            let mut frame=None;
            self.fronts.get_mut(&key).unwrap().decoder.feed(&buffer[offset..offset+take],|value|{frame=Some(value);Ok(())})
                .map_err(|_|FrontReadError::SessionEnded)?;
            offset+=take;
            if let Some(frame)=frame{self.front_message(key,frame)?;}
        }Ok(())
    }
    fn close_front(&mut self,key:u64,reason:&str)->Result<(),String>{
        let Some(front)=self.fronts.remove(&key)else{return Ok(())};
        self.abort_preparation("session detach")?;
        if front.opened && self.engine_ready && self.preparing.as_ref().is_none_or(|preparing|!preparing.committed){
            self.send("session.close",json!({"sessionId":front.session_id,"reason":reason}),None)?;
            if let Some(id)=front.session_id.as_ref(){self.engine_sessions.remove(id);}
        }
        self.last_activity=Instant::now();
        self.maybe_active();
        Ok(())
    }
    fn reject_policy(&mut self,key:u64,reason:&str)->Result<(),String>{
        let front=self.fronts.get_mut(&key).ok_or("missing rejected frontend")?;
        if front.ready{return self.close_front(key,reason);}
        let request=front.held.iter().find_map(|queued|{
            let info=protocol::inspect_rpc(queued.frame.bytes()).ok()?;
            match info.kind{RpcKind::Request(id)=>Some((id,serde_json::from_slice::<Value>(queued.frame.bytes()).ok()?["id"].clone())),_=>None}
        });
        front.opened=false;front.closing=true;front.held.clear();
        if let Some((id,wire_id))=request{
            front.ledger.begin_response(Direction::Client,&id)?;
            let reason:String=reason.chars().take(2048).collect();
            let response=json_frame(&json!({"jsonrpc":"2.0","id":wire_id,"error":{"code":-32602,"message":reason}}),protocol::MESSAGE_MAX,&self.budget)?;
            front.output.push(vec![response],Some(id))?;
        }
        Ok(())
    }
    fn flush_held(&mut self)->Result<(),String>{
        if self.phase!=Phase::Active{return Ok(());}
        let keys:Vec<_>=self.fronts.iter().filter(|(_,front)|front.ready&&!front.closing).map(|(key,_)|*key).collect();
        for key in keys{
            for _ in 0..64{
                let Some(queued)=self.fronts.get_mut(&key).unwrap().held.pop_front()else{break};
                self.forward(key,queued.frame)?;
            }
        }Ok(())
    }
    fn restore_after_ready(&mut self)->Result<(),String>{
        if let Some(checkpoint)=self.checkpoint.as_mut(){
            if process::now_ms()>=checkpoint.custody_until_ms{checkpoint.body=None;}
            let value:Value=serde_json::from_slice(checkpoint.metadata.bytes()).map_err(|e|e.to_string())?;
            let body=checkpoint.body.clone();let expired=body.is_none();
            let id=checkpoint.id.clone();let custody_until=checkpoint.custody_until_ms;
            let payload=json!({"checkpointId":id,"byteLength":body.as_ref().map_or(0,Frame::len),"custodyUntilMs":custody_until,
                "expired":expired,"sessionIds":self.session_ids(),"watchState":value["payload"]["watchState"],
                "watches":self.watcher.table.states()});
            let mut parts=control_parts(self.epoch,Some(&id),"restore_checkpoint",payload,&self.budget)?;
            if let Some(body)=body{parts.push(body);}
            self.engine_output.push(parts,None)?;self.phase=Phase::Restoring;self.checkpoint_restored=false;
        }else{self.phase=Phase::Active;self.checkpoint_restored=true;}
        let keys:Vec<_>=self.fronts.iter().filter(|(_,front)|front.session_id.is_some()&&!front.closing).map(|(key,_)|*key).collect();
        for key in keys{self.open_session(key)?;}
        let events=std::mem::take(&mut self.pending_watch_events);
        for event in events{self.send("watch.event",serde_json::to_value(event).map_err(|e|e.to_string())?,None)?;}
        self.maybe_active();
        Ok(())
    }
    fn maybe_active(&mut self){
        if self.engine_ready && self.checkpoint_restored && self.preparing.is_none()
            && self.fronts.values().all(|front|front.session_id.is_none()||front.ready||front.closing){
            self.phase=if self.stopping{Phase::Stopping}else{Phase::Active};
        }
    }
    fn watch_events(&mut self,events:Vec<WatchEvent>)->Result<(),String>{
        if self.stopping || events.is_empty(){return Ok(());}
        self.last_activity=Instant::now();self.abort_preparation("source event")?;
        if self.engine_ready && self.preparing.as_ref().is_none_or(|preparing|!preparing.committed){
            for event in events{self.send("watch.event",serde_json::to_value(event).map_err(|e|e.to_string())?,None)?;}
        }else{
            if self.pending_watch_events.len()+events.len()>256{
                self.pending_watch_events=self.watcher.table.lose_all("pending_native_watch_capacity")?;
            }else{self.pending_watch_events.extend(events);}
            if self.engine.is_none()&&!self.stopping{self.wake()?;}
        }Ok(())
    }
    fn engine_frame(&mut self,frame:ControlFrame)->Result<(),String>{
        let envelope=protocol::parse_header(frame.header.bytes(),self.epoch)?;
        let request=envelope.correlation()?;
        let kind=envelope.kind.to_owned();
        if self.preparing.as_ref().is_some_and(|preparing|preparing.committed)
            && !matches!(kind.as_str(),"hibernate_committed"|"error"){
            return Err("engine produced new work after its prepared commit boundary".into());
        }
        if kind=="session.message"{
            if !self.engine_ready{return Err("engine sent RPC before identity attestation".into());}
            let payload:protocol::SessionMessage<'_>=serde_json::from_str(envelope.payload.get()).map_err(|e|e.to_string())?;
            let Some(key)=self.front_key(payload.session_id)else{return Ok(())};
            let message=protocol::raw_slice(&frame.header,payload.message)?;
            let info=protocol::inspect_rpc(message.bytes())?;
            let front=self.fronts.get_mut(&key).unwrap();
            let completion=match &info.kind{
                RpcKind::Request(id)=>{front.ledger.admit(Direction::Engine,id.clone())?;None},
                RpcKind::Response(id)=>{
                    front.ledger.begin_response(Direction::Client,id)?;
                    if let Some(initialization)=front.initialization.as_mut(){
                        if initialization.id==*id{
                            if info.successful{
                                if initialization.bytes()+message.len()>TRANSCRIPT_MAX{
                                    let original:Value=serde_json::from_slice(message.bytes()).map_err(|e|e.to_string())?;
                                    let failure=json_frame(&json!({"jsonrpc":"2.0","id":original["id"],"error":{"code":-32603,
                                        "message":"Initialization transcript exceeds native restore metadata limit."}}),protocol::MESSAGE_MAX,&self.budget)?;
                                    front.initialization=None;front.closing=true;
                                    front.output.push(vec![failure],Some(id.clone()))?;
                                    return Ok(());
                                }
                                initialization.response=Some(message.clone());
                            }
                        }
                    }
                    Some(id.clone())
                },
                RpcKind::Notification=>None
            };
            front.output.push(vec![message,Frame::from_vec(b"\n".to_vec(),&self.budget)?],completion)?;
            self.last_activity=Instant::now();return Ok(());
        }
        if kind=="session.settled"{
            let receipt:protocol::SessionSettlement<'_>=serde_json::from_str(envelope.payload.get())
                .map_err(|_|"invalid native request settlement")?;
            if !self.engine_ready || request.is_some() || receipt.reason!="cancelled"
                || !protocol::is_hex(receipt.session_id,48)
                || !protocol::is_hex(receipt.request_token,protocol::REQUEST_TOKEN_LEN){
                return Err("invalid native request settlement".into());
            }
            let id=RpcId::from_value(&receipt.request_id).map_err(|_|"invalid native request settlement")?;
            // A frontend can detach while this receipt is already in the engine's output.
            let Some(key)=self.front_key(receipt.session_id)else{return Ok(())};
            self.fronts.get_mut(&key).unwrap().ledger.settle_cancelled(&id,receipt.request_token)?;
            self.last_activity=Instant::now();
            return Ok(());
        }
        let payload=envelope.value()?;
        match kind.as_str(){
            "engine.ready"=>{
                let engine=self.engine.as_ref().ok_or("unowned engine ready")?;
                if self.engine_ready || payload["nonce"]!=engine.nonce || payload["pid"]!=engine.identity.pid
                    || payload["bootId"]!=engine.identity.boot_id || payload["processStartTime"]!=engine.identity.process_start_time
                    || payload["runtimeIdentityHash"]!=self.config.runtime.hash
                    || !unix::identity_is_live(&engine.identity).map_err(|e|e.to_string())?{
                    return Err("native engine identity attestation failed".into());
                }
                self.engine_ready=true;
                if !self.stopping{self.restore_after_ready()?;}
            },
            "engine.plan"=>{
                if !self.engine_ready || !payload["plans"].is_array(){return Err("invalid native engine plan record".into());}
                self.inference_plans=Some((self.epoch,frame.header));
            },
            "session.ready"=>{
                let id=payload["sessionId"].as_str().ok_or("session.ready has no session ID")?;
                let Some(key)=self.front_key(id)else{return Ok(())};
                let front=self.fronts.get_mut(&key).unwrap();
                if !front.opened || front.ready || payload["restored"].as_bool()!=Some(front.restore_expected){return Err("unexpected native session ready".into());}
                front.ready=true;self.maybe_active();
            },
            "session.close"=>{
                let id=payload["sessionId"].as_str().ok_or("session.close has no session ID")?;
                self.engine_sessions.remove(id);
                if let Some(key)=self.front_key(id){self.reject_policy(key,payload["reason"].as_str().unwrap_or("Engine session closed"))?;}
                self.maybe_active();
            },
            "restored"=>{
                let checkpoint=self.checkpoint.as_ref().ok_or("unexpected native checkpoint acknowledgement")?;
                if self.phase!=Phase::Restoring || payload["checkpointId"]!=checkpoint.id || request.as_deref()!=Some(checkpoint.id.as_str()){
                    return Err("native checkpoint acknowledgement identity mismatch".into());
                }
                self.checkpoint=None;self.checkpoint_restored=true;self.maybe_active();
            },
            "watch.replace"=>{
                if !self.engine_ready{return Err("watch manifest before engine attestation".into());}
                self.abort_preparation("watch manifest")?;
                let roots:Vec<WatchRoot>=serde_json::from_value(payload["roots"].clone()).map_err(|e|e.to_string())?;
                match self.watcher.replace(&roots){
                    Ok(())=>self.send("watch.ack",json!({"stage":"installed","roots":self.watcher.table.states()}),request.as_deref())?,
                    Err(error)=>{
                        self.send("error",json!({"code":"EWATCH_INSTALL","message":error,"relatedType":"watch.replace"}),request.as_deref())?;
                        let events=self.watcher.table.lose_all("manifest_install_failed")?;self.watch_events(events)?;
                    }
                }
            },
            "watch.upsert"=>{
                if !self.engine_ready{return Err("watch manifest before engine attestation".into());}
                self.abort_preparation("watch manifest")?;
                let root:WatchRoot=serde_json::from_value(payload["root"].clone()).map_err(|e|e.to_string())?;
                match self.watcher.upsert(&root){
                    Ok(state)=>self.send("watch.ack",json!({"stage":"installed","roots":[state]}),request.as_deref())?,
                    Err(error)=>{
                        self.send("error",json!({"code":error.code,"message":error.message,"relatedType":"watch.upsert","rootId":root.root_id}),request.as_deref())?;
                        if let Some(event)=self.watcher.table.lose_root(&root.root_id,"manifest_install_failed")?{
                            self.watch_events(vec![event])?;
                        }
                    }
                }
            },
            "watch.remove"=>{
                if !self.engine_ready{return Err("watch manifest before engine attestation".into());}
                self.abort_preparation("watch manifest")?;
                let root_id=payload["rootId"].as_str().filter(|id|!id.is_empty()&&id.len()<=256).ok_or("invalid watch remove root ID")?;
                let removed=self.watcher.remove(root_id);
                self.send("watch.ack",json!({"stage":"removed","rootId":root_id,"removed":removed,"roots":self.watcher.table.states()}),request.as_deref())?;
            },
            "watch.ack"=>{
                if payload["stage"]!="parity"{return Err("unexpected native watch acknowledgement stage".into());}
                let observations:Vec<WatchState>=serde_json::from_value(payload["roots"].clone()).map_err(|e|e.to_string())?;
                let (events,drained)=self.watcher.drain()?;self.watch_events(events)?;
                let accepted=drained&&self.watcher.table.acknowledge(&observations);
                self.send("watch.ack",json!({"stage":"parity","accepted":accepted,"roots":self.watcher.table.states()}),request.as_deref())?;
            },
            "hibernate_prepared"=>{
                let quiesce=payload["quiesceId"].as_str().filter(|id|!id.is_empty()&&id.len()<=128).ok_or("invalid prepared quiescence ID")?;
                let current=self.preparing.as_ref().is_some_and(|preparing|preparing.id==quiesce&&!preparing.committed&&request.as_deref()==Some(preparing.id.as_str()));
                if !current{
                    self.send("abort_hibernate",json!({"quiesceId":quiesce,"reason":"preparation is no longer current"}),request.as_deref())?;
                    return Ok(());
                }
                let (events,drained)=self.watcher.drain()?;self.watch_events(events)?;
                if !drained || !self.transport_drained() || !self.watcher.table.is_clean() || self.preparing.as_ref().is_none_or(|preparing|preparing.id!=quiesce){
                    self.abort_preparation("quiescence changed before custody commit")?;return Ok(());
                }
                let checkpoint=&payload["checkpoint"];
                let id=checkpoint["checkpointId"].as_str().filter(|id|!id.is_empty()&&id.len()<=128).ok_or("invalid prepared checkpoint ID")?.to_owned();
                let custody_until_ms=checkpoint["custodyUntilMs"].as_u64().filter(|time|*time<=protocol::MAX_SAFE_INTEGER).ok_or("invalid checkpoint custody deadline")?;
                let sessions=payload["sessions"].as_array().ok_or("prepared checkpoint is missing session state")?;
                let mut ids:Vec<_>=sessions.iter().map(|session|session["sessionId"].as_str().ok_or("invalid prepared session identity")).collect::<Result<_,_>>()?;
                ids.sort_unstable();let mut live=self.session_ids();live.sort();
                if ids.len()!=live.len() || ids.iter().zip(&live).any(|(id,live)|*id!=live) || !payload["watchState"].is_object(){
                    return Err("prepared session custody differs from the live cohort".into());
                }
                let body=frame.body.ok_or("prepared checkpoint body is missing")?;
                if body.is_empty(){return Err("prepared checkpoint omitted its codec body".into());}
                self.checkpoint=Some(Checkpoint{metadata:frame.header,body:Some(body),id:id.clone(),custody_until_ms,committed:true});
                self.preparing.as_mut().unwrap().committed=true;
                let parts=control_parts(self.epoch,request.as_deref(),"commit_hibernate",json!({"quiesceId":quiesce,"checkpointId":id}),&self.budget)?;
                self.engine_output.push(parts,Some(EngineDelivery::Commit{quiesce_id:quiesce.into(),checkpoint_id:id}))?;
            },
            "hibernate_committed"=>{
                let preparing=self.preparing.as_mut().ok_or("unowned engine commit acknowledgement")?;
                let checkpoint=self.checkpoint.as_ref().ok_or("commit acknowledgement without custody")?;
                if !preparing.committed || preparing.commit_acknowledged || payload["quiesceId"]!=preparing.id
                    || payload["checkpointId"]!=checkpoint.id || request.as_deref()!=Some(preparing.id.as_str()){
                    return Err("engine commit acknowledgement identity mismatch".into());
                }
                preparing.commit_acknowledged=true;
            },
            "error"=>{
                let refusal=matches!(payload["code"].as_str(),Some("EENGINE_BUSY"|"EQUIESCENCE_ABORTED"|"EQUIESCENCE_CHANGED"))
                    && matches!(payload["relatedType"].as_str(),Some("prepare_hibernate"|"commit_hibernate"))
                    && payload["quiesceId"].as_str()==request.as_deref();
                if refusal&&self.preparing.as_ref().is_some_and(|preparing|request.as_deref()==Some(preparing.id.as_str())){
                    self.resume_after_rejected_preparation()?;
                }else if refusal&&request.as_ref().is_some_and(|id|self.retired_preparations.contains(id)){
                    // Its owner already aborted this exact preparation. It cannot affect the current epoch.
                }else{return Err(format!("engine rejected native control: {}",payload["code"].as_str().unwrap_or("unknown")));}
            },
            _=>return Err("unexpected engine control direction".into())
        }Ok(())
    }
    fn read_engine(&mut self)->Result<(),String>{
        if self.engine_eof{return Ok(());}
        let mut buffer=[0u8;64*1024];
        let count=match self.engine.as_mut().ok_or("missing engine")?.socket.read(&mut buffer){
            Ok(0)=>{self.engine_decoder.as_ref().unwrap().finish()?;self.engine_eof=true;return Ok(());},
            Ok(count)=>count,Err(error) if matches!(error.kind(),io::ErrorKind::WouldBlock|io::ErrorKind::Interrupted)=>return Ok(()),
            Err(error)=>return Err(error.to_string())};
        let mut frames=Vec::new();
        self.engine_decoder.as_mut().unwrap().feed(&buffer[..count],|frame|{frames.push(frame);Ok(())})?;
        for frame in frames{self.engine_frame(frame)?;}Ok(())
    }
    fn observe_exit(&mut self)->Result<(),String>{
        let Some(engine)=self.engine.as_mut()else{return Ok(())};
        // Adopted worker descendants must leave their groups while the engine is still active.
        // Its own Child remains the sole owner of the excluded engine's wait status.
        process::reap_adopted(engine.identity.pid);
        let Some(exit)=engine.poll_exit()?else{
            if !self.engine_ready && engine.started.elapsed()>self.engine_startup_timeout{return Err("native engine startup timed out".into());}
            return Ok(());
        };
        if self.engine_shutdown_requested {
            if !exit.success(){return Err("native engine failed during terminal shutdown".into());}
            if !self.engine_eof{return Ok(());}
            self.engine_decoder.as_ref().ok_or("missing retired engine decoder")?.finish()?;
            if !self.engine_output.is_empty(){return Err("native engine exited before shutdown delivery".into());}
            if !engine.group_is_gone() || !process::owned_children().is_empty(){return Ok(());}
            self.engine=None;self.engine_decoder=None;self.engine_ready=false;
            return Ok(());
        }
        let expected=self.preparing.as_ref().is_some_and(|preparing|preparing.committed)&&self.checkpoint.as_ref().is_some_and(|checkpoint|checkpoint.committed);
        if !expected || !exit.success(){return Err("native engine exited without a committed clean hibernation".into());}
        if !self.engine_eof{return Ok(());}
        self.engine_decoder.as_ref().ok_or("missing retired engine decoder")?.finish()?;
        if !self.preparing.as_ref().is_some_and(|preparing|preparing.commit_delivered&&preparing.commit_acknowledged)
            || !self.engine_output.is_empty(){
            return Err("native engine exited before commit delivery and acknowledgement".into());
        }
        if !engine.group_is_gone() || !process::owned_children().is_empty(){
            if self.preparing.as_ref().is_some_and(|preparing|preparing.started.elapsed()>Duration::from_secs(30)){
                return Err("engine exited without draining its owned process cohort".into());
            }
            return Ok(());
        }
        let preparing=self.preparing.take().unwrap();
        let metadata:Value=serde_json::from_slice(self.checkpoint.as_ref().unwrap().metadata.bytes()).map_err(|e|e.to_string())?;
        let mut receipt=json!({"epoch":engine.epoch,"engine":engine.identity,"quiesceId":preparing.id,"exitedAtMs":process::now_ms()});
        if let Some(drain)=metadata["payload"].get("drain"){receipt["drain"]=drain.clone();}
        self.last_hibernate=Some(receipt);
        let wake=self.fronts.values().any(|front|!front.held.is_empty())
            || !self.watcher.table.is_clean() || !self.pending_watch_events.is_empty();
        self.engine=None;self.engine_decoder=None;self.engine_ready=false;self.engine_eof=false;
        self.engine_output=OutputQueue::new(self.budget.clone());self.phase=Phase::Sleeping;
        if wake&&!self.stopping{self.wake()?;}Ok(())
    }
    fn accept_diagnostics(&mut self)->Result<(),String>{
        for _ in 0..16{
            let (socket,_)=match self.diagnostics.accept(){Ok(value)=>value,Err(error) if error.kind()==io::ErrorKind::WouldBlock=>break,Err(error)=>return Err(error.to_string())};
            if self.diagnostic_clients.len()>=32 || unix::verify_peer(&socket,unsafe{libc::geteuid()}).is_err(){continue;}
            socket.set_nonblocking(true).map_err(|e|e.to_string())?;self.next_connection+=1;
            self.diagnostic_clients.insert(self.next_connection,Diagnostic{socket,decoder:LineDecoder::new(protocol::ATTACH_MAX,self.budget.clone()),
                output:OutputQueue::new(self.budget.clone()),replied:false,accepted_at:Instant::now(),_overhead:self.budget.reserve(1024)?});
        }Ok(())
    }
    fn read_diagnostic(&mut self,key:u64)->Result<(),String>{
        let mut bytes=[0u8;16*1024];
        let client=self.diagnostic_clients.get_mut(&key).ok_or("missing diagnostic client")?;
        if client.replied{return Err("diagnostic request already completed".into());}
        let count=match client.socket.read(&mut bytes){Ok(0)=>return Err("diagnostic client closed".into()),Ok(count)=>count,
            Err(error) if matches!(error.kind(),io::ErrorKind::WouldBlock|io::ErrorKind::Interrupted)=>return Ok(()),Err(error)=>return Err(error.to_string())};
        let mut request=None;
        client.decoder.feed(&bytes[..count],|frame|{if request.is_some(){return Err("multiple diagnostic requests".into());}request=Some(frame);Ok(())})?;
        let Some(request)=request else{return Ok(())};
        if client.decoder.partial_bytes()!=0{return Err("trailing diagnostic input".into());}
        let value:Value=serde_json::from_slice(request.bytes()).map_err(|e|e.to_string())?;
        if value["protocolVersion"]!=crate::protocol_version() || value["runtimeIdentityHash"]!=self.config.runtime.hash
            || !value["challengeNonce"].as_str().is_some_and(|nonce|protocol::is_hex(nonce,48)){return Err("diagnostic identity mismatch".into());}
        let accepted=match value["command"].as_str(){
            Some("status")=>true,
            Some("request-park")=>if self.phase==Phase::Sleeping{true}else{self.park("request")?},
            Some("shutdown")=>{self.stop()?;true},
            _=>return Err("unknown native diagnostic command".into())
        };
        let mut response=json!({"protocolVersion":crate::protocol_version(),"runtimeIdentityHash":self.config.runtime.hash,
            "challengeNonce":value["challengeNonce"],"accepted":accepted,"status":self.status()});
        if !accepted{response["reason"]=json!("runtime is not quiescent");}
        let frame=json_frame(&response,protocol::METADATA_MAX,&self.budget)?;
        let client=self.diagnostic_clients.get_mut(&key).ok_or("diagnostic client disappeared")?;
        client.replied=true;client.output.push(vec![frame],None)?;Ok(())
    }
    // A /tmp cleanup can unlink a live broker's sockets. Its record still says it is live,
    // so no client would start a replacement; the broker has to put them back itself.
    fn restore_sockets(&mut self)->Result<(),String>{
        let front=self.config.paths.socket_path.clone();
        let staged=format!("{front}~");
        for (path,device,inode,is_front) in [(front.clone(),"socketDevice","socketInode",true),
            (format!("{front}.control"),"diagnosticSocketDevice","diagnosticSocketInode",false)] {
            if !matches!(fs::symlink_metadata(&path),Err(error) if error.kind()==io::ErrorKind::NotFound){continue;}
            runtime::owned_directory(&self.config.paths.socket_directory)?;
            let _=fs::remove_file(&staged);
            let (listener,_)=bind_socket(&staged)?;
            let stat=fs::symlink_metadata(&staged).map_err(|e|e.to_string())?;
            self.record[device]=json!(stat.dev());self.record[inode]=json!(stat.ino());
            // Publish the new inode before the name appears, so a client never sees a
            // socket that the record does not describe.
            self._lifecycle.metadata=runtime::write_owned_json(&self.config.paths.metadata_path,&self.record)?;
            fs::rename(&staged,&path).map_err(|e|e.to_string())?;
            let owned=OwnedPath::capture(Path::new(&path)).map_err(|e|e.to_string())?;
            if is_front{self.listener=listener;self._lifecycle.socket=owned;}
            else{self.diagnostics=listener;self._lifecycle.diagnostic=owned;}
        }
        Ok(())
    }
    fn run_loop(&mut self)->Result<(),String>{
        loop{
            if process::stop_requested(){self.stop()?;}
            if let Some(checkpoint)=self.checkpoint.as_mut(){if checkpoint.committed&&process::now_ms()>=checkpoint.custody_until_ms{checkpoint.body=None;}}
            self.observe_exit()?;
            if !self.stopping&&Instant::now()>=self.next_socket_check{
                self.next_socket_check=Instant::now()+Duration::from_secs(1);
                // Fails while the directory is absent; a connecting client recreates it.
                let _=self.restore_sockets();
            }
            let empty=self.fronts.is_empty()&&self.engine.is_none()&&self.diagnostic_clients.is_empty();
            if empty&&(self.stopping||self.last_activity.elapsed()>=Duration::from_millis(self.config.idle_ms)){return Ok(());}
            if self.stop_started.is_some_and(|started|started.elapsed()>Duration::from_secs(30)){return Err("native shutdown could not drain its owners".into());}
            if self.preparing.as_ref().is_some_and(|preparing|preparing.started.elapsed()>Duration::from_secs(30)){
                if self.preparing.as_ref().unwrap().committed{return Err("committed engine did not exit cleanly".into());}
                self.abort_preparation("preparation deadline")?;
            }
            if self.engine_ready && self.preparing.is_none(){
                if self.stopping {
                    // Source parity gates reusable checkpoint custody. Terminal shutdown drains
                    // existing engine owners and discards unpublished observations with the broker.
                    if !self.engine_shutdown_requested {
                        self.send("engine.shutdown",json!({}),None)?;
                        self.engine_shutdown_requested=true;
                    }
                }else if Instant::now()>=self.next_park_attempt
                    && self.last_activity.elapsed()>=Duration::from_millis(self.config.idle_ms){
                    self.park("idle")?;
                }
            }
            self.flush_held()?;
            let front_keys:Vec<_>=self.fronts.keys().copied().collect();
            let diagnostic_keys:Vec<_>=self.diagnostic_clients.keys().copied().collect();
            let engine_fd=self.engine.as_ref().map_or(-1,|engine|engine.socket.as_raw_fd());
            let mut fds=vec![pollfd(self.listener.as_raw_fd(),if self.stopping{0}else{libc::POLLIN}),
                pollfd(self.diagnostics.as_raw_fd(),libc::POLLIN),pollfd(self.watcher.fd(),libc::POLLIN),
                pollfd(engine_fd,if self.engine_eof{0}else{libc::POLLIN}|if self.engine_output.is_empty(){0}else{libc::POLLOUT})];
            for key in &front_keys{let front=&self.fronts[key];fds.push(pollfd(front.socket.as_raw_fd(),if front.closing{0}else{libc::POLLIN}|if front.output.is_empty(){0}else{libc::POLLOUT}));}
            for key in &diagnostic_keys{let client=&self.diagnostic_clients[key];fds.push(pollfd(client.socket.as_raw_fd(),if client.replied{0}else{libc::POLLIN}|if client.output.is_empty(){0}else{libc::POLLOUT}));}
            poll(&mut fds,100)?;
            if fds[0].revents&libc::POLLIN!=0{self.accept_fronts()?;}
            if fds[1].revents&libc::POLLIN!=0{self.accept_diagnostics()?;}
            if fds[2].revents&libc::POLLIN!=0{let(events,_)=self.watcher.drain()?;self.watch_events(events)?;}
            if self.engine.is_some()&&fds[3].revents&(libc::POLLIN|libc::POLLHUP|libc::POLLERR)!=0{self.read_engine()?;}
            if self.engine.is_some()&&!self.engine_eof&&fds[3].revents&libc::POLLOUT!=0{
                let delivered=self.engine_output.flush(&mut self.engine.as_mut().unwrap().socket).map_err(|e|e.to_string())?;
                for delivery in delivered{
                    match delivery{
                        EngineDelivery::Response(id,request)=>if let Some(key)=self.front_key(&id){self.fronts.get_mut(&key).unwrap().ledger.finish_response(Direction::Engine,&request)?;},
                        EngineDelivery::Commit{quiesce_id,checkpoint_id}=>{
                            if let Some(preparing)=self.preparing.as_mut(){
                                if preparing.id==quiesce_id&&self.checkpoint.as_ref().is_some_and(|checkpoint|checkpoint.id==checkpoint_id){preparing.commit_delivered=true;}
                            }
                        }
                    }
                }
            }
            for(index,key)in front_keys.iter().enumerate(){
                if !self.fronts.contains_key(key){continue;}
                let events=fds[4+index].revents;
                if events&(libc::POLLIN|libc::POLLHUP|libc::POLLERR)!=0{
                    match self.read_front(*key){
                        Ok(())=>{},
                        Err(FrontReadError::SessionEnded)=>{self.close_front(*key,"frontend transport closed")?;continue;},
                        Err(FrontReadError::Broker(error))=>return Err(error),
                    }
                }
                if events&libc::POLLOUT!=0{
                    let result={let front=self.fronts.get_mut(key).unwrap();front.output.flush(&mut front.socket)};
                    match result{
                        Ok(delivered)=>{let front=self.fronts.get_mut(key).unwrap();for id in delivered{front.ledger.finish_response(Direction::Client,&id)?;}},
                        Err(_)=>{self.close_front(*key,"frontend output closed")?;continue;}
                    }
                }
                if self.fronts.get(key).is_some_and(|front|(front.closing&&front.output.is_empty())||(front.session_id.is_none()&&front.accepted_at.elapsed()>self.front_admission_timeout)){
                    self.close_front(*key,"frontend admission ended")?;
                }
            }
            for(index,key)in diagnostic_keys.iter().enumerate(){
                if !self.diagnostic_clients.contains_key(key){continue;}
                let events=fds[4+front_keys.len()+index].revents;
                if events&(libc::POLLIN|libc::POLLHUP|libc::POLLERR)!=0&&self.read_diagnostic(*key).is_err(){self.diagnostic_clients.remove(key);continue;}
                if events&libc::POLLOUT!=0{
                    let client=self.diagnostic_clients.get_mut(key).unwrap();
                    if client.output.flush(&mut client.socket).is_err(){self.diagnostic_clients.remove(key);continue;}
                }
                if self.diagnostic_clients.get(key).is_some_and(|client|(client.replied&&client.output.is_empty())||client.accepted_at.elapsed()>Duration::from_secs(10)){
                    self.diagnostic_clients.remove(key);
                }
            }
        }
    }
}
pub fn run(config:Bootstrap)->Result<(),String>{
    process::install_signals()?;process::become_subreaper()?;
    let Some(mut broker)=Broker::start(config)?else{return Ok(())};
    let result=broker.run_loop();
    if let Err(error)=&result{
        broker.phase=Phase::Failed;
        let message:String=error.chars().take(2048).collect();
        let _=runtime::write_owned_json(&broker.config.paths.error_path,&json!({
            "formatVersion":1,"recordedAt":process::timestamp(),"runtimeIdentityHash":broker.config.runtime.hash,
            "broker":broker.identity,"message":message
        }));
    }
    if let Some(engine)=broker.engine.as_mut(){engine.force_drain();}
    result
}
