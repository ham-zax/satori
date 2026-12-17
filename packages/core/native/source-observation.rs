//! Read-only file metadata for the synchronizer's already selected names.
//! The caller owns discovery, policy, hashes, and publication. Here the only
//! authority is the inherited root and the exact identity of the admitted
//! parent directory. Nothing on disk is written.
use super::*;
use std::collections::HashSet;

const MAX_NAMES: usize = 256;
const MAX_REQUEST: usize = 96 * 1024;
const MAX_REPLY: usize = 8 + MAX_NAMES * 58;
const MAX_LANES: usize = 4;

unsafe extern "C" {
    fn dup(fd: i32) -> i32;
}

fn relative(bytes: &[u8], directory: bool) -> bool {
    if directory && bytes.is_empty() {
        return true; // The inherited root itself.
    }
    let limit = if directory { 4095 } else { 255 };
    bytes.len() <= limit
        && !bytes.contains(&0)
        && !bytes.contains(&b'\\')
        && std::str::from_utf8(bytes).is_ok()
        && (directory || !bytes.contains(&b'/'))
        && bytes
            .split(|&b| b == b'/')
            .all(|p| !p.is_empty() && p != b"." && p != b"..")
}

struct Request<'a> {
    sequence: u32,
    directory: &'a [u8],
    dev: u64,
    ino: u64,
    names: Vec<&'a [u8]>,
}

fn parse(payload: &[u8]) -> Result<Request<'_>, String> {
    let mut cur = LitCursor {
        buf: payload,
        pos: 0,
    };
    let sequence = cur.u32le()?;
    let directory = cur.len_bytes()?;
    let dev = cur.u64le()?;
    let ino = cur.u64le()?;
    let count = cur.u32le()? as usize;
    if sequence == 0 || !(1..=MAX_NAMES).contains(&count) || !relative(directory, true) {
        return Err("invalid source observation header".into());
    }
    let mut names = Vec::with_capacity(count);
    let mut seen = HashSet::with_capacity(count);
    for _ in 0..count {
        let name = cur.len_bytes()?;
        if !relative(name, false) || !seen.insert(name) {
            return Err("invalid source observation filename".into());
        }
        names.push(name);
    }
    cur.finish()?;
    Ok(Request {
        sequence,
        directory,
        dev,
        ino,
        names,
    })
}

fn observe(root: &File, request: &Request<'_>) -> Result<Vec<Vec<u8>>, String> {
    let dir = if request.directory.is_empty() {
        root.try_clone().ok()
    } else {
        lit_open(root, request.directory).ok()
    }
    .filter(|dir| {
        dir.metadata().is_ok_and(|meta| {
            meta.is_dir() && meta.dev() == request.dev && meta.ino() == request.ino
        })
    });

    let remaining = AtomicUsize::new(MAX_REPLY - 8);
    let work = |group: &[&[u8]]| -> Result<Vec<u8>, String> {
        let mut out = Vec::with_capacity(group.len() * 58);
        for name in group {
            let result = dir
                .as_ref()
                .map_or_else(LitResult::error, |parent| lit_verify_one(parent, name));
            lit_append(&mut out, result, &remaining)?;
        }
        Ok(out)
    };
    let lanes = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(MAX_LANES);
    if dir.is_none() || lanes == 1 || request.names.len() <= 1 {
        return Ok(vec![work(&request.names)?]);
    }
    // As in the literal worker, join all lanes before exposing a response and
    // join in request order rather than scheduling/completion order.
    std::thread::scope(|scope| {
        request
            .names
            .chunks(request.names.len().div_ceil(lanes))
            .map(|chunk| scope.spawn(move || work(chunk)))
            .collect::<Vec<_>>()
            .into_iter()
            .map(|handle| {
                handle
                    .join()
                    .map_err(|_| "source observation lane failed")?
            })
            .collect()
    })
}

pub(super) fn serve() -> Result<(), String> {
    // fd 3 is passed by the synchronizer after a descriptor-bound open.
    // Duplicate explicitly: an invocation without that descriptor must fail,
    // never obtain permission to open a pathname supplied by the requester.
    let duplicated = unsafe { dup(3) };
    if duplicated < 0 {
        return Err("source observation needs an inherited root descriptor".into());
    }
    let root = unsafe { File::from_raw_fd(duplicated) };
    if !root.metadata().is_ok_and(|m| m.is_dir()) {
        return Err("source observation root is not a directory".into());
    }
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut out = BufWriter::new(stdout.lock());
    while let Some(frame) = lit_read_bounded_frame(&mut reader, MAX_REQUEST)? {
        let request = parse(&frame)?;
        let chunks = observe(&root, &request)?;
        let len = 8 + chunks.iter().map(Vec::len).sum::<usize>();
        out.write_all(&(len as u32).to_le_bytes())
            .and_then(|_| out.write_all(&request.sequence.to_le_bytes()))
            .and_then(|_| out.write_all(&(request.names.len() as u32).to_le_bytes()))
            .map_err(|e| e.to_string())?;
        for chunk in chunks {
            out.write_all(&chunk).map_err(|e| e.to_string())?;
        }
        out.flush().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_ambiguous_names_and_malformed_frames() {
        for name in [
            b"".as_slice(),
            b"/ab",
            b"..",
            b".",
            b"a/b",
            b"a\\b",
            b"ab\0",
            b"\xff",
        ] {
            assert!(!relative(name, false));
        }
        for dir in [b"/a".as_slice(), b"a/..", b"a/./b", b"a//b", b"a/"] {
            assert!(!relative(dir, true));
        }
        assert!(
            relative(b"", true) && relative(b"a/b", true) && relative("雪.ts".as_bytes(), false)
        );
        for payload in [&[0u8; 27][..], &[0u8; 28][..], &[255u8; 28][..]] {
            assert!(parse(payload).is_err());
        }
    }
}
