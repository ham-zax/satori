use crate::protocol::Bootstrap;
use crate::unix::{identity_is_live, process_identity, ProcessIdentity};
use std::fs;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static STOP: AtomicBool = AtomicBool::new(false);
extern "C" fn stopping(_: libc::c_int) { STOP.store(true, Ordering::Relaxed); }
pub fn install_signals() -> Result<(), String> {
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = stopping as *const () as usize;
        libc::sigemptyset(&mut action.sa_mask);
        if libc::sigaction(libc::SIGTERM, &action, std::ptr::null_mut()) != 0
            || libc::sigaction(libc::SIGINT, &action, std::ptr::null_mut()) != 0 {
            return Err(io::Error::last_os_error().to_string());
        }
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
    Ok(())
}
pub fn stop_requested() -> bool { STOP.load(Ordering::Relaxed) }
pub fn now_ms() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }
pub fn timestamp() -> String {
    let seconds = (now_ms() / 1000) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::gmtime_r(&seconds, &mut tm); }
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec)
}
pub fn nonce() -> Result<String, String> {
    let mut bytes = [0u8; 24];
    let mut offset = 0;
    while offset < bytes.len() {
        let count = unsafe { libc::getrandom(bytes[offset..].as_mut_ptr().cast(), bytes.len() - offset, 0) };
        if count < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted { continue; }
            return Err(error.to_string());
        }
        if count == 0 { return Err("random source returned no bytes".into()); }
        offset += count as usize;
    }
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}
pub fn nonblocking(fd: libc::c_int) -> Result<(), String> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    Ok(())
}
pub fn become_subreaper() -> Result<(), String> {
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    Ok(())
}
pub struct EngineProcess {
    child: Child,
    pub identity: ProcessIdentity,
    pub epoch: u64,
    pub nonce: String,
    pub socket: UnixStream,
    pub started: Instant,
    exited: Option<ExitStatus>,
}
impl EngineProcess {
    pub fn spawn(config: &Bootstrap, epoch: u64) -> Result<Self, String> {
        let (parent, child_socket) = UnixStream::pair().map_err(|e| e.to_string())?;
        parent.set_nonblocking(true).map_err(|e| e.to_string())?;
        let parent_fd = parent.as_raw_fd();
        let child_fd = child_socket.as_raw_fd();
        let nonce = nonce()?;
        let mut command = Command::new(&config.engine.exec_path);
        command.arg(&config.engine.entry).current_dir(&config.engine.cwd)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::inherit())
            .env_remove("SATORI_NATIVE_BOOTSTRAP")
            .env_remove("SATORI_NATIVE_ENGINE_MMAP_DEFAULT")
            .env("SATORI_RUN_MODE", "native-engine")
            .env("SATORI_NATIVE_CONTROL_FD", "3")
            .env("SATORI_NATIVE_ENGINE_EPOCH", epoch.to_string())
            .env("SATORI_NATIVE_ENGINE_NONCE", &nonce)
            .env("SATORI_SHARED_RUNTIME_EXPECTED_HASH", &config.runtime.hash)
            .env("SATORI_SHARED_RUNTIME_ENTRY", &config.engine.entry);
        if let Some(bytes) = config.engine.mmap_threshold_bytes {
            command.env("MALLOC_MMAP_THRESHOLD_", bytes.to_string())
                .env("SATORI_NATIVE_ENGINE_MMAP_DEFAULT", "1");
        }
        unsafe {
            command.pre_exec(move || {
                if libc::setpgid(0, 0) != 0 { return Err(io::Error::last_os_error()); }
                if parent_fd != 3 { libc::close(parent_fd); }
                if child_fd != 3 && libc::dup2(child_fd, 3) < 0 { return Err(io::Error::last_os_error()); }
                if libc::fcntl(3, libc::F_SETFD, 0) < 0 { return Err(io::Error::last_os_error()); }
                Ok(())
            });
        }
        let mut child = command.spawn().map_err(|e| format!("cannot start native engine: {e}"))?;
        drop(child_socket);
        let identity = match process_identity(child.id()) {
            Ok(Some(identity)) => identity,
            result => { let _ = child.kill(); let _ = child.wait(); return Err(format!("cannot identify native engine: {result:?}")); }
        };
        Ok(Self { child, identity, epoch, nonce, socket: parent, started: Instant::now(), exited: None })
    }
    pub fn poll_exit(&mut self) -> Result<Option<ExitStatus>, String> {
        if self.exited.is_none() { self.exited = self.child.try_wait().map_err(|e| e.to_string())?; }
        Ok(self.exited)
    }
    pub fn group_is_gone(&self) -> bool {
        unsafe { libc::kill(-(self.identity.pid as i32), 0) != 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) }
    }
    pub fn terminate(&mut self) {
        if identity_is_live(&self.identity).unwrap_or(false) || !self.group_is_gone() {
            unsafe { libc::kill(-(self.identity.pid as i32), libc::SIGTERM); }
        }
    }
    pub fn force_drain(&mut self) {
        self.terminate();
        let deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < deadline {
            let _ = self.poll_exit();
            reap_adopted(self.identity.pid);
            if self.exited.is_some() && self.group_is_gone() && owned_children().is_empty() { return; }
            std::thread::sleep(Duration::from_millis(10));
        }
        if !self.group_is_gone() { unsafe { libc::kill(-(self.identity.pid as i32), libc::SIGKILL); } }
        for child in owned_children() { unsafe { libc::kill(child as i32, libc::SIGKILL); } }
        let _ = self.child.wait();
        for _ in 0..100 {
            reap_adopted(self.identity.pid);
            let children = owned_children();
            if children.is_empty() { break; }
            for child in children { unsafe { libc::kill(child as i32, libc::SIGKILL); } }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}
impl Drop for EngineProcess {
    fn drop(&mut self) {
        if self.exited.is_none() || !self.group_is_gone() || !owned_children().is_empty() { self.force_drain(); }
    }
}
pub fn owned_children() -> Vec<u32> {
    fs::read_to_string(format!("/proc/self/task/{}/children", std::process::id()))
        .unwrap_or_default().split_whitespace().filter_map(|pid| pid.parse().ok()).collect()
}
pub fn reap_adopted(excluded: u32) {
    for child in owned_children().into_iter().filter(|pid| *pid != excluded) {
        let mut status = 0;
        unsafe { libc::waitpid(child as i32, &mut status, libc::WNOHANG); }
    }
}
