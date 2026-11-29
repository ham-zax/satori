use crate::protocol::{absolute, MAX_SAFE_INTEGER, METADATA_MAX};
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
    pub table: WatchTable,
}
fn inotify() -> Result<OwnedFd, String> {
    let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
    if fd < 0 { return Err(io::Error::last_os_error().to_string()); }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}
fn open_child(parent: RawFd, name: &str) -> Result<OwnedFd, String> {
    let name = CString::new(name).map_err(|_| "NUL in watch directory")?;
    let fd = unsafe { libc::openat(parent, name.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    if fd < 0 { return Err(io::Error::last_os_error().to_string()); }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}
fn root_directory(path: &str) -> Result<OwnedFd, String> {
    if !absolute(path) { return Err("watch root is not absolute".into()); }
    let mut current: OwnedFd = File::open("/").map_err(|e| e.to_string())?.into();
    for component in Path::new(path).components() {
        match component {
            Component::RootDir => {},
            Component::Normal(name) => current = open_child(current.as_raw_fd(), name.to_str().ok_or("watch root is not UTF-8")?)?,
            _ => return Err("watch root contains traversal".into()),
        }
    }
    Ok(current)
}
fn relative_directory(root: RawFd, path: &str) -> Result<OwnedFd, String> {
    if path == "." { return open_child(root, "."); }
    if path.is_empty() || path.starts_with('/') || path.contains('\0') { return Err("invalid relative watch path".into()); }
    let mut current = open_child(root, ".")?;
    for component in Path::new(path).components() {
        match component {
            Component::Normal(name) => current = open_child(current.as_raw_fd(), name.to_str().ok_or("watch path is not UTF-8")?)?,
            _ => return Err("watch path contains traversal".into()),
        }
    }
    Ok(current)
}
impl Watcher {
    pub fn new() -> Result<Self, String> { Ok(Self { fd: inotify()?, bindings: HashMap::new(), table: WatchTable::default() }) }
    pub fn fd(&self) -> RawFd { self.fd.as_raw_fd() }
    /** Install completely in a new inotify instance; a failed manifest cannot replace clean coverage. */
    pub fn replace(&mut self, roots: &[WatchRoot]) -> Result<(), String> {
        let result = self.install(roots);
        if result.is_err() { self.table.lose_all("manifest_install_failed")?; }
        result
    }
    fn install(&mut self, roots: &[WatchRoot]) -> Result<(), String> {
        if serde_json::to_vec(roots).map_err(|e| e.to_string())?.len() > METADATA_MAX - 1024 {
            return Err("native watch manifest exceeds metadata capacity".into());
        }
        let fd = inotify()?;
        let mut bindings: HashMap<i32, Vec<Binding>> = HashMap::new();
        let mut root_ids = HashSet::new();
        for root in roots {
            if root.root_id.is_empty() || root.root_id.len() > 256 || !root_ids.insert(&root.root_id) {
                return Err("invalid or duplicate native watch root ID".into());
            }
            let directory = root_directory(&root.canonical_root)?;
            let mut paths = HashSet::new();
            for relative in &root.directories {
                if !paths.insert(relative) { return Err("duplicate native watch directory".into()); }
                let child = relative_directory(directory.as_raw_fd(), relative)?;
                let path = CString::new(format!("/proc/self/fd/{}", child.as_raw_fd())).unwrap();
                let mask = libc::IN_MODIFY | libc::IN_CLOSE_WRITE | libc::IN_ATTRIB | libc::IN_CREATE
                    | libc::IN_DELETE | libc::IN_MOVED_FROM | libc::IN_MOVED_TO | libc::IN_DELETE_SELF
                    | libc::IN_MOVE_SELF | libc::IN_ONLYDIR;
                let wd = unsafe { libc::inotify_add_watch(fd.as_raw_fd(), path.as_ptr(), mask) };
                if wd < 0 { return Err(format!("cannot install native watch: {}", io::Error::last_os_error())); }
                bindings.entry(wd).or_default().push(Binding { root_id: root.root_id.clone(), relative: relative.clone() });
            }
            if !paths.contains(&".".to_owned()) { return Err("watch manifest must include its root directory".into()); }
        }
        self.table.replace(roots)?;
        self.fd = fd; self.bindings = bindings; Ok(())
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
}
