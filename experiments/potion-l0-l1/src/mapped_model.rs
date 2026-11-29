//! Read-only custody of the installed, immutable model artifact.
//!
//! The installer publishes verified model directories by rename. Keep the opened
//! inode until the worker exits, so replacing its pathname never changes a live
//! model. External in-place writes are unsupported; metadata witnesses fence
//! observed changes before and after reads. Concurrent truncation can still fault
//! the isolated helper while a mapped page is being read.

use anyhow::{anyhow, bail, Context, Result};
use sha2::{Digest, Sha256};
use std::fs::{File, Metadata, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::ptr::NonNull;
use std::sync::Mutex;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileWitness {
    device: u64,
    inode: u64,
    length: u64,
    modified: i64,
    modified_ns: i64,
    changed: i64,
    changed_ns: i64,
    links: u64,
}

impl FileWitness {
    fn from_metadata(metadata: &Metadata) -> Self {
        Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            length: metadata.len(),
            modified: metadata.mtime(),
            modified_ns: metadata.mtime_nsec(),
            changed: metadata.ctime(),
            changed_ns: metadata.ctime_nsec(),
            links: metadata.nlink(),
        }
    }

    fn same_content_metadata(self, other: Self) -> bool {
        self.device == other.device
            && self.inode == other.inode
            && self.length == other.length
            && self.modified == other.modified
            && self.modified_ns == other.modified_ns
    }
}

pub(crate) struct MappedModelArtifact {
    file: File,
    pointer: NonNull<u8>,
    length: usize,
    load_sha256: [u8; 32],
    witness: Mutex<FileWitness>,
}

impl MappedModelArtifact {
    pub(crate) fn open(path: &Path) -> Result<Self> {
        // O_NONBLOCK prevents a substituted FIFO from blocking before fstat;
        // regular files retain normal mmap semantics.
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .context("failed to open read-only model artifact without following symlinks")?;
        let metadata = file.metadata().context("failed to inspect model artifact")?;
        if !metadata.is_file() {
            bail!("model artifact must be a regular file");
        }
        let length = usize::try_from(metadata.len())
            .context("model artifact length does not fit the address space")?;
        if length < 8 || length > isize::MAX as usize {
            bail!("model artifact has an invalid mapping length");
        }
        // Hash through the opened FD before mmap. This retains the complete
        // lifetime digest without faulting every model page into this process.
        // The final FD witness below brackets both hashing and mapping.
        let load_sha256 = Self::hash_file(&file, length)?;
        // SAFETY: this is a regular file of a checked, nonzero length. The
        // mapping is owned here, never writable, and unmapped only in Drop.
        let address = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                length,
                libc::PROT_READ,
                libc::MAP_PRIVATE,
                file.as_raw_fd(),
                0,
            )
        };
        if address == libc::MAP_FAILED {
            return Err(std::io::Error::last_os_error()).context("failed to map model artifact");
        }
        let pointer = match NonNull::new(address.cast::<u8>()) {
            Some(pointer) => pointer,
            None => {
                // SAFETY: mmap succeeded and this exact mapping is still ours.
                unsafe { libc::munmap(address, length); }
                bail!("model artifact mapped at an unsupported null address");
            }
        };
        let mapped = Self {
            file,
            pointer,
            length,
            load_sha256,
            witness: Mutex::new(FileWitness::from_metadata(&metadata)),
        };
        // This digest is a lifetime witness, not a replacement for the pinned
        // manifest/model SHA verification performed by install/preflight.
        let after = mapped.current_witness()?;
        if after != FileWitness::from_metadata(&metadata) {
            bail!("model artifact changed while its mapping was established");
        }
        Ok(mapped)
    }

    fn hash_file(file: &File, length: usize) -> Result<[u8; 32]> {
        let mut digest = Sha256::new();
        let mut buffer = [0_u8; 64 * 1024];
        let mut offset = 0usize;
        while offset < length {
            let count = (length - offset).min(buffer.len());
            let read = match file.read_at(&mut buffer[..count], offset as u64) {
                Ok(0) => bail!("model artifact ended while its digest was being verified"),
                Ok(read) => read,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error).context("failed to hash opened model artifact"),
            };
            digest.update(&buffer[..read]);
            offset += read;
        }
        Ok(digest.finalize().into())
    }

    pub(crate) fn bytes(&self) -> &[u8] {
        // SAFETY: the read-only mapping covers length bytes and remains owned
        // for this borrow. Callers fence model reads with with_verified().
        unsafe { std::slice::from_raw_parts(self.pointer.as_ptr(), self.length) }
    }

    fn current_witness(&self) -> Result<FileWitness> {
        let metadata = self.file.metadata().context("failed to recheck mapped model artifact")?;
        if !metadata.is_file() {
            bail!("mapped model artifact is no longer a regular file");
        }
        Ok(FileWitness::from_metadata(&metadata))
    }

    pub(crate) fn verify_unchanged(&self) -> Result<()> {
        let mut original = self.witness.lock()
            .map_err(|_| anyhow!("mapped model witness lock is poisoned"))?;
        let before = self.current_witness()?;
        if before == *original {
            return Ok(());
        }
        if !original.same_content_metadata(before) {
            bail!("mapped model artifact changed after loading");
        }
        // Rename, unlink, and permission changes may alter ctime without
        // changing this opened inode's contents. Accept them only after a full
        // digest match bracketed by stable FD metadata. Restoring mtime after
        // an in-place write therefore cannot bypass the content witness.
        let digest = Self::hash_file(&self.file, self.length)?;
        let after = self.current_witness()?;
        if before != after || digest != self.load_sha256 {
            bail!("mapped model artifact changed after loading");
        }
        *original = after;
        Ok(())
    }

    pub(crate) fn with_verified<T>(&self, read: impl FnOnce(&[u8]) -> Result<T>) -> Result<T> {
        self.verify_unchanged()?;
        let before = *self.witness.lock()
            .map_err(|_| anyhow!("mapped model witness lock is poisoned"))?;
        let result = read(self.bytes());
        // Never rebaseline after reading: a writer could restore contents and
        // mtime after a transient value was observed. Even a matching digest
        // cannot validate that result. Benign ctime-only changes may be
        // revalidated only before a subsequent read.
        if self.current_witness()? != before {
            bail!("mapped model artifact changed while it was being read");
        }
        result
    }
}

impl Drop for MappedModelArtifact {
    fn drop(&mut self) {
        // SAFETY: this is exactly the mapping created by open(), and no
        // borrowed slices can outlive its owner.
        unsafe { libc::munmap(self.pointer.as_ptr().cast(), self.length); }
    }
}
