// Linux-only experiment. The harness owns immutable private files until all
// readers exit. An in-place truncate of a live mapping could otherwise SIGBUS.
use napi::{
    bindgen_prelude::{Buffer, Uint32Array},
    Error, Result,
};
use napi_derive::napi;
use std::{ffi::c_void, fs::File, os::fd::AsRawFd, slice};

unsafe extern "C" {
    fn mmap(addr: *mut c_void, len: usize, prot: i32, flags: i32, fd: i32, off: i64)
        -> *mut c_void;
    fn munmap(addr: *mut c_void, len: usize) -> i32;
}

struct Mapping {
    address: *mut c_void,
    len: usize,
}

impl Drop for Mapping {
    fn drop(&mut self) {
        // SAFETY: one owner, no borrowed slices cross the Node boundary.
        unsafe {
            munmap(self.address, self.len);
        }
    }
}

impl Mapping {
    fn bytes(&self) -> &[u8] {
        // SAFETY: the read-only mapping is valid for self's lifetime.
        unsafe { slice::from_raw_parts(self.address.cast(), self.len) }
    }

    fn word(&self, offset: usize) -> usize {
        u32::from_le_bytes(self.bytes()[offset..offset + 4].try_into().unwrap()) as usize
    }

    fn check_offsets(
        &self,
        start: usize,
        n: usize,
        stride: usize,
        low: usize,
        high: usize,
    ) -> Result<()> {
        let mut last = low;
        for i in 0..=n {
            let next = self.word(start + stride * i);
            if (i == 0 && next != low) || next < last || next > high {
                return Err(Error::from_reason("invalid navigation offsets"));
            }
            last = next;
        }
        if last != high {
            return Err(Error::from_reason("wrong navigation section length"));
        }
        Ok(())
    }
}

#[napi]
pub struct MappedNavigation {
    // Explicit close releases pages even if Node retains the wrapper.
    data: Option<Mapping>,
    rows: usize,
    keys: usize,
    directory: usize,
}

#[napi]
impl MappedNavigation {
    #[napi]
    pub fn rank(&self, terms: Vec<String>) -> Result<Vec<Hit>> {
        let count = terms.len();
        let refs = self.postings(terms)?;
        let data = self
            .data
            .as_ref()
            .ok_or_else(|| Error::from_reason("closed reader"))?;
        let mut scores = std::collections::HashMap::new();
        for &row in &refs[count..] {
            let pos = 8 + row as usize * 4;
            let start = data.word(pos);
            let end = data.word(pos + 4);
            if end - start < 16 || !(end - start).is_multiple_of(16) {
                return Err(Error::from_reason("invalid metadata posting"));
            }
            let double = |p: usize| f64::from_le_bytes(data.bytes()[p..p + 8].try_into().unwrap());
            let idf = double(start);
            let avg = double(start + 8);
            if !avg.is_finite() || avg <= 0.0 || !idf.is_finite() || idf <= 0.0 {
                return Err(Error::from_reason("invalid metadata statistics"));
            }
            for p in (start + 16..end).step_by(16) {
                let id = data.word(p);
                let tie = data.word(p + 4);
                let tf = data.word(p + 8) as f64;
                let length = data.word(p + 12) as f64;
                if id == 0 || id >= self.rows || tf == 0.0 || tf > length {
                    return Err(Error::from_reason("invalid metadata document"));
                }
                let denominator = tf + 1.2 * (0.25 + 0.75 * (length / avg));
                *scores.entry((tie, id)).or_insert(0.0_f64) += idf * ((tf * 2.2) / denominator);
            }
        }
        let mut hits: Vec<_> = scores.into_iter().collect();
        hits.sort_unstable_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
        Ok(hits
            .into_iter()
            .map(|((_, id), score)| Hit {
                id: id as u32,
                score,
            })
            .collect())
    }

    #[napi(constructor)]
    pub fn new(fd: u32) -> Result<Self> {
        // Reopen the checksum-verified inode, never resolve its original path again.
        let file = File::open(format!("/proc/self/fd/{fd}"))?;
        let metadata = file.metadata()?;
        let len = metadata.len() as usize;
        if !metadata.is_file() || !(24..=u32::MAX as usize).contains(&len) {
            return Err(Error::from_reason("invalid navigation file"));
        }
        const PROT_READ: i32 = 1;
        const MAP_SHARED: i32 = 1;
        // SAFETY: no fixed address, regular file, checked length, offset zero.
        let address = unsafe {
            mmap(
                std::ptr::null_mut(),
                len,
                PROT_READ,
                MAP_SHARED,
                file.as_raw_fd(),
                0,
            )
        };
        if address as isize == -1 {
            return Err(std::io::Error::last_os_error().into());
        }
        let data = Mapping { address, len };
        let rows = data.word(0);
        let keys = data.word(4);
        let directory = 8 + (rows + 1) * 4;
        let postings = directory + (keys + 1) * 8;
        if rows == 0 || postings > len {
            return Err(Error::from_reason("invalid navigation header"));
        }
        let key_start = data.word(directory);
        let row_start = data.word(8);
        if key_start < postings
            || !key_start.is_multiple_of(4)
            || row_start < key_start
            || row_start > len
        {
            return Err(Error::from_reason("invalid navigation section"));
        }
        data.check_offsets(8, rows, 4, row_start, len)?;
        data.check_offsets(directory, keys, 8, key_start, row_start)?;
        data.check_offsets(directory + 4, keys, 8, postings / 4, key_start / 4)?;
        Ok(Self {
            data: Some(data),
            rows,
            keys,
            directory,
        })
    }

    // One packed array: cumulative ends for each requested key, then row IDs.
    #[napi]
    pub fn postings(&self, keys: Vec<String>) -> Result<Uint32Array> {
        let data = self
            .data
            .as_ref()
            .ok_or_else(|| Error::from_reason("closed reader"))?;
        if keys.len() > 4096 {
            return Err(Error::from_reason("too many navigation keys"));
        }
        let mut result = vec![0; keys.len()];
        for (i, key) in keys.iter().enumerate() {
            let (mut lo, mut hi) = (0, self.keys);
            while lo < hi {
                let mid = (lo + hi) / 2;
                let pos = self.directory + mid * 8;
                let candidate = &data.bytes()[data.word(pos)..data.word(pos + 8)];
                match candidate.cmp(key.as_bytes()) {
                    std::cmp::Ordering::Less => lo = mid + 1,
                    std::cmp::Ordering::Greater => hi = mid,
                    std::cmp::Ordering::Equal => {
                        let start = data.word(pos + 4);
                        let end = data.word(pos + 12);
                        if result.len() + (end - start) > 4 * 1024 * 1024 {
                            return Err(Error::from_reason(
                                "navigation postings exceed batch budget",
                            ));
                        }
                        for j in start..end {
                            let id = data.word(j * 4);
                            if id >= self.rows {
                                return Err(Error::from_reason("invalid navigation row"));
                            }
                            result.push(id as u32);
                        }
                        break;
                    }
                }
            }
            result[i] = result.len() as u32;
        }
        Ok(result.into())
    }

    #[napi]
    pub fn read_rows(&self, ids: Uint32Array, raw: bool) -> Result<Buffer> {
        let data = self
            .data
            .as_ref()
            .ok_or_else(|| Error::from_reason("closed reader"))?;
        if ids.len() > 4096 {
            return Err(Error::from_reason("too many navigation rows"));
        }
        let mut out = if raw { Vec::new() } else { vec![b'['] };
        for &id in ids.iter() {
            let id = id as usize;
            if id >= self.rows {
                return Err(Error::from_reason("invalid navigation row"));
            }
            let pos = 8 + id * 4;
            let row = &data.bytes()[data.word(pos)..data.word(pos + 4)];
            if out.len() + row.len() > 16 * 1024 * 1024 {
                return Err(Error::from_reason("navigation rows exceed batch budget"));
            }
            if !raw && out.len() > 1 {
                out.push(b',');
            }
            out.extend_from_slice(row);
        }
        if !raw {
            out.push(b']');
        }
        Ok(out.into())
    }

    #[napi]
    pub fn close(&mut self) {
        self.data.take();
    }
}
#[napi(object)]
pub struct Hit {
    pub id: u32,
    pub score: f64,
}
