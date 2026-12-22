use crate::protocol::{absolute, MAX_SAFE_INTEGER, WATCH_PAYLOAD_MAX};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::CString;
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::path::{Component, Path};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchRoot {
    pub root_id: String,
    pub canonical_root: String,
    pub directories: Vec<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WatchState {
    pub root_id: String,
    pub generation: u64,
    pub dirty_epoch: u64,
    pub acknowledged_epoch: u64,
    pub coverage_lost: bool,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchEvent {
    #[serde(flatten)]
    pub state: WatchState,
    pub reason: String,
    pub relative_path: Option<String>,
    pub kind: String,
}
#[derive(Clone, Debug)]
pub struct WatchError {
    pub code: &'static str,
    pub message: String,
}
impl WatchError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
    pub fn from_io(prefix: &str, error: &io::Error) -> Self {
        let code = match error.raw_os_error() {
            Some(libc::ENOSPC) => "ENOSPC",
            Some(libc::EACCES) | Some(libc::EPERM) => "EACCES",
            Some(libc::ENOENT) => "ENOENT",
            Some(libc::ENOTDIR) => "ENOTDIR",
            Some(libc::EMFILE) => "EMFILE",
            Some(libc::ENFILE) => "ENFILE",
            _ => "EWATCH_INSTALL",
        };
        Self::new(code, format!("{prefix}: {error}"))
    }
}
struct RootState { observed: WatchState, replacement_required: bool }
#[derive(Default)]
pub struct WatchTable { roots: BTreeMap<String, RootState>, counter: u64 }
impl WatchTable {
    fn next(&mut self) -> Result<u64, String> {
        if self.counter >= MAX_SAFE_INTEGER { return Err("native watch epoch exhausted".into()); }
        self.counter += 1; Ok(self.counter)
    }
    pub fn states(&self) -> Vec<WatchState> { self.roots.values().map(|root| root.observed.clone()).collect() }
    pub fn is_clean(&self) -> bool {
        self.roots.values().all(|root| !root.observed.coverage_lost && root.observed.dirty_epoch == root.observed.acknowledged_epoch)
    }
    pub fn replace(&mut self, roots: &[WatchRoot]) -> Result<(), String> {
        let generation = self.next()?;
        let mut next = BTreeMap::new();
        for root in roots {
            let dirty_epoch = self.next()?;
            let acknowledged_epoch = self.roots.get(&root.root_id).map_or(0, |previous| previous.observed.acknowledged_epoch);
            next.insert(root.root_id.clone(), RootState {
                observed: WatchState { root_id: root.root_id.clone(), generation, dirty_epoch, acknowledged_epoch, coverage_lost: true },
                replacement_required: false,
            });
        }
        self.roots = next; Ok(())
    }
    pub fn upsert(&mut self, root: &WatchRoot) -> Result<WatchState, String> {
        let generation = self.next()?;
        let dirty_epoch = self.next()?;
        let acknowledged_epoch = self.roots.get(&root.root_id).map_or(0, |previous| previous.observed.acknowledged_epoch);
        let observed = WatchState {
            root_id: root.root_id.clone(),
            generation,
            dirty_epoch,
            acknowledged_epoch,
            coverage_lost: true,
        };
        self.roots.insert(root.root_id.clone(), RootState { observed: observed.clone(), replacement_required: false });
        Ok(observed)
    }
    pub fn remove(&mut self, root_id: &str) -> bool {
        self.roots.remove(root_id).is_some()
    }
    pub fn lose_root(&mut self, root_id: &str, reason: &str) -> Result<Option<WatchEvent>, String> {
        self.event(root_id, None, "unknown", reason, true)
    }
    pub fn event(&mut self, root_id: &str, relative_path: Option<String>, kind: &str, reason: &str, loss: bool) -> Result<Option<WatchEvent>, String> {
        if !self.roots.contains_key(root_id) { return Ok(None); }
        let epoch = self.next()?;
        let root = self.roots.get_mut(root_id).unwrap();
        root.observed.dirty_epoch = epoch;
        if loss { root.observed.coverage_lost = true; root.replacement_required = true; }
        Ok(Some(WatchEvent { state: root.observed.clone(), relative_path, kind: kind.into(), reason: reason.into() }))
    }
    pub fn lose_all(&mut self, reason: &str) -> Result<Vec<WatchEvent>, String> {
        let ids: Vec<_> = self.roots.keys().cloned().collect();
        ids.iter().map(|id| self.event(id, None, "unknown", reason, true).map(Option::unwrap)).collect()
    }
    pub fn acknowledge(&mut self, observations: &[WatchState]) -> bool {
        let mut seen = HashSet::new();
        let matched = observations.iter().all(|observed| {
            seen.insert(&observed.root_id) && self.roots.get(&observed.root_id).is_some_and(|root| {
                root.observed.generation == observed.generation && root.observed.dirty_epoch == observed.dirty_epoch
                    && !root.replacement_required
            })
        });
        if !matched { return false; }
        for observed in observations {
            let root = self.roots.get_mut(&observed.root_id).unwrap();
            root.observed.acknowledged_epoch = root.observed.dirty_epoch;
            root.observed.coverage_lost = false;
        }
        true
    }
}
#[derive(Clone)]
struct Binding { root_id: String, relative: String }
pub struct Watcher {
    fd: OwnedFd,
    bindings: HashMap<i32, Vec<Binding>>,
    root_wds: HashMap<String, Vec<i32>>,
    pub table: WatchTable,
}
fn inotify() -> Result<OwnedFd, String> {
    let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
    if fd < 0 { return Err(io::Error::last_os_error().to_string()); }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}
fn open_child_io(parent: RawFd, name: &str) -> Result<OwnedFd, WatchError> {
    let name = CString::new(name).map_err(|_| WatchError::new("EWATCH_INVALID_PATH", "NUL in watch directory"))?;
    let fd = unsafe { libc::openat(parent, name.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    if fd < 0 { return Err(WatchError::from_io("cannot open watch directory", &io::Error::last_os_error())); }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}
fn root_directory_io(path: &str) -> Result<OwnedFd, WatchError> {
    if !absolute(path) { return Err(WatchError::new("EWATCH_INVALID_PATH", "watch root is not absolute")); }
    let mut current: OwnedFd = File::open("/").map_err(|e| WatchError::from_io("cannot open root", &e))?.into();
    for component in Path::new(path).components() {
        match component {
            Component::RootDir => {},
            Component::Normal(name) => {
                let name = name.to_str().ok_or_else(|| WatchError::new("EWATCH_INVALID_PATH", "watch root is not UTF-8"))?;
                current = open_child_io(current.as_raw_fd(), name)?;
            },
            _ => return Err(WatchError::new("EWATCH_INVALID_PATH", "watch root contains traversal")),
        }
    }
    Ok(current)
}
fn relative_directory_io(root: RawFd, path: &str) -> Result<OwnedFd, WatchError> {
    if path == "." { return open_child_io(root, "."); }
    if path.is_empty() || path.starts_with('/') || path.contains('\0') {
        return Err(WatchError::new("EWATCH_INVALID_PATH", "invalid relative watch path"));
    }
    let mut current = open_child_io(root, ".")?;
    for component in Path::new(path).components() {
        match component {
            Component::Normal(name) => {
                let name = name.to_str().ok_or_else(|| WatchError::new("EWATCH_INVALID_PATH", "watch path is not UTF-8"))?;
                current = open_child_io(current.as_raw_fd(), name)?;
            },
            _ => return Err(WatchError::new("EWATCH_INVALID_PATH", "watch path contains traversal")),
        }
    }
    Ok(current)
}
#[cfg(test)]
fn root_directory(path: &str) -> Result<OwnedFd, String> {
    root_directory_io(path).map_err(|e| e.message)
}
#[cfg(test)]
fn relative_directory(root: RawFd, path: &str) -> Result<OwnedFd, String> {
    relative_directory_io(root, path).map_err(|e| e.message)
}
const WATCH_MASK: u32 = libc::IN_MODIFY | libc::IN_CLOSE_WRITE | libc::IN_ATTRIB | libc::IN_CREATE
    | libc::IN_DELETE | libc::IN_MOVED_FROM | libc::IN_MOVED_TO | libc::IN_DELETE_SELF
    | libc::IN_MOVE_SELF | libc::IN_ONLYDIR;

impl Watcher {
    pub fn new() -> Result<Self, String> {
        Ok(Self { fd: inotify()?, bindings: HashMap::new(), root_wds: HashMap::new(), table: WatchTable::default() })
    }
    pub fn fd(&self) -> RawFd { self.fd.as_raw_fd() }
    /** Install completely in a new inotify instance; a failed manifest cannot replace clean coverage. */
    pub fn replace(&mut self, roots: &[WatchRoot]) -> Result<(), String> {
        let result = self.install(roots);
        if result.is_err() { self.table.lose_all("manifest_install_failed")?; }
        result
    }
    fn install(&mut self, roots: &[WatchRoot]) -> Result<(), String> {
        if serde_json::to_vec(roots).map_err(|e| e.to_string())?.len() > WATCH_PAYLOAD_MAX - 1024 {
            return Err("native watch manifest exceeds metadata capacity".into());
        }
        let fd = inotify()?;
        let mut bindings: HashMap<i32, Vec<Binding>> = HashMap::new();
        let mut root_wds: HashMap<String, Vec<i32>> = HashMap::new();
        let mut root_ids = HashSet::new();
        for root in roots {
            if root.root_id.is_empty() || root.root_id.len() > 256 || !root_ids.insert(&root.root_id) {
                return Err("invalid or duplicate native watch root ID".into());
            }
            let directory = root_directory_io(&root.canonical_root).map_err(|e| e.message)?;
            let mut paths = HashSet::new();
            let mut wds = Vec::new();
            for relative in &root.directories {
                if !paths.insert(relative) { return Err("duplicate native watch directory".into()); }
                let child = relative_directory_io(directory.as_raw_fd(), relative).map_err(|e| e.message)?;
                let path = CString::new(format!("/proc/self/fd/{}", child.as_raw_fd())).unwrap();
                let wd = unsafe { libc::inotify_add_watch(fd.as_raw_fd(), path.as_ptr(), WATCH_MASK) };
                if wd < 0 { return Err(format!("cannot install native watch: {}", io::Error::last_os_error())); }
                bindings.entry(wd).or_default().push(Binding { root_id: root.root_id.clone(), relative: relative.clone() });
                wds.push(wd);
            }
            if !paths.contains(&".".to_owned()) { return Err("watch manifest must include its root directory".into()); }
            root_wds.insert(root.root_id.clone(), wds);
        }
        self.table.replace(roots)?;
        self.fd = fd; self.bindings = bindings; self.root_wds = root_wds; Ok(())
    }
    /** Install or update one root without disturbing unrelated roots' watches or parity. */
    pub fn upsert(&mut self, root: &WatchRoot) -> Result<WatchState, WatchError> {
        if root.root_id.is_empty() || root.root_id.len() > 256 {
            return Err(WatchError::new("EWATCH_INVALID_ROOT", "invalid native watch root ID"));
        }
        let encoded_len = serde_json::to_vec(root).map_err(|e| WatchError::new("EWATCH_INSTALL", e.to_string()))?.len();
        if encoded_len > WATCH_PAYLOAD_MAX - 1024 {
            return Err(WatchError::new("EWATCH_MANIFEST_CAPACITY", "native watch manifest exceeds per-root byte capacity"));
        }
        let mut paths = HashSet::with_capacity(root.directories.len());
        for relative in &root.directories {
            if !paths.insert(relative) {
                return Err(WatchError::new("EWATCH_INVALID_PATH", "duplicate native watch directory"));
            }
        }
        if !paths.contains(&".".to_owned()) {
            return Err(WatchError::new("EWATCH_INVALID_PATH", "watch manifest must include its root directory"));
        }
        let directory = root_directory_io(&root.canonical_root)?;
        // Open all directory descriptors up front before mutating any kernel watch state.
        let mut opened: Vec<(String, OwnedFd)> = Vec::with_capacity(root.directories.len());
        for relative in &root.directories {
            let child = relative_directory_io(directory.as_raw_fd(), relative)?;
            opened.push((relative.clone(), child));
        }
        let mut new_entries: Vec<(i32, String)> = Vec::with_capacity(opened.len());
        let mut newly_added_wds: Vec<i32> = Vec::new();
        let mut newly_added_set: HashSet<i32> = HashSet::new();
        for (relative, child) in opened {
            let path = CString::new(format!("/proc/self/fd/{}", child.as_raw_fd())).unwrap();
            let wd = unsafe { libc::inotify_add_watch(self.fd.as_raw_fd(), path.as_ptr(), WATCH_MASK) };
            if wd < 0 {
                let err = WatchError::from_io("cannot install native watch", &io::Error::last_os_error());
                for rollback_wd in newly_added_wds {
                    unsafe { libc::inotify_rm_watch(self.fd.as_raw_fd(), rollback_wd); }
                }
                return Err(err);
            }
            if !self.bindings.contains_key(&wd) && newly_added_set.insert(wd) {
                newly_added_wds.push(wd);
            }
            new_entries.push((wd, relative));
        }
        let new_wd_set: HashSet<i32> = new_entries.iter().map(|(wd, _)| *wd).collect();
        if let Some(previous_wds) = self.root_wds.remove(&root.root_id) {
            let mut visited_old: HashSet<i32> = HashSet::new();
            for wd in previous_wds {
                if !visited_old.insert(wd) { continue; }
                let mut remove_wd = false;
                if let Some(list) = self.bindings.get_mut(&wd) {
                    list.retain(|binding| binding.root_id != root.root_id);
                    if list.is_empty() && !new_wd_set.contains(&wd) {
                        remove_wd = true;
                    }
                }
                if remove_wd {
                    self.bindings.remove(&wd);
                    unsafe { libc::inotify_rm_watch(self.fd.as_raw_fd(), wd); }
                }
            }
        }
        let mut committed_wds = Vec::with_capacity(new_entries.len());
        for (wd, relative) in new_entries {
            self.bindings.entry(wd).or_default().push(Binding { root_id: root.root_id.clone(), relative });
            committed_wds.push(wd);
        }
        self.root_wds.insert(root.root_id.clone(), committed_wds);
        self.table.upsert(root).map_err(|e| WatchError::new("EWATCH_INSTALL", e))
    }
    /** Remove one root's watches without disturbing any other watched root. */
    pub fn remove(&mut self, root_id: &str) -> bool {
        if let Some(previous_wds) = self.root_wds.remove(root_id) {
            let mut visited: HashSet<i32> = HashSet::new();
            for wd in previous_wds {
                if !visited.insert(wd) { continue; }
                let mut remove_wd = false;
                if let Some(list) = self.bindings.get_mut(&wd) {
                    list.retain(|binding| binding.root_id != root_id);
                    if list.is_empty() {
                        remove_wd = true;
                    }
                }
                if remove_wd {
                    self.bindings.remove(&wd);
                    unsafe { libc::inotify_rm_watch(self.fd.as_raw_fd(), wd); }
                }
            }
        }
        self.table.remove(root_id)
    }
    /** A bounded drain reports false if another poll turn is required before any parity ACK. */
    pub fn drain(&mut self) -> Result<(Vec<WatchEvent>, bool), String> {
        let mut events = Vec::new();
        let mut buffer = [0u8; 64 * 1024];
        let mut total = 0usize;
        loop {
            let count = unsafe { libc::read(self.fd(), buffer.as_mut_ptr().cast(), buffer.len()) };
            if count < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::WouldBlock { return Ok((events, true)); }
                if error.kind() == io::ErrorKind::Interrupted { continue; }
                return Err(error.to_string());
            }
            if count == 0 { return Err("native inotify unexpectedly closed".into()); }
            total += count as usize;
            let mut offset = 0;
            while offset < count as usize {
                if count as usize - offset < std::mem::size_of::<libc::inotify_event>() { return Err("truncated native watch event".into()); }
                let event = unsafe { std::ptr::read_unaligned(buffer[offset..].as_ptr().cast::<libc::inotify_event>()) };
                let start = offset + std::mem::size_of::<libc::inotify_event>();
                let end = start.checked_add(event.len as usize).filter(|end| *end <= count as usize).ok_or("invalid native watch name length")?;
                offset = end;
                if event.mask & libc::IN_Q_OVERFLOW != 0 { events.extend(self.table.lose_all("inotify_overflow")?); continue; }
                let raw_name = &buffer[start..end];
                let raw_name = &raw_name[..raw_name.iter().position(|byte| *byte == 0).unwrap_or(raw_name.len())];
                let name = std::str::from_utf8(raw_name).ok().filter(|name| !name.contains('/') && *name != "..");
                let directory = event.mask & libc::IN_ISDIR != 0;
                let loss = directory || name.is_none() || event.mask & (libc::IN_IGNORED | libc::IN_DELETE_SELF | libc::IN_MOVE_SELF | libc::IN_UNMOUNT) != 0;
                let kind = if directory { "directory" } else if event.mask & (libc::IN_DELETE | libc::IN_MOVED_FROM) != 0 { "remove" }
                    else if event.mask & (libc::IN_CREATE | libc::IN_MOVED_TO) != 0 { "add" }
                    else if event.mask & (libc::IN_MODIFY | libc::IN_CLOSE_WRITE | libc::IN_ATTRIB) != 0 { "change" } else { "unknown" };
                if let Some(bindings) = self.bindings.get(&event.wd) {
                    for binding in bindings {
                        let relative = name.map(|name| {
                            if name.is_empty() { binding.relative.clone() }
                            else if binding.relative == "." { name.into() } else { format!("{}/{}", binding.relative, name) }
                        }).filter(|path| path.len() <= 4096);
                        if let Some(event) = self.table.event(&binding.root_id, relative.clone(), kind, "inotify", loss || relative.is_none())? { events.push(event); }
                    }
                }
                if events.len() > 256 { events = self.table.lose_all("native_event_batch_capacity")?; }
            }
            if total >= 256 * 1024 { return Ok((events, false)); }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn root() -> WatchRoot { WatchRoot { root_id: "root".into(), canonical_root: "/unused".into(), directories: vec![".".into()] } }
    #[test]
    fn dirty_events_block_park_even_without_a_coverage_gap() {
        let mut table = WatchTable::default(); table.replace(&[root()]).unwrap();
        assert!(!table.is_clean()); assert!(table.acknowledge(&table.states())); assert!(table.is_clean());
        table.event("root", Some("file.ts".into()), "change", "test", false).unwrap();
        assert!(!table.states()[0].coverage_lost); assert!(!table.is_clean());
        assert!(table.acknowledge(&table.states())); assert!(table.is_clean());
    }
    #[test]
    fn old_epoch_and_old_generation_cannot_clear_new_work() {
        let mut table = WatchTable::default(); table.replace(&[root()]).unwrap();
        let old = table.states(); table.event("root", None, "change", "test", false).unwrap();
        assert!(!table.acknowledge(&old)); let newer = table.states();
        table.replace(&[root()]).unwrap(); assert!(!table.acknowledge(&newer));
        assert!(table.states()[0].dirty_epoch > newer[0].dirty_epoch);
    }
    #[test]
    fn coverage_loss_requires_replacement_then_a_post_install_proof() {
        let mut table = WatchTable::default(); table.replace(&[root()]).unwrap();
        assert!(table.acknowledge(&table.states()));
        table.event("root", Some("newdir".into()), "directory", "test", true).unwrap();
        assert!(!table.acknowledge(&table.states())); assert!(!table.is_clean());
        table.replace(&[root()]).unwrap(); assert!(table.acknowledge(&table.states())); assert!(table.is_clean());
    }
    #[test]
    fn remove_and_readd_never_reuses_a_captured_epoch() {
        let mut table = WatchTable::default(); table.replace(&[root()]).unwrap(); let old = table.states();
        table.replace(&[]).unwrap(); table.replace(&[root()]).unwrap();
        assert!(table.states()[0].dirty_epoch > old[0].dirty_epoch); assert!(!table.acknowledge(&old));
    }
    #[test]
    fn directory_open_never_follows_a_symlink_or_parent_traversal() {
        let root = root_directory("/tmp").unwrap();
        assert!(relative_directory(root.as_raw_fd(), "../etc").is_err());
        assert!(relative_directory(root.as_raw_fd(), "/etc").is_err());
        assert!(root_directory("/proc/self").is_err());
    }
    #[test]
    fn upsert_and_remove_isolate_roots_and_preserve_clean_peers() {
        let base = std::env::temp_dir().join(format!("satori-watch-upsert-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root_a = base.join("a");
        let root_b = base.join("b");
        std::fs::create_dir_all(root_a.join("sub")).unwrap();
        std::fs::create_dir_all(root_b.join("sub")).unwrap();
        let mut watcher = Watcher::new().unwrap();
        let state_a = watcher.upsert(&WatchRoot {
            root_id: "root-a".into(),
            canonical_root: root_a.to_string_lossy().into_owned(),
            directories: vec![".".into(), "sub".into()],
        }).unwrap();
        assert!(watcher.table.acknowledge(&[state_a.clone()]));
        assert!(watcher.table.is_clean());

        // A failing upsert for root-b (missing directory) must not disturb root-a's clean state.
        let err = watcher.upsert(&WatchRoot {
            root_id: "root-b".into(),
            canonical_root: root_b.to_string_lossy().into_owned(),
            directories: vec![".".into(), "does-not-exist".into()],
        }).unwrap_err();
        assert_eq!(err.code, "ENOENT");
        assert!(watcher.table.is_clean(), "failed peer upsert must leave healthy root clean");
        assert_eq!(watcher.table.states().len(), 1);
        assert_eq!(watcher.table.states()[0].root_id, "root-a");

        // Valid upsert for root-b succeeds alongside root-a without resetting root-a.
        let state_b = watcher.upsert(&WatchRoot {
            root_id: "root-b".into(),
            canonical_root: root_b.to_string_lossy().into_owned(),
            directories: vec![".".into(), "sub".into()],
        }).unwrap();
        assert_eq!(state_b.root_id, "root-b");
        let after_a = watcher.table.states().into_iter().find(|s| s.root_id == "root-a").unwrap();
        assert_eq!(after_a.generation, state_a.generation);
        assert_eq!(after_a.dirty_epoch, state_a.dirty_epoch);
        assert!(!after_a.coverage_lost);

        // Removing root-b leaves root-a untouched and clean.
        assert!(watcher.remove("root-b"));
        assert!(!watcher.remove("root-b"));
        assert_eq!(watcher.table.states().len(), 1);
        assert!(watcher.table.is_clean());
        let _ = std::fs::remove_dir_all(&base);
    }
    #[test]
    fn upsert_supports_large_manifest_beyond_legacy_64k_cap() {
        let base = std::env::temp_dir().join(format!("satori-watch-large-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let mut dirs = vec![".".to_owned()];
        for index in 0..800 {
            let rel = format!("very-long-directory-segment-for-manifest-budget-check-{index:04}/nested-component-directory-{index:04}");
            std::fs::create_dir_all(base.join(&rel)).unwrap();
            dirs.push(rel);
        }
        let manifest = WatchRoot {
            root_id: "large-root".into(),
            canonical_root: base.to_string_lossy().into_owned(),
            directories: dirs,
        };
        let encoded = serde_json::to_vec(&manifest).unwrap();
        assert!(encoded.len() > 64 * 1024);
        let mut watcher = Watcher::new().unwrap();
        let state = watcher.upsert(&manifest).unwrap();
        assert_eq!(state.root_id, "large-root");
        assert!(watcher.remove("large-root"));
        let _ = std::fs::remove_dir_all(&base);
    }
}
