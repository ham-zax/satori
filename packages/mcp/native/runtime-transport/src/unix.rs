use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessIdentity {
    pub pid: u32,
    pub boot_id: String,
    pub process_start_time: String,
}

pub fn process_identity(pid: u32) -> io::Result<Option<ProcessIdentity>> {
    let stat = match fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(value) => value,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let close = stat.rfind(')').ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid process stat"))?;
    let fields: Vec<_> = stat[close + 1..].split_whitespace().collect();
    if fields.len() < 20 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "short process stat"));
    }
    if fields[0] == "Z" { return Ok(None); }
    Ok(Some(ProcessIdentity {
        pid,
        boot_id: fs::read_to_string("/proc/sys/kernel/random/boot_id")?.trim().into(),
        process_start_time: fields[19].into(),
    }))
}

pub fn identity_is_live(expected: &ProcessIdentity) -> io::Result<bool> {
    Ok(process_identity(expected.pid)?.as_ref() == Some(expected))
}

#[derive(Debug, Eq, PartialEq)]
pub struct PeerCredentials {
    pub pid: u32,
    pub uid: u32,
    pub gid: u32,
}

pub fn verify_peer(stream: &UnixStream, expected_uid: u32) -> io::Result<PeerCredentials> {
    let mut credentials: libc::ucred = unsafe { std::mem::zeroed() };
    let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let result = unsafe {
        libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED,
            (&mut credentials as *mut libc::ucred).cast(), &mut length)
    };
    if result != 0 { return Err(io::Error::last_os_error()); }
    if length as usize != std::mem::size_of::<libc::ucred>() || credentials.pid <= 0
        || credentials.uid != expected_uid {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Unix peer identity mismatch"));
    }
    Ok(PeerCredentials { pid: credentials.pid as u32, uid: credentials.uid, gid: credentials.gid })
}

pub struct ElectionLock {
    _file: File,
}

impl ElectionLock {
    pub fn acquire(path: &Path) -> io::Result<Option<Self>> {
        let file = OpenOptions::new().read(true).write(true).create(true).mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC).open(path)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o077 != 0 || metadata.nlink() != 1 {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "election lock is not an owner-only regular file"));
        }
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::EWOULDBLOCK) { return Ok(None); }
            return Err(error);
        }
        let current = fs::symlink_metadata(path)?;
        if current.dev() != metadata.dev() || current.ino() != metadata.ino() || current.uid() != metadata.uid() {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "election lock path changed"));
        }
        Ok(Some(Self { _file: file }))
    }
}

pub struct OwnedPath {
    path: PathBuf,
    device: u64,
    inode: u64,
    uid: u32,
}

impl OwnedPath {
    pub fn capture(path: &Path) -> io::Result<Self> {
        let metadata = fs::symlink_metadata(path)?;
        Ok(Self { path: path.into(), device: metadata.dev(), inode: metadata.ino(), uid: metadata.uid() })
    }

    pub fn remove_if_same(&self) -> io::Result<bool> {
        let current = match fs::symlink_metadata(&self.path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error),
        };
        if current.dev() != self.device || current.ino() != self.inode || current.uid() != self.uid {
            return Ok(false);
        }
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);
    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("satori-native-unix-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    #[test]
    fn actual_unix_peer_identity_is_verified() {
        let (left, _right) = UnixStream::pair().unwrap();
        let peer = verify_peer(&left, unsafe { libc::geteuid() }).unwrap();
        assert_eq!(peer.pid, std::process::id());
        assert_eq!(peer.uid, unsafe { libc::geteuid() });
    }

    #[test]
    fn actual_peer_pid_is_the_connecting_process_not_the_verifier() {
        use std::os::unix::net::UnixListener;
        use std::process::{Child, Command};
        struct OwnedChild(Child);
        impl Drop for OwnedChild {
            fn drop(&mut self) { let _ = self.0.kill(); let _ = self.0.wait(); }
        }
        let temp = Temp::new();
        let path = temp.0.join("peer.sock");
        let listener = UnixListener::bind(&path).unwrap();
        listener.set_nonblocking(true).unwrap();
        let child = OwnedChild(Command::new("node").args([
            "-e", "const net=require('node:net'); const s=net.connect(process.argv[1]); s.on('error',()=>process.exit(1));",
            path.to_str().unwrap(),
        ]).spawn().unwrap());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock && std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(5)),
                Err(error) => panic!("peer fixture did not connect: {error}"),
            }
        };
        let peer = verify_peer(&stream, unsafe { libc::geteuid() }).unwrap();
        assert_eq!(peer.pid, child.0.id());
        assert_ne!(peer.pid, std::process::id());
    }

    #[test]
    fn wrong_uid_is_rejected_even_on_an_owner_only_socket() {
        let (left, _right) = UnixStream::pair().unwrap();
        assert!(verify_peer(&left, unsafe { libc::geteuid() }.wrapping_add(1)).is_err());
    }

    #[test]
    fn only_one_broker_can_hold_the_same_election_lock() {
        let temp = Temp::new();
        let path = temp.0.join("election");
        let first = ElectionLock::acquire(&path).unwrap().unwrap();
        assert!(ElectionLock::acquire(&path).unwrap().is_none());
        drop(first);
        assert!(ElectionLock::acquire(&path).unwrap().is_some());
    }

    #[test]
    fn election_refuses_symlinks_and_does_not_create_their_target() {
        let temp = Temp::new();
        let target = temp.0.join("target");
        let lock = temp.0.join("election");
        symlink(&target, &lock).unwrap();
        assert!(ElectionLock::acquire(&lock).is_err());
        assert!(!target.exists());
    }

    #[test]
    fn election_refuses_group_or_world_accessible_existing_file() {
        let temp = Temp::new();
        let lock = temp.0.join("election");
        fs::write(&lock, "").unwrap();
        fs::set_permissions(&lock, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(ElectionLock::acquire(&lock).is_err());
    }

    #[test]
    fn cleanup_does_not_unlink_a_replacement_owner_inode() {
        let temp = Temp::new();
        let file = temp.0.join("metadata");
        fs::write(&file, "first").unwrap();
        let owned = OwnedPath::capture(&file).unwrap();
        fs::rename(&file, temp.0.join("previous")).unwrap();
        fs::write(&file, "replacement").unwrap();
        assert!(!owned.remove_if_same().unwrap());
        assert_eq!(fs::read_to_string(&file).unwrap(), "replacement");
    }

    #[test]
    fn cleanup_removes_only_the_recorded_inode_once() {
        let temp = Temp::new();
        let file = temp.0.join("metadata");
        fs::write(&file, "owned").unwrap();
        let owned = OwnedPath::capture(&file).unwrap();
        assert!(owned.remove_if_same().unwrap());
        assert!(!owned.remove_if_same().unwrap());
    }

    #[test]
    fn process_identity_requires_the_exact_boot_and_start_time() {
        let identity = process_identity(std::process::id()).unwrap().unwrap();
        assert!(identity_is_live(&identity).unwrap());
        let mut stale = identity.clone();
        stale.process_start_time = "0".into();
        assert!(!identity_is_live(&stale).unwrap());
        stale = identity;
        stale.boot_id = "different-boot".into();
        assert!(!identity_is_live(&stale).unwrap());
    }
}
