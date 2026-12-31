use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};
use std::env;
use std::ffi::{CString, OsStr};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::path::Path;
use std::process;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::time::Instant;

#[path = "source-observation.rs"]
mod source_observation;

const MAGIC: &[u8; 8] = b"SATLQ001";
const HEADER_SIZE: usize = 128;
const DIM: usize = 256;
const TOP_K: usize = 50;
const MAX_SERVE_ITEMS: usize = 4096;
const BM25_K1: f64 = 1.2;
const BM25_B: f64 = 0.75;
const FNV_OFFSET: u32 = 0x811c_9dc5;
const FNV_PRIME: u32 = 0x0100_0193;

fn main() {
    if let Err(err) = try_main() {
        eprintln!("error: {err}");
        process::exit(1);
    }
}

fn try_main() -> Result<(), String> {
    let args: Vec<String> = env::args().collect();
    let bin = args.first().map(String::as_str).unwrap_or("rust-bin");
    match args.get(1).map(String::as_str) {
        Some("query-index") if args.len() == 2 => query_index(),
        Some("pack-navigation") if args.len() == 3 => pack_navigation(Path::new(&args[2])),
        Some("build-spool") if args.len() == 6 => {
            let dir = Path::new(&args[2]);
            let committed = args[4].parse().map_err(|_| "invalid committed length")?;
            convert_spool(dir, committed, &args[5]).map_err(|e| e.to_string())?;
            cmd_build(dir, Path::new(&args[3]), None)
        }
        Some("build") if args.len() == 4 => cmd_build(Path::new(&args[2]), Path::new(&args[3]), None),
        Some("fork") if args.len() == 4 => cmd_build(Path::new(&args[2]), Path::new(&args[3]), Some(Path::new("/proc/self/fd/3"))),
        Some("run") if args.len() == 4 => cmd_run(Path::new(&args[2]), Path::new(&args[3])),
        Some("serve") if args.len() == 3 => cmd_serve(Path::new(&args[2])),
        Some("serve-literal") if args.len() == 2 => cmd_serve_literal(),
        Some("serve-source-observation") if args.len() == 2 => source_observation::serve(),
        _ => Err(format!(
            "usage: {bin} <build|run> <DIR> <DB> | {bin} serve <DB> | {bin} serve-literal"
        )),
    }
}

// ============================================================================
// Binary Format Header
// ============================================================================

struct Header {
    num_docs: u32,
    num_lex_docs: u32,
    dim: u32,
    num_terms: u32,
    num_nav: u32,
    total_tokens: u64,
    term_bytes_len: u64,
    nav_key_bytes_len: u64,
    vectors_offset: u64,
    inv_norms_offset: u64,
    doc_lengths_offset: u64,
    lex_terms_offset: u64,
    lex_meta_offset: u64,
    postings_offset: u64,
    nav_payloads_offset: u64,
    nav_index_offset: u64,
}

impl Header {
    fn encode(&self) -> [u8; HEADER_SIZE] {
        let mut buf = [0u8; HEADER_SIZE];
        buf[0..8].copy_from_slice(MAGIC);
        put_u32(&mut buf, 8, self.num_docs);
        put_u32(&mut buf, 12, self.num_lex_docs);
        put_u32(&mut buf, 16, self.dim);
        put_u32(&mut buf, 20, self.num_terms);
        put_u32(&mut buf, 24, self.num_nav);
        // 28..32 reserved
        put_u64(&mut buf, 32, self.total_tokens);
        put_u64(&mut buf, 40, self.term_bytes_len);
        put_u64(&mut buf, 48, self.nav_key_bytes_len);
        put_u64(&mut buf, 56, self.vectors_offset);
        put_u64(&mut buf, 64, self.inv_norms_offset);
        put_u64(&mut buf, 72, self.doc_lengths_offset);
        put_u64(&mut buf, 80, self.lex_terms_offset);
        put_u64(&mut buf, 88, self.lex_meta_offset);
        put_u64(&mut buf, 96, self.postings_offset);
        put_u64(&mut buf, 104, self.nav_payloads_offset);
        put_u64(&mut buf, 112, self.nav_index_offset);
        buf
    }

    fn read(file: &mut File) -> Result<Self, String> {
        let mut buf = [0; HEADER_SIZE];
        file.read_exact(&mut buf).map_err(|e| format!("read DB header: {e}"))?;
        let h = Self::decode(&buf)?;
        let len = file.metadata().map_err(|e| e.to_string())?.len();
        // All counts and key ends emitted by the writer fit u32. Widen before
        // multiplying and check section differences before allocating anything.
        let docs = u64::from(h.num_docs);
        // The Node publisher seals the raw build with SHA-256 and checks
        // that digest before passing the pinned descriptor to the worker.
        let trailer = len.checked_sub(h.nav_index_offset)
            .and_then(|n| n.checked_sub(u64::from(h.num_nav) * 16))
            .and_then(|n| n.checked_sub(h.nav_key_bytes_len));
        if h.num_docs != h.num_lex_docs
            || h.vectors_offset != HEADER_SIZE as u64
            || h.inv_norms_offset.checked_sub(h.vectors_offset) != Some(docs * DIM as u64 * 4)
            || h.doc_lengths_offset.checked_sub(h.inv_norms_offset) != Some(docs * 4)
            || h.lex_terms_offset.checked_sub(h.doc_lengths_offset) != Some(docs * 4)
            || h.term_bytes_len > u32::MAX as u64
            || h.lex_meta_offset.checked_sub(h.lex_terms_offset) != Some(h.term_bytes_len)
            || h.postings_offset.checked_sub(h.lex_meta_offset) != Some(u64::from(h.num_terms) * 20)
            || h.postings_offset > h.nav_payloads_offset
            || h.nav_payloads_offset > h.nav_index_offset
            || h.nav_key_bytes_len > u32::MAX as u64
            || !matches!(trailer, Some(0 | 32))
        {
            return Err("invalid DB section layout".into());
        }
        Ok(h)
    }

    fn decode(buf: &[u8; HEADER_SIZE]) -> Result<Self, String> {
        if &buf[0..8] != MAGIC {
            return Err("invalid DB magic".to_string());
        }
        let dim = get_u32(buf, 16);
        if dim != DIM as u32 {
            return Err(format!("unexpected vector dim {dim}, expected {DIM}"));
        }
        Ok(Self {
            num_docs: get_u32(buf, 8),
            num_lex_docs: get_u32(buf, 12),
            dim,
            num_terms: get_u32(buf, 20),
            num_nav: get_u32(buf, 24),
            total_tokens: get_u64(buf, 32),
            term_bytes_len: get_u64(buf, 40),
            nav_key_bytes_len: get_u64(buf, 48),
            vectors_offset: get_u64(buf, 56),
            inv_norms_offset: get_u64(buf, 64),
            doc_lengths_offset: get_u64(buf, 72),
            lex_terms_offset: get_u64(buf, 80),
            lex_meta_offset: get_u64(buf, 88),
            postings_offset: get_u64(buf, 96),
            nav_payloads_offset: get_u64(buf, 104),
            nav_index_offset: get_u64(buf, 112),
        })
    }
}

#[inline]
fn put_u32(buf: &mut [u8], off: usize, v: u32) {
    buf[off..off + 4].copy_from_slice(&v.to_le_bytes());
}

#[inline]
fn put_u64(buf: &mut [u8], off: usize, v: u64) {
    buf[off..off + 8].copy_from_slice(&v.to_le_bytes());
}

#[inline]
fn get_u32(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

#[inline]
fn get_u64(buf: &[u8], off: usize) -> u64 {
    u64::from_le_bytes([
        buf[off],
        buf[off + 1],
        buf[off + 2],
        buf[off + 3],
        buf[off + 4],
        buf[off + 5],
        buf[off + 6],
        buf[off + 7],
    ])
}

// ============================================================================
// Build Pipeline
// ============================================================================

// The staging directory is private until the generation owner publishes it.
// The input stream supplies the format tag, row count, and per-row directory
// records followed by a source offset (zero means inline bytes follow).
// On disk: tag, concatenated payloads, directory, directory SHA-256, count.
fn pack_navigation(path: &Path) -> Result<(), String> {
    write_navigation(io::stdin().lock(), path, None)
}

fn write_navigation(mut input: impl Read, path: &Path, base: Option<File>) -> Result<(), String> {
    let mut prefix = [0; 12];
    input.read_exact(&mut prefix).map_err(|e| e.to_string())?;
    let count = get_u32(&prefix, 8);
    let mut out =
        BufWriter::with_capacity(1 << 20, File::create_new(path).map_err(|e| e.to_string())?);
    out.write_all(&prefix[..8]).map_err(|e| e.to_string())?;
    let mut directory = Vec::new();
    let mut payload = Vec::new();
    let mut keys = std::collections::HashSet::new();
    let buffered = |file| BufReader::with_capacity(256 * 1024, file);
    let mut base = base.map(buffered);
    let mut next_offset = None;
    for _ in 0..count {
        // Kind + 128-bit path/hash key, length, SHA-256, source offset.
        let mut row = [0; 61];
        input.read_exact(&mut row).map_err(|e| e.to_string())?;
        let key: [u8; 17] = row[..17].try_into().unwrap();
        if key[0] > 2 || (key[0] == 2 && key[1..] != [0; 16]) || !keys.insert(key) {
            return Err("invalid or duplicate navigation key".into());
        }
        let size = get_u32(&row, 17) as usize;
        let offset = get_u64(&row, 53);
        if size == 0 {
            return Err("empty navigation contribution".into());
        }
        if offset == 0 {
            let copied = io::copy(&mut input.by_ref().take(size as u64), &mut out)
                .map_err(|e| e.to_string())?;
            if copied != size as u64 {
                return Err("truncated navigation contribution".into());
            }
        } else {
            let reader = match &mut base {
                Some(reader) => reader,
                None => base.insert(buffered(File::open("/proc/self/fd/3").map_err(|e| e.to_string())?)),
            };
            payload.clear();
            if offset < 8 || offset.checked_add(size as u64).is_none() {
                return Err("invalid navigation extent".into());
            }
            // Keep read-ahead across consecutive contributions, but authenticate each one.
            if next_offset != Some(offset) {
                reader.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
            }
            next_offset = Some(offset + size as u64);
            reader.take(size as u64).read_to_end(&mut payload).map_err(|e| e.to_string())?;
            if payload.len() != size {
                return Err("truncated navigation source".into());
            }
            if lit_sha256(&payload) != row[21..53] {
                return Err("reusable navigation contribution checksum mismatch".into());
            }
            out.write_all(&payload).map_err(|e| e.to_string())?;
        }
        directory.extend_from_slice(&row[..53]);
    }
    if input.read(&mut [0]).map_err(|e| e.to_string())? != 0 {
        return Err("trailing navigation input".into());
    }
    out.write_all(&directory)
        .and_then(|_| out.write_all(&lit_sha256(&directory)))
        .and_then(|_| out.write_all(&count.to_le_bytes()))
        .and_then(|_| out.flush())
        .map_err(|e| format!("write navigation pack: {e}"))
}

struct ForkSource {
    file: File,
    header: Header,
}

// Expand only the ordinal stream. Fresh document payloads stay on disk.
fn expand_runs(text: &str, count: u32) -> Result<String, String> {
    use std::fmt::Write;
    let mut result = String::new();
    let mut remaining = count;
    let parse = |v: &str| v.parse::<u32>().map_err(|_| "invalid fork run");
    for line in text.lines() {
        if let Some(run) = line.strip_prefix('@') {
            let (start, length) = run.split_once(':').ok_or("missing fork run length")?;
            let (start, length) = (parse(start)?, parse(length)?);
            if length == 0 || length > remaining || start > count - length {
                return Err("invalid fork run bounds".into());
            }
            remaining -= length;
            for id in start..start + length {
                writeln!(result, "@{id}").unwrap();
            }
        } else {
            result.push_str(line);
            result.push('\n');
        }
    }
    Ok(result)
}

fn parse_fork_row_sources(terms_text: &str, max_old: u32) -> Result<Vec<Option<u32>>, String> {
    let mut row_sources = Vec::new();
    for line in terms_text.lines() {
        if let Some(previous) = line.strip_prefix('@') {
            let old = previous
                .parse::<u32>()
                .map_err(|_| "invalid fork ordinal".to_string())?;
            if old >= max_old {
                return Err("fork ordinal out of range".to_string());
            }
            row_sources.push(Some(old));
        } else {
            row_sources.push(None);
        }
    }
    Ok(row_sources)
}

struct PendingDb(std::path::PathBuf);

impl Drop for PendingDb {
    fn drop(&mut self) {
        if let Err(err) = fs::remove_file(&self.0) {
            eprintln!("remove temporary DB {}: {err}", self.0.display());
        }
    }
}

fn create_pending_db(path: &Path) -> Result<(File, PendingDb), String> {
    // A unique sibling keeps publication on one filesystem. Never reuse or
    // remove another writer's staging file, including after PID reuse.
    for attempt in 0..128 {
        let tmp = path.with_file_name(format!(".local-query-{}-{attempt}.tmp", process::id()));
        if tmp == path {
            continue;
        }
        match File::create_new(&tmp) {
            Ok(file) => return Ok((file, PendingDb(tmp))),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("create temporary DB: {e}")),
        }
    }
    Err("could not reserve temporary DB".into())
}

// Full-build spool. The caller owns both anonymous files until nativeExit.
// Only the committed prefix belongs to this build, even after an append retry.
fn convert_spool(dir: &Path, committed: u64, prefix: &str) -> io::Result<()> {
    let spool = File::open("/proc/self/fd/3")?;
    let size = spool.metadata()?.len();
    let mut records = Vec::new();
    File::open("/proc/self/fd/4")?.take(committed).read_to_end(&mut records)?;
    let invalid = || io::Error::other("invalid native staging record");
    if records.len() as u64 != committed { return Err(invalid()); }
    let mut input = records.as_slice();
    let mut rows = std::collections::BTreeMap::new();
    while !input.is_empty() {
        let h = input.split_off(..24).ok_or_else(invalid)?;
        let word = |at: usize| u32::from_le_bytes(h[at..at+4].try_into().unwrap()) as usize;
        let start = u64::from_le_bytes(h[..8].try_into().unwrap());
        let doc = word(8);
        let terms = word(12);
        let key = input.split_off(..word(16)).ok_or_else(invalid)?;
        let fields = input.split_off(..word(20)).ok_or_else(invalid)?;
        if key.is_empty() || key.len() % 2 != 0 || fields.is_empty()
            || start.checked_add((DIM * 4 + doc + terms) as u64).is_none_or(|end| end > size)
        { return Err(invalid()); }
        // Last committed write wins across batches.
        rows.insert(key, (start, doc, terms, fields));
    }
    let writer = |name: &str| File::create_new(dir.join(name)).map(BufWriter::new);
    let mut vectors = writer("vectors.f32")?;
    let mut terms = writer("terms.txt")?;
    let mut nav = writer("nav.tsv")?;
    let mut buf = [0; 65536];
    for (i, &(start, doc, lexical, _)) in rows.values().enumerate() {
        write!(nav, "{i:010}\t")?;
        let doc_end = DIM * 4 + doc;
        let end = doc_end + lexical;
        let mut pos = 0;
        while pos < end {
            let n = (end - pos).min(buf.len());
            spool.read_exact_at(&mut buf[..n], start + pos as u64)?;
            let a = (DIM * 4).saturating_sub(pos).min(n);
            let b = doc_end.saturating_sub(pos).min(n);
            vectors.write_all(&buf[..a])?;
            nav.write_all(&buf[a..b])?;
            terms.write_all(&buf[b..n])?;
            pos += n;
        }
        nav.write_all(b"\n")?;
        terms.write_all(b"\n")?;
    }
    write!(nav, "meta\t{prefix}")?;
    for (i, row) in rows.values().enumerate() {
        if i > 0 { nav.write_all(b",")?; }
        nav.write_all(row.3)?;
    }
    nav.write_all(b"]}\n")?;
    vectors.flush()?;
    terms.flush()?;
    nav.flush()
}

fn cmd_build(dir: &Path, db_path: &Path, source: Option<&Path>) -> Result<(), String> {
    let vec_path = dir.join("vectors.f32");
    let terms_path = dir.join("terms.txt");
    let nav_path = dir.join("nav.tsv");

    let mut fork_source = match source {
        Some(path) => {
            let mut file = File::open(path).map_err(|e| format!("open fork source: {e}"))?;
            let header = Header::read(&mut file)?;
            Some(ForkSource { file, header })
        }
        None => None,
    };

    let terms_text = fs::read_to_string(&terms_path).map_err(|e| e.to_string())?;

    let mut runs = None;
    let terms_text = match (&fork_source, terms_text.strip_prefix("!runs\n")) {
        (Some(src), Some(body)) => {
            let expanded = expand_runs(body, src.header.num_docs)?;
            runs = Some(parse_fork_row_sources(&expanded, src.header.num_docs)?);
            expanded
        }
        _ => terms_text,
    };
    let (db_file, pending) = create_pending_db(db_path)?;
    let mut out = BufWriter::with_capacity(1 << 20, db_file);
    let mut cursor: u64 = HEADER_SIZE as u64;
    out.write_all(&[0u8; HEADER_SIZE])
        .map_err(|e| format!("write header placeholder: {e}"))?;

    // 1. Vectors + precomputed inverse norms
    let vectors_offset = cursor;
    let (num_docs, inv_norms) = match fork_source.as_mut() {
        Some(src) => {
            let ordinary;
            let row_sources = match &runs {
                Some(rows) => rows,
                None => {
                    ordinary = parse_fork_row_sources(&terms_text, src.header.num_docs)?;
                    &ordinary
                }
            };
            stream_vectors_fork(&vec_path, src, row_sources, &mut out, &mut cursor)?
        }
        None => stream_vectors(&vec_path, &mut out, &mut cursor)?,
    };
    let inv_norms_offset = cursor;
    for &inv in &inv_norms {
        out.write_all(&inv.to_le_bytes())
            .map_err(|e| format!("write inv_norms: {e}"))?;
    }
    cursor += (inv_norms.len() as u64) * 4;
    drop(inv_norms);

    // 2. Lexical BM25 index + posting lists
    let lex_built = build_lex(&terms_text, fork_source.as_mut())?;
    drop(terms_text);
    if lex_built.doc_lengths.len() != num_docs as usize {
        return Err("document and vector counts differ".to_string());
    }
    let doc_lengths_offset = cursor;
    for &dl in &lex_built.doc_lengths {
        out.write_all(&dl.to_le_bytes())
            .map_err(|e| format!("write doc_lengths: {e}"))?;
    }
    cursor += (lex_built.doc_lengths.len() as u64) * 4;

    let lex_terms_offset = cursor;
    out.write_all(&lex_built.sorted_term_bytes)
        .map_err(|e| format!("write lex_terms: {e}"))?;
    cursor += lex_built.sorted_term_bytes.len() as u64;

    let lex_meta_offset = cursor;
    for &v in &lex_built.term_ends {
        out.write_all(&v.to_le_bytes())
            .map_err(|e| format!("write term_ends: {e}"))?;
    }
    for &v in &lex_built.dfs {
        out.write_all(&v.to_le_bytes())
            .map_err(|e| format!("write dfs: {e}"))?;
    }
    let postings_offset = cursor
        + (lex_built.num_terms as u64) * 4 // term_ends
        + (lex_built.num_terms as u64) * 4 // dfs
        + (lex_built.num_terms as u64) * 8 // posting_offsets
        + (lex_built.num_terms as u64) * 4; // posting_lens
    for &rel_off in &lex_built.posting_rel_offsets {
        let abs_off = postings_offset + rel_off;
        out.write_all(&abs_off.to_le_bytes())
            .map_err(|e| format!("write posting_offsets: {e}"))?;
    }
    for &len in &lex_built.posting_lens {
        out.write_all(&len.to_le_bytes())
            .map_err(|e| format!("write posting_lens: {e}"))?;
    }
    cursor = postings_offset;
    out.write_all(&lex_built.postings_blob)
        .map_err(|e| format!("write postings_blob: {e}"))?;
    cursor += lex_built.postings_blob.len() as u64;

    let num_lex_docs = lex_built.doc_lengths.len() as u32;
    let num_terms = lex_built.num_terms;
    let total_tokens = lex_built.total_tokens;
    let term_bytes_len = lex_built.sorted_term_bytes.len() as u64;
    drop(lex_built);

    // 3. Selective navigation: stream raw payloads to DB, then write compact sorted key index
    let nav_payloads_offset = cursor;
    let nav_built = stream_nav(&nav_path, runs.as_deref(), fork_source.as_mut(), &mut out, &mut cursor)?;
    let nav_index_offset = cursor;
    for &v in &nav_built.key_ends {
        out.write_all(&v.to_le_bytes())
            .map_err(|e| format!("write nav key_ends: {e}"))?;
    }
    for &v in &nav_built.payload_offsets {
        out.write_all(&v.to_le_bytes())
            .map_err(|e| format!("write nav payload_offsets: {e}"))?;
    }
    for &v in &nav_built.payload_lens {
        out.write_all(&v.to_le_bytes())
            .map_err(|e| format!("write nav payload_lens: {e}"))?;
    }
    out.write_all(&nav_built.key_bytes)
        .map_err(|e| format!("write nav key_bytes: {e}"))?;

    let header = Header {
        num_docs,
        num_lex_docs,
        dim: DIM as u32,
        num_terms,
        num_nav: nav_built.num_nav,
        total_tokens,
        term_bytes_len,
        nav_key_bytes_len: nav_built.key_bytes.len() as u64,
        vectors_offset,
        inv_norms_offset,
        doc_lengths_offset,
        lex_terms_offset,
        lex_meta_offset,
        postings_offset,
        nav_payloads_offset,
        nav_index_offset,
    };

    out.flush().map_err(|e| format!("flush DB: {e}"))?;
    let mut file = out
        .into_inner()
        .map_err(|e| format!("unwrap DB writer: {e}"))?;
    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("seek header: {e}"))?;
    file.write_all(&header.encode())
        .map_err(|e| format!("write header: {e}"))?;
    file.flush().map_err(|e| format!("flush header: {e}"))?;
    // A hard link publishes the complete inode atomically and cannot replace a winner.
    fs::hard_link(&pending.0, db_path)
        .map_err(|e| format!("create DB {}: {e}", db_path.display()))?;
    Ok(())
}

fn inverse_norm(row: &[u8]) -> f32 {
    let mut sum_sq = 0.0f64;
    for c in row.chunks_exact(4) {
        let x = f32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f64;
        sum_sq += x * x;
    }
    if sum_sq > 0.0 && sum_sq.is_finite() {
        // Saturated norms require the precise cosine path at query time.
        ((1.0 / sum_sq.sqrt()) as f32).min(f32::MAX)
    } else {
        0.0
    }
}

fn stream_vectors(
    vec_path: &Path,
    out: &mut BufWriter<File>,
    cursor: &mut u64,
) -> Result<(u32, Vec<f32>), String> {
    let mut f = File::open(vec_path).map_err(|e| format!("open {}: {e}", vec_path.display()))?;
    let meta = f
        .metadata()
        .map_err(|e| format!("stat {}: {e}", vec_path.display()))?;
    let byte_len = meta.len();
    let row_bytes = DIM * 4;
    if byte_len % (row_bytes as u64) != 0 {
        return Err(format!(
            "{} length {} not divisible by {}",
            vec_path.display(),
            byte_len,
            row_bytes
        ));
    }
    let num_docs_u64 = byte_len / (row_bytes as u64);
    let num_docs = u32::try_from(num_docs_u64).map_err(|_| "too many vectors".to_string())?;
    let mut inv_norms = Vec::with_capacity(num_docs as usize);

    let batch_rows = 1024usize;
    let mut buf = vec![0u8; batch_rows * row_bytes];
    let mut remaining = byte_len as usize;
    while remaining > 0 {
        let to_read = remaining.min(buf.len());
        f.read_exact(&mut buf[..to_read])
            .map_err(|e| format!("read {}: {e}", vec_path.display()))?;
        out.write_all(&buf[..to_read])
            .map_err(|e| format!("write vectors: {e}"))?;
        *cursor += to_read as u64;
        for row in buf[..to_read].chunks_exact(row_bytes) {
            inv_norms.push(inverse_norm(row));
        }
        remaining -= to_read;
    }
    Ok((num_docs, inv_norms))
}

fn stream_vectors_fork(
    vec_path: &Path,
    src: &mut ForkSource,
    row_sources: &[Option<u32>],
    out: &mut BufWriter<File>,
    cursor: &mut u64,
) -> Result<(u32, Vec<f32>), String> {
    let row_bytes = DIM * 4;
    let num_docs =
        u32::try_from(row_sources.len()).map_err(|_| "too many vectors".to_string())?;
    let expected_new_docs = row_sources.iter().filter(|s| s.is_none()).count() as u64;

    let mut new_vec_file =
        File::open(vec_path).map_err(|e| format!("open {}: {e}", vec_path.display()))?;
    let new_byte_len = new_vec_file
        .metadata()
        .map_err(|e| format!("stat {}: {e}", vec_path.display()))?
        .len();
    if new_byte_len != expected_new_docs * (row_bytes as u64) {
        return Err(format!(
            "{} length {} does not match {} new vectors",
            vec_path.display(),
            new_byte_len,
            expected_new_docs
        ));
    }

    src.file
        .seek(SeekFrom::Start(src.header.inv_norms_offset))
        .map_err(|e| format!("seek fork inv_norms: {e}"))?;
    let src_inv_norms = read_f32_vec_chunked(&mut src.file, src.header.num_docs as usize)?;

    let mut inv_norms = Vec::with_capacity(row_sources.len());
    let batch_rows = 1024usize;
    let mut buf = vec![0u8; batch_rows * row_bytes];

    let mut idx = 0usize;
    while idx < row_sources.len() {
        if let Some(start_old) = row_sources[idx] {
            let mut run_len = 1usize;
            while idx + run_len < row_sources.len()
                && start_old.checked_add(run_len as u32).is_some_and(|old| row_sources[idx + run_len] == Some(old))
            {
                run_len += 1;
            }
            let start_old_usize = start_old as usize;
            inv_norms.extend_from_slice(&src_inv_norms[start_old_usize..start_old_usize + run_len]);
            let mut copied_rows = 0usize;
            while copied_rows < run_len {
                let chunk_rows = (run_len - copied_rows).min(batch_rows);
                let byte_count = chunk_rows * row_bytes;
                let src_off = src.header.vectors_offset
                    + ((start_old as u64) + (copied_rows as u64)) * (row_bytes as u64);
                src.file
                    .read_exact_at(&mut buf[..byte_count], src_off)
                    .map_err(|e| format!("read fork vectors: {e}"))?;
                out.write_all(&buf[..byte_count])
                    .map_err(|e| format!("write fork vectors: {e}"))?;
                *cursor += byte_count as u64;
                copied_rows += chunk_rows;
            }
            idx += run_len;
        } else {
            let mut run_len = 1usize;
            while idx + run_len < row_sources.len() && row_sources[idx + run_len].is_none() {
                run_len += 1;
            }
            let mut copied_rows = 0usize;
            while copied_rows < run_len {
                let chunk_rows = (run_len - copied_rows).min(batch_rows);
                let byte_count = chunk_rows * row_bytes;
                new_vec_file
                    .read_exact(&mut buf[..byte_count])
                    .map_err(|e| format!("read {}: {e}", vec_path.display()))?;
                out.write_all(&buf[..byte_count])
                    .map_err(|e| format!("write vectors: {e}"))?;
                *cursor += byte_count as u64;
                for row in buf[..byte_count].chunks_exact(row_bytes) {
                    inv_norms.push(inverse_norm(row));
                }
                copied_rows += chunk_rows;
            }
            idx += run_len;
        }
    }
    Ok((num_docs, inv_norms))
}

struct LexBuilt {
    doc_lengths: Vec<u32>,
    total_tokens: u64,
    num_terms: u32,
    sorted_term_bytes: Vec<u8>,
    term_ends: Vec<u32>,
    dfs: Vec<u32>,
    posting_rel_offsets: Vec<u64>,
    posting_lens: Vec<u32>,
    postings_blob: Vec<u8>,
}

fn validate_ends(ends: &[u32], bytes: usize) -> Result<(), String> {
    if ends.last().copied().unwrap_or(0) as usize != bytes
        || ends.windows(2).any(|w| w[0] > w[1])
    {
        return Err("invalid key boundaries".into());
    }
    Ok(())
}

fn validate_postings(h: &Header, dfs: &[u32], offsets: &[u64], lens: &[u32]) -> Result<(), String> {
    let mut next = h.postings_offset;
    for ((&df, &off), &len) in dfs.iter().zip(offsets).zip(lens) {
        // Each posting is two u32 varints, each between one and five bytes.
        if off != next || df == 0 || df > h.num_lex_docs
            || !(2 * u64::from(df)..=10 * u64::from(df)).contains(&u64::from(len))
            || u64::from(len) > h.nav_payloads_offset - next
        {
            return Err("invalid posting bounds".into());
        }
        next += u64::from(len);
    }
    if next != h.nav_payloads_offset {
        return Err("incomplete posting index".into());
    }
    Ok(())
}

/// Postings in arrival order, one column per field. Grouping them by term at the
/// end avoids growing a separate list for every distinct term.
#[derive(Default)]
struct PostingColumns<'a> {
    ids: HashMap<&'a str, u32>,
    terms: Vec<TermColumn<'a>>,
    term_ids: Vec<u32>,
    docs: Vec<u32>,
    tfs: Vec<u32>,
}

struct TermColumn<'a> {
    text: &'a str,
    df: u32,
    last_doc: u32,
    last_posting: u32,
}

impl<'a> PostingColumns<'a> {
    fn term(&mut self, text: &'a str) -> Result<u32, String> {
        if let Some(&id) = self.ids.get(text) {
            return Ok(id);
        }
        let id = u32::try_from(self.terms.len()).map_err(|_| "too many terms")?;
        self.ids.insert(text, id);
        self.terms.push(TermColumn { text, df: 0, last_doc: 0, last_posting: 0 });
        Ok(id)
    }

    /// One more occurrence of the term in the document being read.
    fn count(&mut self, term: u32, doc: u32) -> Result<(), String> {
        let entry = &self.terms[term as usize];
        if entry.df > 0 && entry.last_doc == doc {
            self.tfs[entry.last_posting as usize] += 1;
            return Ok(());
        }
        self.push(term, doc, 1)
    }

    fn push(&mut self, term: u32, doc: u32, tf: u32) -> Result<(), String> {
        let posting = u32::try_from(self.docs.len()).map_err(|_| "too many postings")?;
        let entry = &mut self.terms[term as usize];
        entry.df += 1;
        entry.last_doc = doc;
        entry.last_posting = posting;
        self.term_ids.push(term);
        self.docs.push(doc);
        self.tfs.push(tf);
        Ok(())
    }

    fn finish(self, doc_lengths: Vec<u32>, total_tokens: u64) -> Result<LexBuilt, String> {
        let Self { ids, terms, term_ids, docs, tfs } = self;
        drop(ids);
        // Counting sort by term. It is stable, so arrival order survives in each list.
        let mut ends = Vec::with_capacity(terms.len());
        let mut start = 0u32;
        for term in &terms {
            ends.push(start);
            start += term.df;
        }
        let mut grouped = vec![0u32; docs.len()];
        for (posting, &term) in term_ids.iter().enumerate() {
            let end = &mut ends[term as usize];
            grouped[*end as usize] = posting as u32;
            *end += 1;
        }
        drop(term_ids);
        let num_terms = terms.len();
        let mut order: Vec<u32> = (0..num_terms as u32).collect();
        order.sort_unstable_by_key(|&term| terms[term as usize].text);
        let mut sorted_term_bytes = Vec::new();
        let mut term_ends = Vec::with_capacity(num_terms);
        let mut dfs = Vec::with_capacity(num_terms);
        let mut postings_blob = Vec::new();
        let mut posting_rel_offsets = Vec::with_capacity(num_terms);
        let mut posting_lens = Vec::with_capacity(num_terms);
        for id in order {
            let term = &terms[id as usize];
            sorted_term_bytes.extend_from_slice(term.text.as_bytes());
            term_ends.push(
                u32::try_from(sorted_term_bytes.len()).map_err(|_| "dictionary exceeds 4 GiB")?,
            );
            dfs.push(term.df);
            let end = ends[id as usize] as usize;
            let list = &mut grouped[end - term.df as usize..end];
            // A fork appends the parent's postings after the new rows, under new ordinals.
            if list.windows(2).any(|w| docs[w[0] as usize] > docs[w[1] as usize]) {
                list.sort_unstable_by_key(|&posting| docs[posting as usize]);
            }
            let rel_off = postings_blob.len() as u64;
            let mut prev_doc = 0u32;
            for &posting in list.iter() {
                let doc = docs[posting as usize];
                encode_varint(doc - prev_doc, &mut postings_blob);
                encode_varint(tfs[posting as usize], &mut postings_blob);
                prev_doc = doc;
            }
            let byte_len = u32::try_from(postings_blob.len() as u64 - rel_off)
                .map_err(|_| "single posting list exceeds 4 GiB".to_string())?;
            posting_rel_offsets.push(rel_off);
            posting_lens.push(byte_len);
        }
        Ok(LexBuilt {
            doc_lengths,
            total_tokens,
            num_terms: num_terms as u32,
            sorted_term_bytes,
            term_ends,
            dfs,
            posting_rel_offsets,
            posting_lens,
            postings_blob,
        })
    }
}

fn build_lex(text: &str, source: Option<&mut ForkSource>) -> Result<LexBuilt, String> {
    let dictionary;
    let mut columns = PostingColumns::default();
    let mut doc_lengths = Vec::new();
    let mut retained = Vec::new();
    for (doc, line) in text.lines().enumerate() {
        let id = u32::try_from(doc).map_err(|_| "too many documents")?;
        // The writer emits only alphanumeric tokens. In fork mode @N selects
        // the original ordinal for an unchanged row without repeating its text.
        if source.is_some() {
            if let Some(previous) = line.strip_prefix('@') {
                let old = previous.parse::<usize>().map_err(|_| "invalid fork ordinal")?;
                retained.push((old, id));
                doc_lengths.push(0);
                continue;
            }
        }
        let mut length = 0;
        for term in line.split_whitespace() {
            let term = columns.term(term)?;
            columns.count(term, id)?;
            length += 1;
        }
        doc_lengths.push(length);
    }
    // Read the parent's dictionary and postings only. Reassign ordinals before
    // recomputing corpus statistics so a delta has the same bytes as a rebuild.
    if let Some(src) = source {
        let header = &src.header;
        let mut remap = vec![None; header.num_lex_docs as usize];
        for (old, id) in retained {
            if remap.get_mut(old).ok_or("fork ordinal out of range")?.replace(id).is_some() {
                return Err("duplicate fork ordinal".into());
            }
        }
        let mut bytes = vec![0u8; header.term_bytes_len as usize];
        src.file.seek(SeekFrom::Start(header.lex_terms_offset)).map_err(|e| e.to_string())?;
        src.file.read_exact(&mut bytes).map_err(|e| e.to_string())?;
        dictionary = String::from_utf8(bytes).map_err(|e| e.to_string())?;
        let n = header.num_terms as usize;
        columns.ids.reserve(n);
        let ends = read_u32_vec(&mut src.file, n)?;
        let dfs = read_u32_vec(&mut src.file, n)?;
        let offsets = read_u64_vec(&mut src.file, n)?;
        let lens = read_u32_vec(&mut src.file, n)?;
        validate_ends(&ends, dictionary.len())?;
        validate_postings(header, &dfs, &offsets, &lens)?;
        drop(offsets);
        let mut reader = BufReader::with_capacity(1 << 20, &src.file);
        let mut postings = Vec::new();
        let mut start = 0;
        for ((end, df), len) in ends.into_iter().zip(dfs).zip(lens) {
            postings.resize(len as usize, 0);
            reader.read_exact(&mut postings).map_err(|e| e.to_string())?;
            let mut pos = 0;
            let term = dictionary.get(start..end as usize).ok_or("invalid term boundary")?;
            start = end as usize;
            let mut old = 0;
            let mut known = None;
            for _ in 0..df {
                let (doc, tf) = decode_posting(&postings, &mut pos, old, header.num_lex_docs)?;
                old = doc;
                if let Some(id) = remap[old as usize] {
                    let length: &mut u32 = &mut doc_lengths[id as usize];
                    *length = length.checked_add(tf).ok_or("document length overflow")?;
                    let term = match known {
                        Some(term) => term,
                        None => *known.insert(columns.term(term)?),
                    };
                    columns.push(term, id, tf)?;
                }
            }
            if pos != postings.len() {
                return Err("trailing posting bytes".into());
            }
        }
    }
    let total_tokens = doc_lengths.iter().map(|&n| n as u64).sum();
    columns.finish(doc_lengths, total_tokens)
}

struct NavBuilt {
    num_nav: u32,
    key_bytes: Vec<u8>,
    key_ends: Vec<u32>,
    payload_offsets: Vec<u64>,
    payload_lens: Vec<u32>,
}

struct NavPayloads {
    offsets: Vec<u64>,
    lens: Vec<u32>,
    start: u64,
    end: u64,
}

impl NavPayloads {
    fn read(file: &mut File, header: &Header) -> Result<Self, String> {
        let n = header.num_nav as usize;
        Ok(Self {
            offsets: read_u64_vec(file, n)?,
            lens: read_u32_vec(file, n)?,
            start: header.nav_payloads_offset,
            end: header.nav_index_offset,
        })
    }

    fn get(&self, ordinal: usize) -> Result<(u64, u32), String> {
        let &off = self.offsets.get(ordinal).ok_or("nav ordinal out of range")?;
        let len = self.lens[ordinal];
        if off < self.start || off > self.end || u64::from(len) > self.end - off {
            return Err("invalid nav payload bounds".into());
        }
        Ok((off, len))
    }
}

// Parent metadata has already been decoded and verified by openArtifact. Copy
// its exact serialized fields; a quote within a JSON string is always escaped.
/// Byte ranges of the objects in the top-level `fields` array. Follows JSON
/// strings and nesting, so neither key order nor field values can move a boundary.
fn field_objects(json: &[u8]) -> Result<Vec<std::ops::Range<usize>>, String> {
    std::str::from_utf8(json).map_err(|_| "invalid parent metadata")?;
    let mut stack = Vec::new();
    let mut key: &[u8] = b"";
    let mut in_fields = false;
    let mut found = false;
    let mut start = 0;
    let mut objects = Vec::new();
    let mut i = 0;
    while i < json.len() {
        if in_fields && stack == *b"{[" && !matches!(json[i], b'{' | b']' | b',' | b' ' | b'\n' | b'\r' | b'\t') {
            return Err("invalid parent fields".into());
        }
        match json[i] {
            b'"' => {
                let from = i + 1;
                i = from;
                while *json.get(i).ok_or("truncated parent metadata")? != b'"' {
                    i += if json[i] == b'\\' { 2 } else { 1 };
                }
                if stack == *b"{" && json.get(i + 1) == Some(&b':') { key = &json[from..i]; }
            }
            open @ (b'{' | b'[') => {
                if stack == *b"{" && open == b'[' && key == b"fields" {
                    if found { return Err("duplicate parent fields".into()); }
                    in_fields = true;
                    found = true;
                }
                if in_fields && stack == *b"{[" { start = i; }
                stack.push(open);
            }
            close @ (b'}' | b']') => {
                if stack.pop() != Some(if close == b'}' { b'{' } else { b'[' }) {
                    return Err("unbalanced parent metadata".into());
                }
                if in_fields && stack == *b"{[" { objects.push(start..i + 1); }
                if stack == *b"{" { in_fields = false; }
            }
            _ => {}
        }
        i += 1;
    }
    if !stack.is_empty() || !found { return Err("invalid parent fields".into()); }
    Ok(objects)
}

fn fork_metadata(
    src: &ForkSource, index: &NavPayloads, rows: &[Option<u32>],
    reader: &mut impl BufRead, line: &mut Vec<u8>,
) -> Result<(), String> {
    if !line.ends_with(b"\"fields\":[\n") { return Err("invalid fork metadata prefix".into()); }
    line.pop();
    let count = src.header.num_docs as usize;
    let (off, len) = index.get(count)?;
    let mut bytes = vec![0; len as usize];
    src.file.read_exact_at(&mut bytes, off).map_err(|e| e.to_string())?;
    let fields = field_objects(&bytes)?;
    if fields.len() != count { return Err("invalid parent field count".into()); }
    for (i, row) in rows.iter().enumerate() {
        if i > 0 { line.push(b','); }
        if let Some(id) = row {
            line.extend_from_slice(&bytes[fields[*id as usize].clone()]);
        } else {
            if reader.read_until(b'\n', line).map_err(|e| e.to_string())? == 0
                || line.pop() != Some(b'\n') { return Err("missing fresh fork field".into()); }
        }
    }
    line.extend_from_slice(b"]}");
    Ok(())
}

fn stream_nav(
    nav_path: &Path,
    runs: Option<&[Option<u32>]>,
    mut source: Option<&mut ForkSource>,
    out: &mut BufWriter<File>,
    cursor: &mut u64,
) -> Result<NavBuilt, String> {
    let f = File::open(nav_path).map_err(|e| format!("open {}: {e}", nav_path.display()))?;
    let mut reader = BufReader::with_capacity(1 << 20, f);

    let mut fork_nav = None;

    let mut key_bytes = Vec::new();
    let mut key_ends = Vec::new();
    let mut payload_offsets = Vec::new();
    let mut payload_lens = Vec::new();
    let mut prev_start = 0usize;
    let mut has_prev = false;

    const COPY_BUF_MAX: usize = 1 << 20;
    let mut copy_buf = Vec::new();
    let mut pending_copy: Option<(u64, usize)> = None;

    let flush_pending = |pending: &mut Option<(u64, usize)>,
                         src_file: &File,
                         buf: &mut [u8],
                         out: &mut BufWriter<File>|
     -> Result<(), String> {
        if let Some((mut src_off, mut remaining)) = pending.take() {
            while remaining > 0 {
                let chunk = remaining.min(buf.len());
                src_file
                    .read_exact_at(&mut buf[..chunk], src_off)
                    .map_err(|e| format!("read fork nav payload: {e}"))?;
                out.write_all(&buf[..chunk])
                    .map_err(|e| format!("write fork nav payload: {e}"))?;
                src_off += chunk as u64;
                remaining -= chunk;
            }
        }
        Ok(())
    };

    let mut line_buf = Vec::with_capacity(4096);
    loop {
        line_buf.clear();
        let ordinal = key_ends.len();
        if let Some(Some(old)) = runs.and_then(|rows| rows.get(ordinal)) {
            write!(line_buf, "{ordinal:010}\t@{old}").unwrap();
        } else if reader.read_until(b'\n', &mut line_buf).map_err(|e| e.to_string())? == 0 {
            if runs.is_some_and(|rows| ordinal != rows.len() + 1) {
                return Err("incomplete fork navigation".into());
            }
            break;
        }
        if let Some(src) = source.as_deref_mut() {
            if fork_nav.is_none() && (runs.is_some() || line_buf.windows(2).any(|p| p == b"\t@")) {
                let start = src.header.nav_index_offset.checked_add(u64::from(src.header.num_nav) * 4)
                    .ok_or("invalid fork nav index offset")?;
                src.file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
                copy_buf.resize(COPY_BUF_MAX, 0);
                fork_nav = Some(NavPayloads::read(&mut src.file, &src.header)?);
            }
            if let Some(rows) = runs {
                if ordinal == rows.len() {
                    fork_metadata(src, fork_nav.as_ref().unwrap(), rows, &mut reader, &mut line_buf)?;
                }
            }
        }
        let mut line = line_buf.as_slice();
        if let Some(stripped) = line.strip_suffix(b"\n") {
            line = stripped;
        }
        if let Some(stripped) = line.strip_suffix(b"\r") {
            line = stripped;
        }
        let tab_pos = line
            .iter()
            .position(|&b| b == b'\t')
            .ok_or_else(|| "nav.tsv line missing TAB".to_string())?;
        let key = &line[..tab_pos];
        let payload = &line[tab_pos + 1..];

        if has_prev {
            let prev_key = &key_bytes[prev_start..];
            if key <= prev_key {
                return Err("nav.tsv keys must be strictly sorted and unique".to_string());
            }
        }
        prev_start = key_bytes.len();
        has_prev = true;

        key_bytes.extend_from_slice(key);
        let key_end =
            u32::try_from(key_bytes.len()).map_err(|_| "nav keys exceed 4 GiB".to_string())?;
        key_ends.push(key_end);

        // In fork mode @<ordinal> is reserved. Fresh nav payloads are JSON objects.
        if let (Some(src), Some(rest)) = (source.as_deref_mut(), payload.strip_prefix(b"@"))
        {
            let old = std::str::from_utf8(rest)
                .map_err(|_| "invalid fork nav ordinal".to_string())?
                .parse::<usize>()
                .map_err(|_| "invalid fork nav ordinal".to_string())?;
            let index = fork_nav.as_ref().ok_or("missing fork index")?;
            let (src_off, plen) = index.get(old).map_err(|e| format!("fork {e}"))?;
            let plen_usize = plen as usize;
            payload_offsets.push(*cursor);
            payload_lens.push(plen);
            *cursor += plen as u64;

            if let Some((pend_off, pend_len)) = pending_copy {
                if pend_off + (pend_len as u64) == src_off && pend_len + plen_usize <= COPY_BUF_MAX {
                    pending_copy = Some((pend_off, pend_len + plen_usize));
                    continue;
                }
                flush_pending(&mut pending_copy, &src.file, &mut copy_buf, out)?;
            }
            if plen_usize > 0 {
                pending_copy = Some((src_off, plen_usize));
            }
            continue;
        }

        if let Some(src) = source.as_deref() {
            flush_pending(&mut pending_copy, &src.file, &mut copy_buf, out)?;
        }

        let plen =
            u32::try_from(payload.len()).map_err(|_| "nav payload exceeds 4 GiB".to_string())?;
        payload_offsets.push(*cursor);
        payload_lens.push(plen);

        out.write_all(payload)
            .map_err(|e| format!("write nav payload: {e}"))?;
        *cursor += payload.len() as u64;
    }

    if let Some(src) = source.as_deref() {
        flush_pending(&mut pending_copy, &src.file, &mut copy_buf, out)?;
    }

    let num_nav = u32::try_from(key_ends.len()).map_err(|_| "too many nav keys".to_string())?;
    Ok(NavBuilt {
        num_nav,
        key_bytes,
        key_ends,
        payload_offsets,
        payload_lens,
    })
}

#[inline]
fn encode_varint(mut v: u32, out: &mut Vec<u8>) {
    while v >= 0x80 {
        out.push(((v & 0x7f) as u8) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

#[inline]
fn decode_posting(buf: &[u8], pos: &mut usize, prev: u32, docs: u32) -> Result<(u32, u32), String> {
    let first = *pos == 0;
    let delta = decode_varint(buf, pos)?;
    let tf = decode_varint(buf, pos)?;
    let doc = prev.checked_add(delta).ok_or("posting ordinal overflow")?;
    if doc >= docs || (!first && delta == 0) || tf == 0 {
        return Err("invalid posting".into());
    }
    Ok((doc, tf))
}

#[inline]
fn decode_varint(buf: &[u8], pos: &mut usize) -> Result<u32, String> {
    let mut shift = 0u32;
    let mut val = 0u32;
    loop {
        if *pos >= buf.len() {
            return Err("truncated varint".to_string());
        }
        let b = buf[*pos];
        *pos += 1;
        if shift == 28 && b > 15 {
            return Err("varint overflow".into());
        }
        val |= ((b & 0x7f) as u32) << shift;
        if b < 0x80 {
            return Ok(val);
        }
        shift += 7;
    }
}

#[inline]
fn fnv1a32(bytes: &[u8]) -> u32 {
    let mut h = FNV_OFFSET;
    for &b in bytes {
        h ^= b as u32;
        h = h.wrapping_mul(FNV_PRIME);
    }
    h
}

// ============================================================================
// Run Pipeline
// ============================================================================

struct Db {
    file: File,
    num_docs: usize,
    num_lex_docs: usize,
    vectors: Vec<f32>,
    inv_norms: Vec<f32>,
    // Lexical metadata (postings stay on disk and are selectively read per query)
    doc_norms: Vec<f32>,
    lex_term_bytes: Vec<u8>,
    lex_term_ends: Vec<u32>,
    lex_dfs: Vec<u32>,
    lex_posting_offsets: Vec<u64>,
    lex_posting_lens: Vec<u32>,
    // Selective navigation index (payloads stay on disk and are selectively read per key)
    nav_key_bytes: Vec<u8>,
    nav_key_ends: Vec<u32>,
    nav_payloads: NavPayloads,
}

impl Db {
    fn open(path: &Path) -> Result<Self, String> {
        let mut file = File::open(path).map_err(|e| format!("open DB {}: {e}", path.display()))?;
        let hdr = Header::read(&mut file)?;
        let num_docs = hdr.num_docs as usize;
        let num_lex_docs = hdr.num_lex_docs as usize;
        let num_terms = hdr.num_terms as usize;
        let num_nav = hdr.num_nav as usize;

        // Read dense vectors in chunks to avoid 2x peak memory
        file.seek(SeekFrom::Start(hdr.vectors_offset))
            .map_err(|e| format!("seek vectors: {e}"))?;
        let vectors = read_f32_vec_chunked(&mut file, num_docs * DIM)?;

        file.seek(SeekFrom::Start(hdr.inv_norms_offset))
            .map_err(|e| format!("seek inv_norms: {e}"))?;
        let inv_norms = read_f32_vec_chunked(&mut file, num_docs)?;

        file.seek(SeekFrom::Start(hdr.doc_lengths_offset))
            .map_err(|e| format!("seek doc_lengths: {e}"))?;
        let doc_lengths = read_u32_vec(&mut file, num_lex_docs)?;
        let avgdl = if num_lex_docs == 0 || hdr.total_tokens == 0 {
            1.0
        } else {
            hdr.total_tokens as f64 / num_lex_docs as f64
        };
        let mut doc_norms = Vec::with_capacity(num_lex_docs);
        for &dl in &doc_lengths {
            let norm = BM25_K1 * (1.0 - BM25_B + BM25_B * (dl as f64 / avgdl));
            doc_norms.push(norm as f32);
        }

        file.seek(SeekFrom::Start(hdr.lex_terms_offset))
            .map_err(|e| format!("seek lex_terms: {e}"))?;
        let mut lex_term_bytes = vec![0u8; hdr.term_bytes_len as usize];
        file.read_exact(&mut lex_term_bytes)
            .map_err(|e| format!("read lex_terms: {e}"))?;

        file.seek(SeekFrom::Start(hdr.lex_meta_offset))
            .map_err(|e| format!("seek lex_meta: {e}"))?;
        let lex_term_ends = read_u32_vec(&mut file, num_terms)?;
        let lex_dfs = read_u32_vec(&mut file, num_terms)?;
        let lex_posting_offsets = read_u64_vec(&mut file, num_terms)?;
        let lex_posting_lens = read_u32_vec(&mut file, num_terms)?;
        validate_ends(&lex_term_ends, lex_term_bytes.len())?;
        validate_postings(&hdr, &lex_dfs, &lex_posting_offsets, &lex_posting_lens)?;

        file.seek(SeekFrom::Start(hdr.nav_index_offset))
            .map_err(|e| format!("seek nav_index: {e}"))?;
        let nav_key_ends = read_u32_vec(&mut file, num_nav)?;
        validate_ends(&nav_key_ends, hdr.nav_key_bytes_len as usize)?;
        let nav_payloads = NavPayloads::read(&mut file, &hdr)?;
        let mut nav_key_bytes = vec![0u8; hdr.nav_key_bytes_len as usize];
        file.read_exact(&mut nav_key_bytes)
            .map_err(|e| format!("read nav_key_bytes: {e}"))?;

        Ok(Self {
            file,
            num_docs,
            num_lex_docs,
            vectors,
            inv_norms,
            doc_norms,
            lex_term_bytes,
            lex_term_ends,
            lex_dfs,
            lex_posting_offsets,
            lex_posting_lens,
            nav_key_bytes,
            nav_key_ends,
            nav_payloads,
        })
    }
}

fn read_f32_vec_chunked(file: &mut File, count: usize) -> Result<Vec<f32>, String> {
    let mut out = Vec::with_capacity(count);
    let mut buf = vec![0u8; (65536).min(count.max(1)) * 4];
    let mut rem = count;
    while rem > 0 {
        let chunk_elems = rem.min(buf.len() / 4);
        let byte_slice = &mut buf[..chunk_elems * 4];
        file.read_exact(byte_slice)
            .map_err(|e| format!("read f32 chunk: {e}"))?;
        for c in byte_slice.chunks_exact(4) {
            out.push(f32::from_le_bytes([c[0], c[1], c[2], c[3]]));
        }
        rem -= chunk_elems;
    }
    Ok(out)
}

fn read_u32_vec(file: &mut File, count: usize) -> Result<Vec<u32>, String> {
    let mut buf = vec![0u8; count * 4];
    file.read_exact(&mut buf)
        .map_err(|e| format!("read u32 vec: {e}"))?;
    let mut out = Vec::with_capacity(count);
    for c in buf.chunks_exact(4) {
        out.push(u32::from_le_bytes([c[0], c[1], c[2], c[3]]));
    }
    Ok(out)
}

fn read_u64_vec(file: &mut File, count: usize) -> Result<Vec<u64>, String> {
    let mut buf = vec![0u8; count * 8];
    file.read_exact(&mut buf)
        .map_err(|e| format!("read u64 vec: {e}"))?;
    let mut out = Vec::with_capacity(count);
    for c in buf.chunks_exact(8) {
        out.push(u64::from_le_bytes([
            c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7],
        ]));
    }
    Ok(out)
}

#[derive(Copy, Clone)]
struct HeapHit {
    ord: u32,
    score: f64,
}

// BinaryHeap is a max-heap; we order the WORST hit as the largest so peek() gives the eviction candidate.
impl PartialEq for HeapHit {
    fn eq(&self, other: &Self) -> bool {
        self.ord == other.ord && self.score.to_bits() == other.score.to_bits()
    }
}
impl Eq for HeapHit {}

impl PartialOrd for HeapHit {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for HeapHit {
    fn cmp(&self, other: &Self) -> Ordering {
        // Worse score (smaller) is "Greater" in the max-heap; on tie, larger ordinal is "Greater".
        match other.score.total_cmp(&self.score) {
            Ordering::Equal => self.ord.cmp(&other.ord),
            ord => ord,
        }
    }
}

#[inline]
fn clean_score(s: f64) -> f64 {
    if !s.is_finite() {
        f64::NEG_INFINITY
    } else if s == 0.0 {
        0.0
    } else {
        s
    }
}

#[inline]
fn push_top_k(heap: &mut BinaryHeap<HeapHit>, after: Option<HeapHit>, ord: u32, score: f64, k: usize) {
    let score = clean_score(score);
    let cand = HeapHit { ord, score };
    if after.is_some_and(|cursor| cand <= cursor) {
        return;
    }
    if heap.len() < k {
        heap.push(cand);
    } else if let Some(mut worst) = heap.peek_mut() {
        // cand is strictly better than worst iff cand < worst in HeapHit's reversed Ord.
        if cand < *worst {
            *worst = cand;
        }
    }
}

fn drain_sorted_hits(heap: &mut BinaryHeap<HeapHit>, out: &mut Vec<(u32, f64)>) {
    out.clear();
    out.extend(heap.drain().map(|h| (h.ord, h.score)));
    out.sort_unstable_by(|a, b| match b.1.total_cmp(&a.1) {
        Ordering::Equal => a.0.cmp(&b.0),
        ord => ord,
    });
}

#[inline]
fn find_entry(bytes: &[u8], ends: &[u32], needle: &[u8]) -> Option<usize> {
    let mut lo = 0usize;
    let mut hi = ends.len();
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let start = if mid == 0 { 0 } else { ends[mid - 1] as usize };
        let end = ends[mid] as usize;
        match bytes[start..end].cmp(needle) {
            Ordering::Less => lo = mid + 1,
            Ordering::Greater => hi = mid,
            Ordering::Equal => return Some(mid),
        }
    }
    None
}

#[inline]
fn dot256(a: &[f32; DIM], b: &[f32; DIM]) -> f32 {
    let mut s0 = 0.0f32;
    let mut s1 = 0.0f32;
    let mut s2 = 0.0f32;
    let mut s3 = 0.0f32;
    let mut s4 = 0.0f32;
    let mut s5 = 0.0f32;
    let mut s6 = 0.0f32;
    let mut s7 = 0.0f32;
    let mut i = 0;
    while i < DIM {
        s0 += a[i] * b[i];
        s1 += a[i + 1] * b[i + 1];
        s2 += a[i + 2] * b[i + 2];
        s3 += a[i + 3] * b[i + 3];
        s4 += a[i + 4] * b[i + 4];
        s5 += a[i + 5] * b[i + 5];
        s6 += a[i + 6] * b[i + 6];
        s7 += a[i + 7] * b[i + 7];
        i += 8;
    }
    ((s0 + s1) + (s2 + s3)) + ((s4 + s5) + (s6 + s7))
}

struct QueryInputs {
    dense_queries: Vec<f32>,
    num_dense: usize,
    lex_lines: Vec<String>,
    nav_keys: Vec<String>,
}

fn load_inputs(dir: &Path) -> Result<QueryInputs, String> {
    let qvec_path = dir.join("queries.f32");
    let qvec_bytes =
        fs::read(&qvec_path).map_err(|e| format!("read {}: {e}", qvec_path.display()))?;
    let row_bytes = DIM * 4;
    if qvec_bytes.len() % row_bytes != 0 {
        return Err(format!(
            "{} length {} not divisible by {}",
            qvec_path.display(),
            qvec_bytes.len(),
            row_bytes
        ));
    }
    let num_dense = qvec_bytes.len() / row_bytes;
    let mut dense_queries = Vec::with_capacity(num_dense * DIM);
    for c in qvec_bytes.chunks_exact(4) {
        dense_queries.push(f32::from_le_bytes([c[0], c[1], c[2], c[3]]));
    }

    let qtxt_path = dir.join("queries.txt");
    let qtxt =
        fs::read_to_string(&qtxt_path).map_err(|e| format!("read {}: {e}", qtxt_path.display()))?;
    let lex_lines: Vec<String> = qtxt.lines().map(ToString::to_string).collect();

    let keys_path = dir.join("keys.txt");
    let keys_txt =
        fs::read_to_string(&keys_path).map_err(|e| format!("read {}: {e}", keys_path.display()))?;
    let nav_keys: Vec<String> = keys_txt.lines().map(ToString::to_string).collect();

    Ok(QueryInputs {
        dense_queries,
        num_dense,
        lex_lines,
        nav_keys,
    })
}

struct Scratch {
    heap: BinaryHeap<HeapHit>,
    hits: Vec<(u32, f64)>,
    after: Option<HeapHit>,
    matched: Vec<usize>,
    bm25_scores: Vec<f64>,
    bm25_stamps: Vec<u32>,
    bm25_stamp: u32,
    bm25_touched: Vec<u32>,
    q_tokens: Vec<String>,
    q_unique: Vec<(usize, u32)>,
    io_buf: Vec<u8>,
    out_buf: Vec<u8>,
}

impl Scratch {
    fn new(num_lex_docs: usize) -> Self {
        Self {
            heap: BinaryHeap::with_capacity(TOP_K + 1),
            hits: Vec::with_capacity(TOP_K),
            after: None,
            matched: vec![0; num_lex_docs],
            bm25_scores: vec![0.0f64; num_lex_docs],
            bm25_stamps: vec![0u32; num_lex_docs],
            bm25_stamp: 0,
            bm25_touched: Vec::with_capacity(1024),
            q_tokens: Vec::with_capacity(32),
            q_unique: Vec::with_capacity(32),
            io_buf: Vec::with_capacity(65536),
            out_buf: Vec::new(),
        }
    }
}

// Old databases can contain infinite inverse norms for subnormal rows.
// Large finite rows can also overflow the f32 dot product before scaling.
#[cold]
fn precise_cosine(query: &[f32; DIM], q_inv: f64, row: &[f32; DIM]) -> f64 {
    let mut dot = 0.0;
    let mut norm_sq = 0.0;
    for (&q, &x) in query.iter().zip(row) {
        let x = f64::from(x);
        dot += f64::from(q) * x;
        norm_sq += x * x;
    }
    if norm_sq > 0.0 && norm_sq.is_finite() {
        (dot * q_inv / norm_sq.sqrt()).clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

fn eval_dense(db: &Db, query: &[f32; DIM], k: usize, scratch: &mut Scratch) {
    scratch.heap.clear();
    if db.num_docs == 0 {
        scratch.hits.clear();
        return;
    }

    let mut norm_sq = 0.0f64;
    for &x in query {
        let xd = x as f64;
        norm_sq += xd * xd;
    }
    if norm_sq == 0.0 || !norm_sq.is_finite() {
        let start = scratch.after.map_or(0, |cursor| cursor.ord as usize + 1);
        scratch.hits.clear();
        for ord in start..db.num_docs.min(start + k) {
            scratch.hits.push((ord as u32, 0.0));
        }
        return;
    }

    let q_inv = 1.0f64 / norm_sq.sqrt();
    let mut q_unit = [0.0f32; DIM];
    for d in 0..DIM {
        q_unit[d] = (query[d] as f64 * q_inv) as f32;
    }

    for (ord, row) in db.vectors.chunks_exact(DIM).enumerate() {
        let row_arr: &[f32; DIM] = row.try_into().unwrap();
        let inv = db.inv_norms[ord];
        let score = if inv == 0.0 {
            0.0f64
        } else {
            let score = dot256(&q_unit, row_arr) * inv;
            if score.is_finite() && (f32::MIN_POSITIVE..f32::MAX).contains(&inv) {
                f64::from(score)
            } else {
                precise_cosine(query, q_inv, row_arr)
            }
        };
        push_top_k(&mut scratch.heap, scratch.after, ord as u32, score, k);
    }
    drain_sorted_hits(&mut scratch.heap, &mut scratch.hits);
}

fn eval_lex(db: &Db, query_line: &str, all: bool, k: usize, scratch: &mut Scratch) -> Result<(), String> {
    scratch.heap.clear();
    scratch.hits.clear();
    if db.num_lex_docs == 0 || db.lex_term_ends.is_empty() {
        return Ok(());
    }

    scratch.q_tokens.clear();
    for tok in query_line.split(' ') {
        if !tok.is_empty() {
            scratch.q_tokens.push(tok.to_string());
        }
    }
    if scratch.q_tokens.is_empty() {
        return Ok(());
    }
    scratch.q_tokens.sort_unstable();

    scratch.q_unique.clear();
    let mut i = 0;
    while i < scratch.q_tokens.len() {
        let start = i;
        i += 1;
        while i < scratch.q_tokens.len() && scratch.q_tokens[i] == scratch.q_tokens[start] {
            i += 1;
        }
        let qtf = (i - start) as u32;
        if let Some(term_idx) = find_entry(
            &db.lex_term_bytes,
            &db.lex_term_ends,
            scratch.q_tokens[start].as_bytes(),
        ) {
            scratch.q_unique.push((term_idx, qtf));
        } else if all {
            return Ok(());
        }
    }

    if scratch.q_unique.is_empty() {
        return Ok(());
    }

    let n_docs = db.num_lex_docs as f64;
    let k1_plus_1 = BM25_K1 + 1.0;

    if scratch.q_unique.len() == 1 {
        let (term_idx, qtf) = scratch.q_unique[0];
        let df = db.lex_dfs[term_idx];
        let idf = ((n_docs - df as f64 + 0.5) / (df as f64 + 0.5) + 1.0).ln() * (qtf as f64);
        let off = db.lex_posting_offsets[term_idx];
        let len = db.lex_posting_lens[term_idx] as usize;
        if scratch.io_buf.len() < len {
            scratch.io_buf.resize(len, 0);
        }
        db.file
            .read_exact_at(&mut scratch.io_buf[..len], off)
            .map_err(|e| format!("read posting: {e}"))?;

        let mut pos = 0usize;
        let mut doc_id = 0u32;
        for _ in 0..df {
            let (doc, tf) = decode_posting(
                &scratch.io_buf[..len], &mut pos, doc_id, db.num_lex_docs as u32,
            )?;
            doc_id = doc;
            let tf = f64::from(tf);
            let score = idf * (tf * k1_plus_1) / (tf + db.doc_norms[doc_id as usize] as f64);
            push_top_k(&mut scratch.heap, scratch.after, doc_id, score, k);
        }
        if pos != len {
            return Err("trailing posting bytes".into());
        }
        drain_sorted_hits(&mut scratch.heap, &mut scratch.hits);
        return Ok(());
    }

    scratch.bm25_stamp = scratch.bm25_stamp.wrapping_add(1);
    if scratch.bm25_stamp == 0 {
        scratch.bm25_stamps.fill(0);
        scratch.bm25_stamp = 1;
    }
    let stamp = scratch.bm25_stamp;
    scratch.bm25_touched.clear();

    for &(term_idx, qtf) in &scratch.q_unique {
        let df = db.lex_dfs[term_idx];
        let idf = ((n_docs - df as f64 + 0.5) / (df as f64 + 0.5) + 1.0).ln() * (qtf as f64);
        let off = db.lex_posting_offsets[term_idx];
        let len = db.lex_posting_lens[term_idx] as usize;
        if scratch.io_buf.len() < len {
            scratch.io_buf.resize(len, 0);
        }
        db.file
            .read_exact_at(&mut scratch.io_buf[..len], off)
            .map_err(|e| format!("read posting: {e}"))?;

        let mut pos = 0usize;
        let mut doc_id = 0u32;
        for _ in 0..df {
            let (doc, tf) = decode_posting(
                &scratch.io_buf[..len], &mut pos, doc_id, db.num_lex_docs as u32,
            )?;
            doc_id = doc;
            let tf = f64::from(tf);
            let d = doc_id as usize;
            let term_score = idf * (tf * k1_plus_1) / (tf + db.doc_norms[d] as f64);
            if scratch.bm25_stamps[d] != stamp {
                scratch.bm25_stamps[d] = stamp;
                scratch.matched[d] = 1;
                scratch.bm25_scores[d] = term_score;
                scratch.bm25_touched.push(doc_id);
            } else {
                scratch.matched[d] += 1;
                scratch.bm25_scores[d] += term_score;
            }
        }
        if pos != len {
            return Err("trailing posting bytes".into());
        }
    }

    for &doc_id in &scratch.bm25_touched {
        if all && scratch.matched[doc_id as usize] != scratch.q_unique.len() {
            continue;
        }
        let score = scratch.bm25_scores[doc_id as usize];
        push_top_k(&mut scratch.heap, scratch.after, doc_id, score, k);
    }
    drain_sorted_hits(&mut scratch.heap, &mut scratch.hits);
    Ok(())
}

fn lookup_nav_payload(db: &Db, key: &[u8], io_buf: &mut Vec<u8>) -> Result<Option<usize>, String> {
    let Some(idx) = find_entry(&db.nav_key_bytes, &db.nav_key_ends, key) else {
        return Ok(None);
    };
    let (off, len) = db.nav_payloads.get(idx)?;
    let len = len as usize;
    if len == 0 {
        return Ok(Some(0));
    }
    if io_buf.len() < len {
        io_buf.resize(len, 0);
    }
    db.file
        .read_exact_at(&mut io_buf[..len], off)
        .map_err(|e| format!("read nav payload: {e}"))?;
    Ok(Some(len))
}

fn eval_nav(db: &Db, key: &str, scratch: &mut Scratch) -> Result<(usize, u32), String> {
    let Some(len) = lookup_nav_payload(db, key.as_bytes(), &mut scratch.io_buf)? else {
        return Ok((0, 0));
    };
    let hash = fnv1a32(&scratch.io_buf[..len]);
    Ok((len, hash))
}

fn cmd_run(dir: &Path, db_path: &Path) -> Result<(), String> {
    let t_open = Instant::now();
    let db = Db::open(db_path)?;
    let open_ms = t_open.elapsed().as_secs_f64() * 1000.0;

    let inputs = load_inputs(dir)?;
    let mut scratch = Scratch::new(db.num_lex_docs);

    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(1 << 16, stdout.lock());
    writeln!(out, "{{\"op\":\"open\",\"ms\":{open_ms:.6}}}").map_err(|e| format!("stdout: {e}"))?;

    for pass in 0..4 {
        for i in 0..inputs.num_dense {
            let q: &[f32; DIM] = inputs.dense_queries[i * DIM..(i + 1) * DIM]
                .try_into()
                .unwrap();
            let t0 = Instant::now();
            eval_dense(&db, q, TOP_K, &mut scratch);
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            write_hits_line(&mut out, "dense", i, pass, ms, &scratch.hits)?;
        }

        for (i, q_line) in inputs.lex_lines.iter().enumerate() {
            let t0 = Instant::now();
            eval_lex(&db, q_line, false, TOP_K, &mut scratch)?;
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            write_hits_line(&mut out, "lex", i, pass, ms, &scratch.hits)?;
        }

        for (i, key) in inputs.nav_keys.iter().enumerate() {
            let t0 = Instant::now();
            let (bytes, hash) = eval_nav(&db, key, &mut scratch)?;
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            writeln!(
                out,
                "{{\"op\":\"nav\",\"i\":{i},\"pass\":{pass},\"ms\":{ms:.6},\"bytes\":{bytes},\"hash\":{hash}}}"
            )
            .map_err(|e| format!("stdout: {e}"))?;
        }
    }

    let peak_kib = read_proc_kib("/proc/self/status", "VmHWM:");
    let pss_kib = read_proc_kib("/proc/self/smaps_rollup", "Pss:");
    writeln!(
        out,
        "{{\"op\":\"memory\",\"peakKiB\":{peak_kib},\"pssKiB\":{pss_kib}}}"
    )
    .map_err(|e| format!("stdout: {e}"))?;
    out.flush().map_err(|e| format!("flush stdout: {e}"))?;
    Ok(())
}

fn write_hits_array(out: &mut impl Write, hits: &[(u32, f64)]) -> Result<(), String> {
    out.write_all(b"[").map_err(|e| format!("stdout: {e}"))?;
    for (idx, &(ord, score)) in hits.iter().enumerate() {
        if idx > 0 {
            out.write_all(b",").map_err(|e| format!("stdout: {e}"))?;
        }
        let s = clean_score(score);
        write!(out, "[{ord},{s}]").map_err(|e| format!("stdout: {e}"))?;
    }
    out.write_all(b"]").map_err(|e| format!("stdout: {e}"))?;
    Ok(())
}

fn write_hits_line(
    out: &mut BufWriter<io::StdoutLock<'_>>,
    op: &str,
    i: usize,
    pass: usize,
    ms: f64,
    hits: &[(u32, f64)],
) -> Result<(), String> {
    write!(
        out,
        "{{\"op\":\"{op}\",\"i\":{i},\"pass\":{pass},\"ms\":{ms:.6},\"hits\":"
    )
    .map_err(|e| format!("stdout: {e}"))?;
    write_hits_array(out, hits)?;
    out.write_all(b"}\n").map_err(|e| format!("stdout: {e}"))?;
    Ok(())
}

// ============================================================================
// Serve Pipeline
// ============================================================================

fn cmd_serve(db_path: &Path) -> Result<(), String> {
    let db = Db::open(db_path)?;
    let mut scratch = Scratch::new(db.num_lex_docs);

    let stdin = io::stdin();
    let mut reader = BufReader::with_capacity(1 << 16, stdin.lock());
    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(1 << 16, stdout.lock());

    let mut line = String::new();
    loop {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("read stdin: {e}"))?;
        if n == 0 {
            break;
        }
        let req = line.strip_suffix('\n').unwrap_or(&line);
        let req = req.strip_suffix('\r').unwrap_or(req);
        handle_serve_line(&db, req, &mut scratch, &mut out)?;
    }
    Ok(())
}

fn handle_serve_line(
    db: &Db,
    req: &str,
    scratch: &mut Scratch,
    out: &mut BufWriter<io::StdoutLock<'_>>,
) -> Result<(), String> {
    if req.is_empty() {
        return Err("empty protocol request".to_string());
    }
    let mut parts = req.split('\t');
    match parts.next() {
        Some("dense") => serve_dense(db, parts, scratch, out),
        Some("lex") => serve_lex(db, parts, false, scratch, out),
        Some("all") => serve_lex(db, parts, true, scratch, out),
        Some("get") => serve_get(db, parts, scratch, out),
        Some(cmd) => Err(format!("unknown protocol command: {cmd}")),
        None => Err("empty protocol request".to_string()),
    }
}

fn parse_k(s: &str) -> Result<usize, String> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("invalid K: {s:?}"));
    }
    let k = s
        .parse::<usize>()
        .map_err(|_| format!("invalid K: {s:?}"))?;
    if !(1..=MAX_SERVE_ITEMS).contains(&k) {
        return Err(format!("K out of range 1..={MAX_SERVE_ITEMS}: {k}"));
    }
    Ok(k)
}

// A bounded page resumes strictly after the last (score, ordinal), even inside a tie.
fn parse_after<'a>(mut parts: impl Iterator<Item = &'a str>) -> Result<Option<HeapHit>, String> {
    let Some(ord) = parts.next() else { return Ok(None) };
    let ord = ord.parse().map_err(|_| "invalid cursor ordinal")?;
    let score: f64 = parts.next().ok_or("missing cursor score")?.parse().map_err(|_| "invalid cursor score")?;
    if !score.is_finite() || parts.next().is_some() {
        return Err("invalid cursor".into());
    }
    Ok(Some(HeapHit { ord, score }))
}

fn serve_dense<'a>(
    db: &Db,
    mut parts: impl Iterator<Item = &'a str>,
    scratch: &mut Scratch,
    out: &mut BufWriter<io::StdoutLock<'_>>,
) -> Result<(), String> {
    let k_str = parts
        .next()
        .ok_or_else(|| "dense request missing K".to_string())?;
    let vec_str = parts
        .next()
        .ok_or_else(|| "dense request missing vector".to_string())?;
    scratch.after = parse_after(parts)?;
    let k = parse_k(k_str)?;
    let mut query = [0.0f32; DIM];
    let mut count = 0usize;
    for tok in vec_str.split(' ') {
        if tok.is_empty() {
            continue;
        }
        if count >= DIM {
            return Err(format!("dense request expected {DIM} values, got more"));
        }
        let val = tok
            .parse::<f32>()
            .map_err(|_| format!("invalid f32 in dense request: {tok:?}"))?;
        if !val.is_finite() {
            return Err(format!("non-finite f32 in dense request: {tok:?}"));
        }
        query[count] = val;
        count += 1;
    }
    if count != DIM {
        return Err(format!("dense request expected {DIM} values, got {count}"));
    }
    eval_dense(db, &query, k, scratch);
    flush_hits_response(scratch, out)
}

fn serve_lex<'a>(
    db: &Db,
    mut parts: impl Iterator<Item = &'a str>,
    all: bool,
    scratch: &mut Scratch,
    out: &mut BufWriter<io::StdoutLock<'_>>,
) -> Result<(), String> {
    let k_str = parts
        .next()
        .ok_or_else(|| "lex request missing K".to_string())?;
    let query_line = parts
        .next()
        .ok_or_else(|| "lex request missing tokens".to_string())?;
    scratch.after = parse_after(parts)?;
    let k = parse_k(k_str)?;
    if query_line.bytes().any(|b| b.is_ascii_control()) {
        return Err("lex request contains control character".to_string());
    }
    eval_lex(db, query_line, all, k, scratch)?;
    flush_hits_response(scratch, out)
}

fn serve_get<'a>(
    db: &Db,
    parts: impl Iterator<Item = &'a str> + Clone,
    scratch: &mut Scratch,
    out: &mut BufWriter<io::StdoutLock<'_>>,
) -> Result<(), String> {
    let mut count = 0usize;
    for key in parts.clone() {
        count += 1;
        if count > MAX_SERVE_ITEMS {
            return Err(format!("get request exceeds {MAX_SERVE_ITEMS} keys"));
        }
        if key.is_empty() || !key.bytes().all(|b| b.is_ascii() && !b.is_ascii_control()) {
            return Err(format!("invalid key in get request: {key:?}"));
        }
    }
    if count == 0 {
        return Err("get request missing keys".to_string());
    }

    scratch.out_buf.clear();
    scratch.out_buf.push(b'[');
    for (idx, key) in parts.enumerate() {
        if idx > 0 {
            scratch.out_buf.push(b',');
        }
        match lookup_nav_payload(db, key.as_bytes(), &mut scratch.io_buf)? {
            None => scratch.out_buf.extend_from_slice(b"null"),
            Some(0) => return Err(format!("empty nav payload for key: {key:?}")),
            Some(len) => {
                let payload = &scratch.io_buf[..len];
                if payload
                    .iter()
                    .any(|&b| b == b'\t' || b == b'\n' || b == b'\r')
                {
                    return Err(format!(
                        "nav payload contains tab or newline for key: {key:?}"
                    ));
                }
                scratch.out_buf.extend_from_slice(payload);
            }
        }
    }
    scratch.out_buf.extend_from_slice(b"]\n");
    out.write_all(&scratch.out_buf)
        .map_err(|e| format!("stdout: {e}"))?;
    out.flush().map_err(|e| format!("flush stdout: {e}"))?;
    Ok(())
}

fn flush_hits_response(
    scratch: &mut Scratch,
    out: &mut BufWriter<io::StdoutLock<'_>>,
) -> Result<(), String> {
    scratch.out_buf.clear();
    write_hits_array(&mut scratch.out_buf, &scratch.hits)?;
    scratch.out_buf.push(b'\n');
    out.write_all(&scratch.out_buf)
        .map_err(|e| format!("stdout: {e}"))?;
    out.flush().map_err(|e| format!("flush stdout: {e}"))?;
    Ok(())
}

fn read_proc_kib(path: &str, prefix: &str) -> u64 {
    let Ok(text) = fs::read_to_string(path) else {
        return 0;
    };
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix(prefix) {
            if let Some(tok) = rest.split_whitespace().next() {
                if let Ok(val) = tok.parse::<u64>() {
                    return val;
                }
            }
        }
    }
    0
}

// ============================================================================
// Literal Scan Pipeline (serve-literal)
//
// Raw kernel-verified observations only: this side makes no policy or
// staleness decisions. Caller (JS) authorized the canonical root; every
// relative path is opened beneath it without following symlinks.
// ============================================================================

const LIT_MAX_FRAME: usize = 128 * 1024 * 1024;
const LIT_OK: u8 = 0;
const LIT_MISS: u8 = 1;
const LIT_HIT: u8 = 2;
const LIT_MISSING: u8 = 3;
const LIT_NOT_REGULAR: u8 = 4;
const LIT_SYMLINK_OR_ESCAPE: u8 = 5;
const LIT_ERROR: u8 = 6;
const LIT_TOO_LARGE: u8 = 7;
const LIT_INVALID_UTF8: u8 = 8;
const LIT_CHANGED: u8 = 9;

const LIT_O_RDONLY: i32 = 0;
// 0o4000 == 2048 on both x86_64- and aarch64-unknown-linux-musl (musl b64
// O_NONBLOCK for both architectures).
// Without it, opening a FIFO blocks until a writer appears; with it the
// open succeeds at once and fstat rejects the FIFO as not-regular.
const LIT_O_NONBLOCK: i32 = 0o4000;
// O_DIRECTORY/O_NOFOLLOW differ on aarch64: there 0o200000 is O_LARGEFILE
// and 0o400000 is O_DIRECT, so the x86_64 values must not be used.
#[cfg(target_arch = "aarch64")]
const LIT_O_DIRECTORY: i32 = 0o40000;
#[cfg(not(target_arch = "aarch64"))]
const LIT_O_DIRECTORY: i32 = 0o200000;
#[cfg(target_arch = "aarch64")]
const LIT_O_NOFOLLOW: i32 = 0o100000;
#[cfg(not(target_arch = "aarch64"))]
const LIT_O_NOFOLLOW: i32 = 0o400000;
const LIT_O_CLOEXEC: i32 = 0o2000000;
const SYS_OPENAT2: i64 = 437;
const RESOLVE_NO_MAGIC_LINKS: u64 = 0x02;
const RESOLVE_NO_SYMLINKS: u64 = 0x04;
const RESOLVE_BENEATH: u64 = 0x08;

#[repr(C)]
#[allow(dead_code)]
struct OpenHow {
    flags: u64,
    mode: u64,
    resolve: u64,
}

unsafe extern "C" {
    fn syscall(num: i64, ...) -> i64;
    fn openat(dirfd: i32, pathname: *const u8, flags: i32, ...) -> i32;
}

#[derive(Clone, Copy)]
struct LitStat {
    size: u64,
    mtime_sec: i64,
    mtime_nsec: i64,
    ctime_sec: i64,
    ctime_nsec: i64,
    dev: u64,
    ino: u64,
}

impl LitStat {
    fn from_metadata(meta: &fs::Metadata) -> Self {
        Self {
            size: meta.len(),
            mtime_sec: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
            ctime_sec: meta.ctime(),
            ctime_nsec: meta.ctime_nsec(),
            dev: meta.dev(),
            ino: meta.ino(),
        }
    }

    fn identity(&self) -> (u64, u64, u64, i64, i64, i64, i64) {
        (
            self.dev,
            self.ino,
            self.size,
            self.mtime_sec,
            self.mtime_nsec,
            self.ctime_sec,
            self.ctime_nsec,
        )
    }
}

struct LitResult {
    status: u8,
    stat: Option<LitStat>,
    bytes: Option<Vec<u8>>,
    miss_sha256: Option<[u8; 32]>,
}

impl LitResult {
    fn new(status: u8, stat: Option<LitStat>) -> Self {
        Self {
            status,
            stat,
            bytes: None,
            miss_sha256: None,
        }
    }

    fn error() -> Self {
        Self::new(LIT_ERROR, None)
    }
}

const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sha,ssse3")]
unsafe fn sha_block_x86(h: &mut [u32; 8], block: &[u8; 64]) {
    use std::arch::x86_64::*;
    // SHA256RNDS2 takes ABEF and CDGH in high-to-low lane order.
    let mut abef = _mm_set_epi32(h[0] as i32, h[1] as i32, h[4] as i32, h[5] as i32);
    let mut cdgh = _mm_set_epi32(h[2] as i32, h[3] as i32, h[6] as i32, h[7] as i32);
    let swap = _mm_setr_epi8(3,2,1,0,7,6,5,4,11,10,9,8,15,14,13,12);
    let mut w = [_mm_setzero_si128(); 4];
    for i in 0..16 {
        let j = i % 4;
        w[j] = if i < 4 {
            _mm_shuffle_epi8(_mm_loadu_si128(block.as_ptr().add(i * 16).cast()), swap)
        } else {
            let a = _mm_sha256msg1_epu32(w[j], w[(j + 1) % 4]);
            let last = w[(j + 3) % 4];
            let b = _mm_alignr_epi8::<4>(last, w[(j + 2) % 4]);
            _mm_sha256msg2_epu32(_mm_add_epi32(a, b), last)
        };
        let wk = _mm_add_epi32(w[j], _mm_loadu_si128(K.as_ptr().add(i * 4).cast()));
        cdgh = _mm_sha256rnds2_epu32(cdgh, abef, wk);
        abef = _mm_sha256rnds2_epu32(abef, cdgh, _mm_shuffle_epi32::<0x0e>(wk));
    }
    let [f,e,b,a]: [u32; 4] = std::mem::transmute(abef);
    let [hh,g,d,c]: [u32; 4] = std::mem::transmute(cdgh);
    for (word, value) in h.iter_mut().zip([a,b,c,d,e,f,g,hh]) {
        *word = word.wrapping_add(value);
    }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "sha2")]
unsafe fn sha_block_arm(h: &mut [u32; 8], block: &[u8; 64]) {
    use std::arch::aarch64::*;
    let mut a = vld1q_u32(h.as_ptr());
    let mut e = vld1q_u32(h.as_ptr().add(4));
    let mut w = [vdupq_n_u32(0); 4];
    for i in 0..16 {
        let j = i % 4;
        w[j] = if i < 4 {
            vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(block.as_ptr().add(i * 16))))
        } else {
            let t = vsha256su0q_u32(w[j], w[(j + 1) % 4]);
            vsha256su1q_u32(t, w[(j + 2) % 4], w[(j + 3) % 4])
        };
        let wk = vaddq_u32(w[j], vld1q_u32(K.as_ptr().add(i * 4)));
        let previous = a;
        a = vsha256hq_u32(a, e, wk);
        e = vsha256h2q_u32(e, previous, wk);
    }
    vst1q_u32(h.as_mut_ptr(), vaddq_u32(a, vld1q_u32(h.as_ptr())));
    vst1q_u32(h.as_mut_ptr().add(4), vaddq_u32(e, vld1q_u32(h.as_ptr().add(4))));
}

fn sha_block_portable(h: &mut [u32; 8], block: &[u8; 64]) {
let mut w = [0u32; 64];
    for i in 0..16 {
        let j = i * 4;
        w[i] = u32::from_be_bytes([block[j], block[j + 1], block[j + 2], block[j + 3]]);
    }
    for i in 16..64 {
        let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
        let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
    }
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = *h;
    for i in 0..64 {
        let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let ch = (e & f) ^ ((!e) & g);
        let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
        let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let maj = (a & b) ^ (a & c) ^ (b & c);
        let t2 = s0.wrapping_add(maj);
        hh = g;
        g = f;
        f = e;
        e = d.wrapping_add(t1);
        d = c;
        c = b;
        b = a;
        a = t1.wrapping_add(t2);
    }
    h[0] = h[0].wrapping_add(a);
    h[1] = h[1].wrapping_add(b);
    h[2] = h[2].wrapping_add(c);
    h[3] = h[3].wrapping_add(d);
    h[4] = h[4].wrapping_add(e);
    h[5] = h[5].wrapping_add(f);
    h[6] = h[6].wrapping_add(g);
    h[7] = h[7].wrapping_add(hh);
}

fn lit_sha256(data: &[u8]) -> [u8; 32] {
    #[cfg(target_arch = "x86_64")]
    if std::is_x86_feature_detected!("sha") && std::is_x86_feature_detected!("ssse3") {
        // SAFETY: checked both instruction sets above.
        return sha256(data, |h, b| unsafe { sha_block_x86(h, b) });
    }
    #[cfg(target_arch = "aarch64")]
    if std::arch::is_aarch64_feature_detected!("sha2") {
        return sha256(data, |h, b| unsafe { sha_block_arm(h, b) });
    }
    sha256(data, sha_block_portable)
}

fn sha256(data: &[u8], compress: impl Fn(&mut [u32; 8], &[u8; 64])) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut chunks = data.chunks_exact(64);
    for chunk in &mut chunks {
        let block: &[u8; 64] = chunk.try_into().unwrap();
        compress(&mut h, block);
    }
    let rem = chunks.remainder();
    let mut tail = [0u8; 128];
    tail[..rem.len()].copy_from_slice(rem);
    tail[rem.len()] = 0x80;
    let pad_len = if rem.len() < 56 { 64 } else { 128 };
    tail[pad_len - 8..pad_len].copy_from_slice(&bit_len.to_be_bytes());
    let first: &[u8; 64] = tail[..64].try_into().unwrap();
    compress(&mut h, first);
    if pad_len == 128 {
        let second: &[u8; 64] = tail[64..128].try_into().unwrap();
        compress(&mut h, second);
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

// Merge the two posting directories without decoding symbol or edge JSON.
// Maps are old/local ordinal -> published ordinal; MAX removes a replaced row.
fn query_index() -> Result<(), String> {
    let mut bytes = Vec::new();
    io::stdin().take(1 << 31).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    let mut input = LitCursor { buf: &bytes, pos: 0 };
    let idfs = input.len_bytes()?;
    let average = input.take(8)?;
    let mut out = BufWriter::new(io::stdout().lock());
    for claims in [true, false] {
        let mut entries: HashMap<&[u8], Vec<u8>> = HashMap::new();
        for _ in 0..2 {
            let symbols = input.len_bytes()?;
            let edges = input.len_bytes()?;
            let data = input.len_bytes()?;
            if data.is_empty() { continue; }
            let word = |b: &[u8], i: usize| -> Result<usize, String> {
                Ok(u32::from_le_bytes(b.get(i..i+4).ok_or("bad index offset")?.try_into().unwrap()) as usize)
            };
            let count = word(data, 0)?;
            for i in 0..count {
                let start = word(data, 4+i*4)?;
                let end = word(data, 8+i*4)?;
                let row = data.get(start..end).ok_or("bad index row")?;
                let n = word(row, 0)?;
                let key = row.get(4..4+n).ok_or("bad posting key")?;
                let term = !claims && key.starts_with(b"term:");
                let map = if !claims && (key.starts_with(b"in:") || key.starts_with(b"out:")) { edges } else { symbols };
                let payload = row.get(4+n+if term {16} else {0}..).ok_or("bad posting")?;
                let width = if term {16} else {4};
                if payload.len() % width != 0 { return Err("invalid posting size".into()); }
                let values = entries.entry(key).or_default();
                for item in payload.chunks_exact(width) {
                    let id = word(item, 0)?;
                    let next = if map.is_empty() { id } else { word(map, id*4)? };
                    if next == u32::MAX as usize { continue; }
                    values.extend_from_slice(&(next as u32).to_le_bytes());
                    values.extend_from_slice(&item[4..]);
                }
            }
        }
        entries.retain(|_, v| !v.is_empty());
        let mut rows: Vec<_> = entries.into_iter().collect();
        rows.sort_unstable_by_key(|(key, _)| *key);
        let mut ties = HashMap::new();
        if !claims && !idfs.is_empty() {
            let mut ids = Vec::new();
            for (key, values) in &rows {
                if let Some(name) = key.strip_prefix(b"id:") {
                    if values.len() != 4 { return Err("duplicate symbol id".into()); }
                    ids.push((std::str::from_utf8(name).map_err(|e| e.to_string())?, values[..4].try_into().unwrap()));
                }
            }
            ids.sort_unstable_by(|a,b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
            // Only named non-file documents participate in ranking ties.
            let docs = input.len_bytes()?;
            for (_, id) in ids {
                let ord = u32::from_le_bytes(id) as usize;
                if *docs.get(ord).ok_or("bad document ordinal")? != 0 {
                    ties.insert(id, ties.len() as u32);
                }
            }
            if (ties.len()+1)*8 != idfs.len() { return Err("invalid document count".into()); }
        }
        let mut result = vec![0; 8 + 4*rows.len()];
        result[..4].copy_from_slice(&(rows.len() as u32).to_le_bytes());
        for (i, (key, mut values)) in rows.into_iter().enumerate() {
            let offset = u32::try_from(result.len()).map_err(|e| e.to_string())?;
            result[4+i*4..8+i*4].copy_from_slice(&offset.to_le_bytes());
            result.extend_from_slice(&(key.len() as u32).to_le_bytes());
            result.extend_from_slice(key);
            if !claims && key.starts_with(b"term:") {
                let mut postings: Vec<[u8;16]> = values.chunks_exact(16).map(|p| p.try_into().unwrap()).collect();
                postings.sort_unstable_by_key(|p| u32::from_le_bytes(p[..4].try_into().unwrap()));
                let start = postings.len()*8;
                result.extend_from_slice(idfs.get(start..start+8).ok_or("bad term frequency")?);
                result.extend_from_slice(average);
                for mut p in postings {
                    let id: [u8;4] = p[..4].try_into().unwrap();
                    p[4..8].copy_from_slice(&ties.get(&id).ok_or("unknown document")?.to_le_bytes());
                    result.extend_from_slice(&p);
                }
            } else {
                if values.len() > 4 {
                    let mut ids: Vec<_> = values.chunks_exact(4).map(|v| u32::from_le_bytes(v.try_into().unwrap())).collect();
                    ids.sort_unstable();
                    values.clear();
                    for id in ids { values.extend_from_slice(&id.to_le_bytes()); }
                }
                result.extend_from_slice(&values);
            }
        }
        let end = u32::try_from(result.len()).map_err(|e| e.to_string())?;
        let last = 4 + 4*u32::from_le_bytes(result[..4].try_into().unwrap()) as usize;
        result[last..last+4].copy_from_slice(&end.to_le_bytes());
        out.write_all(&end.to_le_bytes()).and_then(|_| out.write_all(&result)).map_err(|e| e.to_string())?;
    }
    input.finish()?;
    out.flush().map_err(|e| e.to_string())
}

struct LitCursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> LitCursor<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if n > self.buf.len() - self.pos {
            return Err("truncated literal request".to_string());
        }
        let slice = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(slice)
    }

    fn byte(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }

    fn u32le(&mut self) -> Result<u32, String> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn u64le(&mut self) -> Result<u64, String> {
        let b = self.take(8)?;
        Ok(u64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn len_bytes(&mut self) -> Result<&'a [u8], String> {
        let n = self.u32le()? as usize;
        self.take(n)
    }

    fn finish(&self) -> Result<(), String> {
        if self.pos != self.buf.len() {
            return Err("trailing bytes in literal request".to_string());
        }
        Ok(())
    }
}

struct LitRequest {
    op: u8,
    root: Vec<u8>,
    rel_paths: Vec<Vec<u8>>,
    max_bytes_per_file: u64,
    phrases: Vec<Vec<u8>>,
}

fn lit_parse_request(payload: &[u8]) -> Result<LitRequest, String> {
    let mut cur = LitCursor { buf: payload, pos: 0 };
    let op = cur.byte()?;
    if op != 1 && op != 2 && op != 3 {
        return Err(format!("unknown literal op {op}"));
    }
    let root = cur.len_bytes()?.to_vec();
    let count = cur.u32le()?;
    let mut rel_paths = Vec::new();
    for _ in 0..count {
        rel_paths.push(cur.len_bytes()?.to_vec());
    }
    let (max_bytes_per_file, phrases) = if op == 2 || op == 3 {
        let max = cur.u64le()?;
        let phrase_count = cur.u32le()?;
        let mut phrases = Vec::new();
        for _ in 0..phrase_count {
            phrases.push(cur.len_bytes()?.to_vec());
        }
        (max, phrases)
    } else {
        (0, Vec::new())
    };
    cur.finish()?;
    Ok(LitRequest {
        op,
        root,
        rel_paths,
        max_bytes_per_file,
        phrases,
    })
}

fn lit_read_frame(reader: &mut impl Read) -> Result<Option<Vec<u8>>, String> {
    lit_read_bounded_frame(reader,LIT_MAX_FRAME)
}

fn lit_read_bounded_frame(reader: &mut impl Read, limit: usize) -> Result<Option<Vec<u8>>, String> {
    let mut header = [0u8; 4];
    let mut filled = 0usize;
    while filled < 4 {
        match reader.read(&mut header[filled..]) {
            Ok(0) => {
                if filled == 0 {
                    return Ok(None);
                }
                return Err("truncated literal frame header".to_string());
            }
            Ok(n) => filled += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("read stdin: {e}")),
        }
    }
    let len = u32::from_le_bytes(header) as usize;
    if len > limit {
        return Err("literal request exceeds maximum frame size".to_string());
    }
    let mut payload = vec![0u8; len];
    reader
        .read_exact(&mut payload)
        .map_err(|e| format!("read stdin: {e}"))?;
    Ok(Some(payload))
}

fn lit_status_for_errno(errno: i32) -> u8 {
    match errno {
        40 | 18 => LIT_SYMLINK_OR_ESCAPE,
        2 | 20 => LIT_MISSING,
        _ => LIT_ERROR,
    }
}

fn lit_is_escape(rel: &[u8]) -> bool {
    if rel.is_empty() || rel[0] == b'/' {
        return true;
    }
    rel.split(|&b| b == b'/').any(|c| c == b"..")
}

fn lit_errno() -> i32 {
    io::Error::last_os_error().raw_os_error().unwrap_or(5)
}

fn lit_open_walk(root: &File, rel: &[u8]) -> Result<File, i32> {
    let components: Vec<&[u8]> = rel
        .split(|&b| b == b'/')
        .filter(|c| !c.is_empty())
        .collect();
    if components.is_empty() {
        return Err(2);
    }
    // Defense in depth: callers reject escapes via lit_is_escape, but the
    // walk itself must never follow a `..` component if reused directly.
    if components.iter().any(|comp| *comp == b"..") {
        return Err(18);
    }
    let mut current: Option<File> = None;
    let last = components.len() - 1;
    for comp in &components[..last] {
        let dirfd = current
            .as_ref()
            .map_or_else(|| root.as_raw_fd(), |f| f.as_raw_fd());
        let cpath = CString::new(*comp).map_err(|_| 22)?;
        let fd = unsafe {
            openat(
                dirfd,
                cpath.as_ptr() as *const u8,
                LIT_O_DIRECTORY | LIT_O_CLOEXEC | LIT_O_NOFOLLOW,
            )
        };
        if fd < 0 {
            return Err(lit_errno());
        }
        current = Some(unsafe { File::from_raw_fd(fd) });
    }
    let dirfd = current
        .as_ref()
        .map_or_else(|| root.as_raw_fd(), |f| f.as_raw_fd());
    let cpath = CString::new(components[last]).map_err(|_| 22)?;
    let fd = unsafe {
        openat(
            dirfd,
            cpath.as_ptr() as *const u8,
            LIT_O_RDONLY | LIT_O_CLOEXEC | LIT_O_NOFOLLOW | LIT_O_NONBLOCK,
        )
    };
    if fd < 0 {
        return Err(lit_errno());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn lit_open(root: &File, rel: &[u8]) -> Result<File, u8> {
    if rel.contains(&0) {
        return Err(LIT_ERROR);
    }
    let cpath = CString::new(rel).map_err(|_| LIT_ERROR)?;
    let how = OpenHow {
        flags: (LIT_O_RDONLY | LIT_O_CLOEXEC | LIT_O_NOFOLLOW | LIT_O_NONBLOCK) as u64,
        mode: 0,
        resolve: RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGIC_LINKS,
    };
    let ret = unsafe {
        syscall(
            SYS_OPENAT2,
            root.as_raw_fd() as i64,
            cpath.as_ptr() as *const u8,
            &how as *const OpenHow,
            std::mem::size_of::<OpenHow>() as i64,
        )
    };
    if ret >= 0 {
        let fd = i32::try_from(ret).map_err(|_| LIT_ERROR)?;
        return Ok(unsafe { File::from_raw_fd(fd) });
    }
    let errno = lit_errno();
    if errno == 38 || errno == 22 || errno == 95 {
        return lit_open_walk(root, rel).map_err(lit_status_for_errno);
    }
    Err(lit_status_for_errno(errno))
}

fn lit_verify_one(root: &File, rel: &[u8]) -> LitResult {
    if lit_is_escape(rel) {
        return LitResult::new(LIT_SYMLINK_OR_ESCAPE, None);
    }
    match lit_open(root, rel) {
        Err(status) => LitResult::new(status, None),
        Ok(file) => match file.metadata() {
            Err(_) => LitResult::new(LIT_ERROR, None),
            Ok(meta) => {
                let stat = LitStat::from_metadata(&meta);
                if meta.is_file() {
                    LitResult::new(LIT_OK, Some(stat))
                } else {
                    LitResult::new(LIT_NOT_REGULAR, Some(stat))
                }
            }
        },
    }
}

fn lit_contains(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    if needle.len() == 1 {
        return haystack.contains(&needle[0]);
    }
    let mut skip = [needle.len(); 256];
    for i in 0..needle.len() - 1 {
        skip[needle[i] as usize] = needle.len() - 1 - i;
    }
    let last = needle.len() - 1;
    let mut i = last;
    while i < haystack.len() {
        if haystack[i] == needle[last] && &haystack[i - last..=i] == needle {
            return true;
        }
        i += skip[haystack[i] as usize];
    }
    false
}

fn lit_scan_one(
    root: &File,
    rel: &[u8],
    max_bytes_per_file: u64,
    phrases: &[Vec<u8>],
    compute_miss_hash: bool,
) -> LitResult {
    if lit_is_escape(rel) {
        return LitResult::new(LIT_SYMLINK_OR_ESCAPE, None);
    }
    let mut file = match lit_open(root, rel) {
        Err(status) => return LitResult::new(status, None),
        Ok(file) => file,
    };
    let meta = match file.metadata() {
        Err(_) => return LitResult::new(LIT_ERROR, None),
        Ok(meta) => meta,
    };
    let prestat = LitStat::from_metadata(&meta);
    if !meta.is_file() {
        return LitResult::new(LIT_NOT_REGULAR, Some(prestat));
    }
    if meta.len() > max_bytes_per_file.min(LIT_MAX_FRAME as u64) {
        return LitResult::new(LIT_TOO_LARGE, Some(prestat));
    }
    let size = match usize::try_from(meta.len()) {
        Ok(size) => size,
        Err(_) => return LitResult::new(LIT_ERROR, Some(prestat)),
    };
    let mut buf = Vec::new();
    if buf.try_reserve_exact(size).is_err() {
        return LitResult::new(LIT_ERROR, Some(prestat));
    }
    buf.resize(size, 0);
    if file.read_exact(&mut buf).is_err() {
        return LitResult::new(LIT_CHANGED, Some(prestat));
    }
    let mut probe = [0u8; 1];
    loop {
        match file.read(&mut probe) {
            Ok(0) => break,
            Ok(_) => return LitResult::new(LIT_CHANGED, Some(prestat)),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return LitResult::new(LIT_CHANGED, Some(prestat)),
        }
    }
    let poststat = match file.metadata() {
        Err(_) => return LitResult::new(LIT_CHANGED, Some(prestat)),
        Ok(post) => LitStat::from_metadata(&post),
    };
    if poststat.identity() != prestat.identity() {
        return LitResult::new(LIT_CHANGED, Some(prestat));
    }
    if std::str::from_utf8(&buf).is_err() {
        return LitResult::new(LIT_INVALID_UTF8, Some(prestat));
    }
    if phrases.iter().any(|phrase| lit_contains(&buf, phrase)) {
        LitResult {
            status: LIT_HIT,
            stat: Some(prestat),
            bytes: Some(buf),
            miss_sha256: None,
        }
    } else {
        LitResult {
            status: LIT_MISS,
            stat: Some(prestat),
            bytes: None,
            miss_sha256: if compute_miss_hash {
                Some(lit_sha256(&buf))
            } else {
                None
            },
        }
    }
}

const LIT_RESPONSE_LIMIT: &str = "literal response exceeds maximum frame size";

fn lit_append(
    out: &mut Vec<u8>,
    res: LitResult,
    remaining: &AtomicUsize,
) -> Result<(), String> {
    // Reserve the exact wire size across all workers before retaining this result.
    let size = 2 + if res.stat.is_some() { 7 * 8 } else { 0 }
        + res.bytes.as_ref().map_or(0, |bytes| 4 + bytes.len())
        + res.miss_sha256.as_ref().map_or(0, |digest| digest.len());
    remaining.fetch_update(Relaxed, Relaxed, |n| n.checked_sub(size))
        .map_err(|_| LIT_RESPONSE_LIMIT)?;
    out.push(res.status);
    out.push(u8::from(res.stat.is_some()));
    if let Some(stat) = res.stat {
        out.extend_from_slice(&stat.size.to_le_bytes());
        out.extend_from_slice(&stat.mtime_sec.to_le_bytes());
        out.extend_from_slice(&stat.mtime_nsec.to_le_bytes());
        out.extend_from_slice(&stat.ctime_sec.to_le_bytes());
        out.extend_from_slice(&stat.ctime_nsec.to_le_bytes());
        out.extend_from_slice(&stat.dev.to_le_bytes());
        out.extend_from_slice(&stat.ino.to_le_bytes());
    }
    if let Some(bytes) = res.bytes {
        out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(&bytes);
    }
    if let Some(digest) = res.miss_sha256 {
        out.extend_from_slice(&digest);
    }
    Ok(())
}

fn lit_process(req: &LitRequest, limit: usize) -> Result<Vec<Vec<u8>>, String> {
    let root = OpenOptions::new()
        .read(true)
        .custom_flags(LIT_O_DIRECTORY | LIT_O_CLOEXEC)
        .open(Path::new(OsStr::from_bytes(&req.root)));
    let remaining = AtomicUsize::new(limit.checked_sub(4).ok_or(LIT_RESPONSE_LIMIT)?);
    let process = |paths: &[Vec<u8>]| -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        for path in paths {
            let result = match &root {
                Err(_) => LitResult::error(),
                Ok(root) if req.op == 1 => lit_verify_one(root, path),
                Ok(root) => lit_scan_one(root, path, req.max_bytes_per_file, &req.phrases, req.op == 3),
            };
            lit_append(&mut out, result, &remaining)?;
        }
        Ok(out)
    };
    if req.op == 1 || root.is_err() || req.rel_paths.len() <= 1 {
        return Ok(vec![process(&req.rel_paths)?]);
    }
    // Contiguous chunks preserve request order. Scope joins even on error,
    // and no frame prefix is emitted until all chunks have succeeded.
    std::thread::scope(|scope| {
        let handles: Vec<_> = req.rel_paths.chunks(req.rel_paths.len().div_ceil(4))
            .map(|chunk| scope.spawn(move || process(chunk)))
            .collect();
        handles.into_iter()
            .map(|handle| handle.join().map_err(|_| "literal worker failed")?)
            .collect()
    })
}

fn cmd_serve_literal() -> Result<(), String> {
    let stdin = io::stdin();
    let mut reader = BufReader::with_capacity(1 << 16, stdin.lock());
    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(1 << 16, stdout.lock());
    loop {
        let Some(payload) = lit_read_frame(&mut reader)? else {
            break;
        };
        let req = lit_parse_request(&payload)?;
        let chunks = lit_process(&req, LIT_MAX_FRAME)?;
        let count = req.rel_paths.len() as u32;
        let len = 4 + chunks.iter().map(Vec::len).sum::<usize>();
        out.write_all(&(len as u32).to_le_bytes())
            .and_then(|_| out.write_all(&count.to_le_bytes()))
            .map_err(|e| format!("stdout: {e}"))?;
        for chunk in chunks {
            out.write_all(&chunk).map_err(|e| format!("stdout: {e}"))?;
        }
        out.flush().map_err(|e| format!("flush stdout: {e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatched_digest_matches_portable_across_padding_boundaries() {
        let data: Vec<u8> = (0..4096).map(|i| (i * 17) as u8).collect();
        for n in (0..260).chain([4095, 4096]) {
            assert_eq!(lit_sha256(&data[..n]), sha256(&data[..n], sha_block_portable));
        }
    }

    #[test]
    fn navigation_rejects_invalid_frames_and_reuse() {
        fixture("pack", |dir| {
            let base = dir.join("base");
            fs::write(&base, b"12345678x").unwrap();
            let mut seq = 0;
            let mut reject = |data: Vec<u8>, reason: &str| {
                seq += 1;
                let err = write_navigation(
                    data.as_slice(),
                    &dir.join(seq.to_string()),
                    Some(File::open(&base).unwrap()),
                ).unwrap_err();
                assert!(err.contains(reason), "{err}");
            };
            let mut frame = vec![0; 12 + 61];
            frame[8] = 1;
            reject(frame.clone(), "empty");
            frame[12 + 17] = 1;
            reject(frame.clone(), "truncated");
            frame.push(b'x');
            for (kind, key) in [(3, 0), (2, 1)] {
                let mut invalid = frame.clone();
                invalid[12] = kind;
                invalid[13] = key;
                reject(invalid, "invalid or duplicate");
            }
            let mut duplicate = frame.clone();
            duplicate[8] = 2;
            duplicate.extend_from_slice(&frame[12..]);
            reject(duplicate, "duplicate");
            frame.push(0);
            reject(frame.clone(), "trailing");
            frame.truncate(12 + 61);
            for (offset, reason) in [(7, "invalid navigation extent"), (8, "checksum mismatch"), (9, "truncated")] {
                frame[12 + 53] = offset;
                reject(frame.clone(), reason);
            }
        });
    }

    fn fixture(name: &str, test: impl FnOnce(&Path)) {
        let dir = env::temp_dir().join(format!("local-query-{}-{name}", process::id()));
        fs::create_dir(&dir).unwrap();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| test(&dir)));
        fs::remove_dir_all(dir).unwrap();
        if let Err(err) = result {
            std::panic::resume_unwind(err);
        }
    }

    fn inputs(dir: &Path, terms: &str, nav: &str, vectors: &[f32]) {
        fs::write(dir.join("terms.txt"), terms).unwrap();
        fs::write(dir.join("nav.tsv"), nav).unwrap();
        let bytes: Vec<_> = vectors.iter().flat_map(|x| x.to_le_bytes()).collect();
        fs::write(dir.join("vectors.f32"), bytes).unwrap();
    }

    #[test]
    fn lexical_postings_keep_counts_and_document_order_when_a_fork_moves_rows() {
        fn postings(lex: &LexBuilt) -> Vec<(&str, Vec<(u32, u32)>)> {
            let mut start = 0;
            (0..lex.num_terms as usize).map(|t| {
                let end = lex.term_ends[t] as usize;
                let term = std::str::from_utf8(&lex.sorted_term_bytes[start..end]).unwrap();
                start = end;
                let from = lex.posting_rel_offsets[t] as usize;
                let bytes = &lex.postings_blob[from..from + lex.posting_lens[t] as usize];
                let (mut pos, mut doc) = (0, 0);
                let list = (0..lex.dfs[t]).map(|_| {
                    let (next, tf) = decode_posting(bytes, &mut pos, doc, lex.doc_lengths.len() as u32).unwrap();
                    doc = next;
                    (doc, tf)
                }).collect();
                assert_eq!(pos, bytes.len());
                (term, list)
            }).collect()
        }
        fixture("moved-rows", |dir| {
            let parent = dir.join("parent");
            inputs(dir, "b a b\na\nc b\n", "", &[1.; 3 * DIM]);
            cmd_build(dir, &parent, None).unwrap();
            let mut file = File::open(&parent).unwrap();
            let header = Header::read(&mut file).unwrap();
            // Rows 0 and 2 swap places around a new row, and row 1 disappears.
            let fork = build_lex("@2\nb z b\n@0\n", Some(&mut ForkSource { file, header })).unwrap();
            let full = build_lex("c b\nb z b\nb a b\n", None).unwrap();
            for lex in [&fork, &full] {
                assert_eq!(postings(lex), [
                    ("a", vec![(2, 1)]),
                    ("b", vec![(0, 1), (1, 2), (2, 2)]),
                    ("c", vec![(0, 1)]),
                    ("z", vec![(1, 1)]),
                ]);
                assert_eq!((&lex.doc_lengths, lex.total_tokens), (&vec![2, 3, 3], 8));
            }
        });
    }

    #[test]
    fn fork_nav_uses_navigation_count_and_matches_rebuild() {
        fixture("nav", |dir| {
            let parent = dir.join("parent");
            let child = dir.join("child");
            let full = dir.join("full");
            inputs(dir, "one\n", "a\t1\nb\t2\n", &[1.; DIM]);
            cmd_build(dir, &parent, None).unwrap();
            inputs(dir, "@0\n", "a\t@0\nb\t@1\nc\t3\n", &[]);
            cmd_build(dir, &child, Some(&parent)).unwrap();
            inputs(dir, "one\n", "a\t1\nb\t2\nc\t3\n", &[1.; DIM]);
            cmd_build(dir, &full, None).unwrap();
            assert_eq!(fs::read(child).unwrap(), fs::read(full).unwrap());
        });
    }

    #[test]
    fn parent_fields_split_on_structure_not_text() {
        let split = |json: &str| field_objects(json.as_bytes())
            .map(|ranges| ranges.into_iter().map(|r| json[r].to_string()).collect::<Vec<_>>());
        let hostile = r#"{"id":"a\"},{\"id\":]\\","p":"]}"}"#;
        for (fields, expected) in [
            (String::new(), vec![]),
            (format!("{hostile},{}", r#"{"p":"x","id":"b"}"#), vec![hostile, r#"{"p":"x","id":"b"}"#]),
            (r#"{"n":{"id":"c","l":[{"id":1}]},"id":"d"},{"id":"e"}"#.into(),
                vec![r#"{"n":{"id":"c","l":[{"id":1}]},"id":"d"}"#, r#"{"id":"e"}"#]),
        ] {
            for json in [format!(r#"{{"name":"\"fields\":[{{","dimension":256,"fields":[{fields}]}}"#),
                format!(r#"{{"fields":[{fields}],"o":{{"fields":[{{}}]}},"dimension":256}}"#)] {
                assert_eq!(split(&json).unwrap(), expected, "{json}");
            }
        }
        for json in ["", "{}", r#"{"fields":[{"id":"a"}"#, r#"{"fields":["a"]}"#, r#"{"fields":[{"id":"a]}"#,
            r#"{"fields":[{]}}"#, r#"{"fields":[],"fields":[]}"#] {
            assert!(split(json).is_err(), "{json}");
        }
    }

    #[test]
    fn failed_fork_can_retry_and_never_removes_existing_output() {
        fixture("retry", |dir| {
            let parent = dir.join("parent");
            let child = dir.join("child");
            inputs(dir, "one\ntwo\n", "a\t1\n", &[1.; 2 * DIM]);
            cmd_build(dir, &parent, None).unwrap();
            inputs(dir, "@0\n", "a\t@1\n", &[]);
            assert_eq!(cmd_build(dir, &child, Some(&parent)).unwrap_err(), "fork nav ordinal out of range");
            assert!(!child.exists());
            inputs(dir, "@0\n", "a\t2\n", &[]);
            cmd_build(dir, &child, Some(&parent)).unwrap();
            let original = fs::read(&child).unwrap();
            assert!(cmd_build(dir, &child, None).is_err());
            assert_eq!(fs::read(child).unwrap(), original);
        });
    }

    #[test]
    fn invalid_payload_offsets_are_rejected() {
        fixture("offset", |dir| {
            let parent = dir.join("parent");
            let child = dir.join("child");
            inputs(dir, "one\n", "a\t1\n", &[1.; DIM]);
            cmd_build(dir, &parent, None).unwrap();
            inputs(dir, "@0\n", "a\t@0\n", &[]);
            let index = get_u64(&fs::read(&parent).unwrap(), 112);
            let file = OpenOptions::new().write(true).open(&parent).unwrap();
            for off in [0, index, u64::MAX] {
                file.write_all_at(&off.to_le_bytes(), index + 4).unwrap();
                let db = Db::open(&parent).unwrap();
                assert!(lookup_nav_payload(&db, b"a", &mut Vec::new()).is_err());
                assert!(cmd_build(dir, &child, Some(&parent)).is_err());
                assert!(!child.exists());
            }
        });
    }

    #[test]
    fn extreme_finite_vectors_keep_cosine_scores() {
        fixture("dense", |dir| {
            let db = dir.join("db");
            let mut vectors = [f32::MAX; 2 * DIM];
            vectors[..DIM].fill(f32::from_bits(1));
            inputs(dir, "tiny\nhuge\n", "", &vectors);
            cmd_build(dir, &db, None).unwrap();
            let mut db = Db::open(&db).unwrap();
            assert!(db.inv_norms.iter().all(|inv| inv.is_finite()));
            let mut scratch = Scratch::new(2);
            eval_dense(&db, &[1.; DIM], 2, &mut scratch);
            assert_eq!(scratch.hits, [(0, 1.), (1, 1.)]);
            db.inv_norms[0] = f32::INFINITY;
            eval_dense(&db, &[-1.; DIM], 2, &mut scratch);
            assert_eq!(scratch.hits, [(0, -1.), (1, -1.)]);
        });
    }

    #[test]
    fn node_sealed_artifacts_can_be_queried_and_forked() {
        fixture("sealed", |dir| {
            let parent = dir.join("parent");
            inputs(dir, "one\n", "a\t1\n", &[1.; DIM]);
            cmd_build(dir, &parent, None).unwrap();
            let mut bytes = fs::read(&parent).unwrap();
            bytes.extend_from_slice(&lit_sha256(&bytes));
            fs::write(&parent, &bytes).unwrap();
            Db::open(&parent).unwrap();
            inputs(dir, "@0\n", "a\t@0\n", &[]);
            cmd_build(dir, &dir.join("child"), Some(&parent)).unwrap();
            bytes.pop();
            fs::write(&parent, bytes).unwrap();
            assert!(Db::open(&parent).is_err());
        });
    }

    #[test]
    fn invalid_layout_is_rejected_before_loading_sections() {
        fixture("layout", |dir| {
            let db = dir.join("db");
            inputs(dir, "a b\n", "a\t1\n", &[1.; DIM]);
            cmd_build(dir, &db, None).unwrap();
            let original = fs::read(&db).unwrap();
            for offset in [56, 64, 72, 80, 88, 96, 104, 112] {
                let mut bytes = original.clone();
                put_u64(&mut bytes, offset, 0);
                fs::write(&db, bytes).unwrap();
                assert!(Db::open(&db).is_err(), "offset {offset}");
                assert!(cmd_build(dir, &dir.join("child"), Some(&db)).is_err());
            }
        });
    }

    #[test]
    fn malformed_postings_cannot_index_outside_the_corpus() {
        fixture("postings", |dir| {
            let db = dir.join("db");
            inputs(dir, "a b\n", "", &[1.; DIM]);
            cmd_build(dir, &db, None).unwrap();
            let mut bytes = fs::read(&db).unwrap();
            let postings = get_u64(&bytes, 96) as usize;
            bytes[postings] = 1;
            fs::write(&db, &bytes).unwrap();
            let opened = Db::open(&db).unwrap();
            for query in ["a", "a b"] {
                assert!(eval_lex(&opened, query, false, 1, &mut Scratch::new(1)).is_err());
            }
            let meta = get_u64(&bytes, 88) as usize;
            bytes[postings] = 0;
            put_u64(&mut bytes, meta + 16, u64::MAX);
            fs::write(&db, bytes).unwrap();
            assert!(Db::open(&db).is_err());
            assert!(cmd_build(dir, &dir.join("child"), Some(&db)).is_err());
            assert!(decode_varint(&[255, 255, 255, 255, 16], &mut 0).is_err());
        });
    }

    #[test]
    fn parallel_literal_results_share_one_frame_limit() {
        fixture("literal", |dir| {
            fs::write(dir.join("hit"), b"abc").unwrap();
            let req = LitRequest {
                op: 2,
                root: dir.as_os_str().as_bytes().to_vec(),
                rel_paths: vec![b"hit".to_vec(); 9],
                max_bytes_per_file: 3,
                phrases: vec![b"b".to_vec()],
            };
            let size = 4 + 9 * (2 + 56 + 4 + 3);
            let chunks = lit_process(&req, size).unwrap();
            assert_eq!(chunks.iter().map(Vec::len).sum::<usize>(), size - 4);
            assert_eq!(lit_process(&req, size - 1).unwrap_err(), LIT_RESPONSE_LIMIT);
        });
    }

    #[test]
    fn incomplete_output_is_private_and_existing_winner_survives() {
        fixture("publish", |dir| {
            let db = dir.join("db");
            let (mut file, pending) = create_pending_db(&db).unwrap();
            file.write_all(b"incomplete").unwrap();
            assert!(!db.exists());
            fs::write(&db, b"winner").unwrap();
            assert!(fs::hard_link(&pending.0, &db).is_err());
            drop(pending);
            assert_eq!(fs::read(&db).unwrap(), b"winner");
            assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
        });
    }
}
