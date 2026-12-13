use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};
use std::env;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::FileExt;
use std::path::Path;
use std::process;
use std::time::Instant;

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
        Some("build") if args.len() == 4 => cmd_build(Path::new(&args[2]), Path::new(&args[3]), None),
        Some("fork") if args.len() == 4 => cmd_build(Path::new(&args[2]), Path::new(&args[3]), Some(Path::new("/proc/self/fd/3"))),
        Some("run") if args.len() == 4 => cmd_run(Path::new(&args[2]), Path::new(&args[3])),
        Some("serve") if args.len() == 3 => cmd_serve(Path::new(&args[2])),
        _ => Err(format!(
            "usage: {bin} <build|run> <DIR> <DB> | {bin} serve <DB>"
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

fn cmd_build(dir: &Path, db_path: &Path, source: Option<&Path>) -> Result<(), String> {
    let vec_path = dir.join("vectors.f32");
    let terms_path = dir.join("terms.txt");
    let nav_path = dir.join("nav.tsv");

    let db_file =
        File::create_new(db_path).map_err(|e| format!("create DB {}: {e}", db_path.display()))?;
    let mut out = BufWriter::with_capacity(1 << 20, db_file);
    let mut cursor: u64 = HEADER_SIZE as u64;
    out.write_all(&[0u8; HEADER_SIZE])
        .map_err(|e| format!("write header placeholder: {e}"))?;

    // 1. Vectors + precomputed inverse norms
    let vectors_offset = cursor;
    let (num_docs, inv_norms) = stream_vectors(&vec_path, &mut out, &mut cursor)?;
    let inv_norms_offset = cursor;
    for &inv in &inv_norms {
        out.write_all(&inv.to_le_bytes())
            .map_err(|e| format!("write inv_norms: {e}"))?;
    }
    cursor += (inv_norms.len() as u64) * 4;
    drop(inv_norms);

    // 2. Lexical BM25 index + posting lists
    let lex_built = build_lex(&terms_path, source)?;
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
    let nav_built = stream_nav(&nav_path, &mut out, &mut cursor)?;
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
    Ok(())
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
            let mut sum_sq = 0.0f64;
            for c in row.chunks_exact(4) {
                let x = f32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f64;
                sum_sq += x * x;
            }
            let inv = if sum_sq > 0.0 && sum_sq.is_finite() {
                (1.0 / sum_sq.sqrt()) as f32
            } else {
                0.0f32
            };
            inv_norms.push(inv);
        }
        remaining -= to_read;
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

fn build_lex(terms_path: &Path, source: Option<&Path>) -> Result<LexBuilt, String> {
    // Build only. Repeated occurrences of a term bump the current document's tf.
    let text = fs::read_to_string(terms_path).map_err(|e| e.to_string())?;
    let mut lists: HashMap<&str, Vec<(u32, u32)>> = HashMap::new();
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
            let list = lists.entry(term).or_default();
            match list.last_mut() {
                Some((last, tf)) if *last == id => *tf += 1,
                _ => list.push((id, 1)),
            }
            length += 1;
        }
        doc_lengths.push(length);
    }
    // Read the parent's dictionary and postings only. Reassign ordinals before
    // recomputing corpus statistics so a delta has the same bytes as a rebuild.
    let dictionary;
    if let Some(path) = source {
        let mut file = File::open(path).map_err(|e| e.to_string())?;
        let mut header = [0u8; HEADER_SIZE];
        file.read_exact(&mut header).map_err(|e| e.to_string())?;
        let header = Header::decode(&header)?;
        let mut remap = vec![None; header.num_lex_docs as usize];
        for (old, id) in retained {
            if remap.get_mut(old).ok_or("fork ordinal out of range")?.replace(id).is_some() {
                return Err("duplicate fork ordinal".into());
            }
        }
        let mut bytes = vec![0u8; header.term_bytes_len as usize];
        file.seek(SeekFrom::Start(header.lex_terms_offset)).map_err(|e| e.to_string())?;
        file.read_exact(&mut bytes).map_err(|e| e.to_string())?;
        dictionary = String::from_utf8(bytes).map_err(|e| e.to_string())?;
        let n = header.num_terms as usize;
        let ends = read_u32_vec(&mut file, n)?;
        let dfs = read_u32_vec(&mut file, n)?;
        file.seek(SeekFrom::Start(header.postings_offset)).map_err(|e| e.to_string())?;
        let mut postings = vec![0u8; (header.nav_payloads_offset - header.postings_offset) as usize];
        file.read_exact(&mut postings).map_err(|e| e.to_string())?;
        let mut pos = 0;
        let mut start = 0;
        for (end, df) in ends.into_iter().zip(dfs) {
            let term = dictionary.get(start..end as usize).ok_or("invalid term boundary")?;
            start = end as usize;
            let mut old = 0;
            for _ in 0..df {
                old += decode_varint(&postings, &mut pos)? as usize;
                let tf = decode_varint(&postings, &mut pos)?;
                if let Some(id) = *remap.get(old).ok_or("invalid posting ordinal")? {
                    doc_lengths[id as usize] += tf;
                    lists.entry(term).or_default().push((id, tf));
                }
            }
        }
        for list in lists.values_mut() {
            list.sort_unstable_by_key(|p| p.0);
        }
    }
    let total_tokens = doc_lengths.iter().map(|&n| n as u64).sum();
    let mut terms: Vec<_> = lists.into_iter().collect();
    terms.sort_unstable_by_key(|(term, _)| *term);
    let num_terms = terms.len();
    let mut sorted_term_bytes = Vec::new();
    let mut term_ends = Vec::with_capacity(num_terms);
    let mut dfs = Vec::with_capacity(num_terms);
    let mut postings_blob = Vec::new();
    let mut posting_rel_offsets = Vec::with_capacity(num_terms);
    let mut posting_lens = Vec::with_capacity(num_terms);
    for (term, postings) in terms {
        sorted_term_bytes.extend_from_slice(term.as_bytes());
        term_ends
            .push(u32::try_from(sorted_term_bytes.len()).map_err(|_| "dictionary exceeds 4 GiB")?);
        dfs.push(postings.len() as u32);
        let rel_off = postings_blob.len() as u64;
        let mut prev_doc = 0u32;
        for (did, tf) in postings {
            let delta = did - prev_doc;
            prev_doc = did;
            encode_varint(delta, &mut postings_blob);
            encode_varint(tf, &mut postings_blob);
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

struct NavBuilt {
    num_nav: u32,
    key_bytes: Vec<u8>,
    key_ends: Vec<u32>,
    payload_offsets: Vec<u64>,
    payload_lens: Vec<u32>,
}

fn stream_nav(
    nav_path: &Path,
    out: &mut BufWriter<File>,
    cursor: &mut u64,
) -> Result<NavBuilt, String> {
    let f = File::open(nav_path).map_err(|e| format!("open {}: {e}", nav_path.display()))?;
    let mut reader = BufReader::with_capacity(1 << 20, f);

    let mut key_bytes = Vec::new();
    let mut key_ends = Vec::new();
    let mut payload_offsets = Vec::new();
    let mut payload_lens = Vec::new();
    let mut prev_start = 0usize;
    let mut has_prev = false;

    let mut line_buf = Vec::with_capacity(4096);
    loop {
        line_buf.clear();
        let n = reader
            .read_until(b'\n', &mut line_buf)
            .map_err(|e| format!("read {}: {e}", nav_path.display()))?;
        if n == 0 {
            break;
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

        let plen =
            u32::try_from(payload.len()).map_err(|_| "nav payload exceeds 4 GiB".to_string())?;
        payload_offsets.push(*cursor);
        payload_lens.push(plen);

        out.write_all(payload)
            .map_err(|e| format!("write nav payload: {e}"))?;
        *cursor += payload.len() as u64;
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
fn decode_varint(buf: &[u8], pos: &mut usize) -> Result<u32, String> {
    let mut shift = 0u32;
    let mut val = 0u32;
    loop {
        if *pos >= buf.len() {
            return Err("truncated varint".to_string());
        }
        let b = buf[*pos];
        *pos += 1;
        val |= ((b & 0x7f) as u32) << shift;
        if b < 0x80 {
            return Ok(val);
        }
        shift += 7;
        if shift >= 35 {
            return Err("varint overflow".to_string());
        }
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
    nav_payload_offsets: Vec<u64>,
    nav_payload_lens: Vec<u32>,
}

impl Db {
    fn open(path: &Path) -> Result<Self, String> {
        let mut file = File::open(path).map_err(|e| format!("open DB {}: {e}", path.display()))?;
        let mut hbuf = [0u8; HEADER_SIZE];
        file.read_exact(&mut hbuf)
            .map_err(|e| format!("read header: {e}"))?;
        let hdr = Header::decode(&hbuf)?;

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

        file.seek(SeekFrom::Start(hdr.nav_index_offset))
            .map_err(|e| format!("seek nav_index: {e}"))?;
        let nav_key_ends = read_u32_vec(&mut file, num_nav)?;
        let nav_payload_offsets = read_u64_vec(&mut file, num_nav)?;
        let nav_payload_lens = read_u32_vec(&mut file, num_nav)?;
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
            nav_payload_offsets,
            nav_payload_lens,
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
            (dot256(&q_unit, row_arr) * inv) as f64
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
            let delta = decode_varint(&scratch.io_buf[..len], &mut pos)?;
            let tf = decode_varint(&scratch.io_buf[..len], &mut pos)? as f64;
            doc_id += delta;
            let score = idf * (tf * k1_plus_1) / (tf + db.doc_norms[doc_id as usize] as f64);
            push_top_k(&mut scratch.heap, scratch.after, doc_id, score, k);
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
            let delta = decode_varint(&scratch.io_buf[..len], &mut pos)?;
            let tf = decode_varint(&scratch.io_buf[..len], &mut pos)? as f64;
            doc_id += delta;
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
    let len = db.nav_payload_lens[idx] as usize;
    if len == 0 {
        return Ok(Some(0));
    }
    let off = db.nav_payload_offsets[idx];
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
