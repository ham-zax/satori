use anyhow::{anyhow, bail, Context, Result};
use satori_potion_l0_l1::{
    benchmark, freeze_fixtures, verify_conformance, Role, StrictEncoding, StrictPotionModel,
    DEFAULT_RETAINED_TOKEN_LIMIT, EXPECTED_DIMENSION, MAX_WORKER_FRAME_BYTES,
};
use serde::{Deserialize, Serialize};
use std::env;
use std::io::{self, BufRead, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

fn main() {
    if let Err(error) = run() {
        eprintln!("{error:#}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let arguments: Vec<String> = env::args().skip(1).collect();
    match arguments.first().map(String::as_str) {
        Some("freeze-fixtures") => {
            require_argument_count(&arguments, 4)?;
            let model = StrictPotionModel::load(Path::new(&arguments[1]), DEFAULT_RETAINED_TOKEN_LIMIT)?;
            freeze_fixtures(&model, Path::new(&arguments[2]), Path::new(&arguments[3]))
        }
        Some("conformance") => {
            require_argument_count(&arguments, 3)?;
            let report = verify_conformance(Path::new(&arguments[1]), Path::new(&arguments[2]))?;
            write_json(&report)
        }
        Some("benchmark") => {
            require_argument_count(&arguments, 3)?;
            let report = benchmark(Path::new(&arguments[1]), Path::new(&arguments[2]))?;
            write_json(&report)
        }
        Some("worker") => {
            if !(arguments.len() == 2 || arguments.len() == 3) {
                bail!("usage: worker MODEL_DIR [--block-network]");
            }
            let block_network = arguments.get(2).map(String::as_str) == Some("--block-network");
            run_worker(PathBuf::from(&arguments[1]), block_network)
        }
        Some("network-probe") => {
            require_argument_count(&arguments, 1)?;
            let address: SocketAddr = "198.51.100.1:9".parse().expect("static socket address");
            match TcpStream::connect_timeout(&address, Duration::from_millis(100)) {
                Ok(_) => bail!("network probe unexpectedly connected"),
                Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                    write_json(&serde_json::json!({
                        "blocked": true,
                        "errorKind": "PermissionDenied"
                    }))
                }
                Err(error) => Err(anyhow!("network probe was not denied by the guard: {error}")),
            }
        }
        _ => bail!(
            "usage: freeze-fixtures MODEL INPUT OUTPUT | conformance MODEL FIXTURES | benchmark MODEL FIXTURES | worker MODEL [--block-network] | network-probe"
        ),
    }
}

fn require_argument_count(arguments: &[String], expected: usize) -> Result<()> {
    if arguments.len() != expected {
        bail!("unexpected argument count");
    }
    Ok(())
}

const BINARY_FRAME_MAGIC: &[u8; 4] = b"PTF1";
const BINARY_FRAME_HEADER_BYTES: usize = 16;
const BINARY_FRAME_KIND_SINGLE: u8 = 1;
const BINARY_FRAME_KIND_BATCH: u8 = 2;
const MAX_BINARY_REQUEST_ID_BYTES: usize = 256;

/// Worker protocol frame: compact JSON written with one syscall. Stdout is
/// line-buffered, so pretty output flushed once per vector element.
fn write_frame(value: &impl Serialize) -> Result<()> {
    let mut frame = serde_json::to_vec(value).context("failed to serialize output")?;
    frame.push(b'\n');
    let stdout = io::stdout();
    let mut output = stdout.lock();
    output.write_all(&frame).context("failed to write output")?;
    output.flush().context("failed to flush output")
}

/// Encode a raw binary little-endian f32 worker response frame (`PTF1`).
/// Layout (4-byte aligned arrays before variable-length UTF-8 id):
///   [0..4]   magic "PTF1"
///   [4]      kind (1 = encode, 2 = encode_batch)
///   [5]      reserved (0)
///   [6..8]   id_len (u16 LE)
///   [8..12]  count (u32 LE)
///   [12..16] dim (u32 LE)
///   [16..]   retained_token_counts (count * u32 LE)
///   next     vectors (count * dim * f32 LE)
///   end      id (id_len UTF-8 bytes)
/// Returns `Ok(false)` when the response cannot fit the binary frame contract
/// (for example an oversized request id), letting the caller fall back to JSON.
fn encode_binary_frame(
    kind: u8,
    id: &str,
    items: &[StrictEncoding],
    out: &mut Vec<u8>,
) -> Result<bool> {
    let id_bytes = id.as_bytes();
    if id_bytes.is_empty() || id_bytes.len() > MAX_BINARY_REQUEST_ID_BYTES {
        return Ok(false);
    }
    let count = items.len();
    if count == 0 || (kind == BINARY_FRAME_KIND_SINGLE && count != 1) {
        return Ok(false);
    }
    let dim = items[0].vector.len();
    if dim != EXPECTED_DIMENSION || items.iter().any(|item| item.vector.len() != dim) {
        return Ok(false);
    }
    let count_u32 = match u32::try_from(count) {
        Ok(value) => value,
        Err(_) => return Ok(false),
    };
    let dim_u32 = match u32::try_from(dim) {
        Ok(value) => value,
        Err(_) => return Ok(false),
    };
    let id_len_u16 = match u16::try_from(id_bytes.len()) {
        Ok(value) => value,
        Err(_) => return Ok(false),
    };
    let counts_bytes = count
        .checked_mul(4)
        .ok_or_else(|| anyhow!("binary frame token count byte overflow"))?;
    let vectors_bytes = count
        .checked_mul(dim)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| anyhow!("binary frame vector byte overflow"))?;
    let total_bytes = BINARY_FRAME_HEADER_BYTES
        .checked_add(counts_bytes)
        .and_then(|n| n.checked_add(vectors_bytes))
        .and_then(|n| n.checked_add(id_bytes.len()))
        .ok_or_else(|| anyhow!("binary frame total byte overflow"))?;
    if total_bytes > MAX_WORKER_FRAME_BYTES {
        return Ok(false);
    }

    out.clear();
    if out.capacity() < total_bytes {
        out.reserve(total_bytes - out.capacity());
    }
    out.extend_from_slice(BINARY_FRAME_MAGIC);
    out.push(kind);
    out.push(0u8);
    out.extend_from_slice(&id_len_u16.to_le_bytes());
    out.extend_from_slice(&count_u32.to_le_bytes());
    out.extend_from_slice(&dim_u32.to_le_bytes());
    for item in items {
        let token_count = u32::try_from(item.retained_token_count)
            .context("retained token count exceeds u32")?;
        out.extend_from_slice(&token_count.to_le_bytes());
    }
    for item in items {
        #[cfg(target_endian = "little")]
        {
            // SAFETY: `f32` has no padding bytes and on little-endian targets
            // its in-memory representation is already IEEE-754 little-endian.
            let raw = unsafe {
                std::slice::from_raw_parts(
                    item.vector.as_ptr() as *const u8,
                    item.vector.len() * std::mem::size_of::<f32>(),
                )
            };
            out.extend_from_slice(raw);
        }
        #[cfg(target_endian = "big")]
        {
            for &value in &item.vector {
                out.extend_from_slice(&value.to_le_bytes());
            }
        }
    }
    out.extend_from_slice(id_bytes);
    debug_assert_eq!(out.len(), total_bytes);
    Ok(true)
}

fn write_binary_frame(bytes: &[u8]) -> Result<()> {
    let stdout = io::stdout();
    let mut output = stdout.lock();
    output.write_all(bytes).context("failed to write output")?;
    output.flush().context("failed to flush output")
}

fn write_json(value: &impl Serialize) -> Result<()> {
    let stdout = io::stdout();
    let mut output = stdout.lock();
    serde_json::to_writer_pretty(&mut output, value).context("failed to serialize output")?;
    output
        .write_all(b"\n")
        .context("failed to terminate output")
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ResponseFormat {
    #[default]
    Json,
    F32Le,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum WorkerRequest {
    Encode {
        id: String,
        role: Role,
        text: String,
        #[serde(default)]
        format: ResponseFormat,
    },
    EncodeBatch {
        id: String,
        texts: Vec<String>,
        #[serde(default)]
        format: ResponseFormat,
    },
    InjectPanic {
        id: String,
    },
    Shutdown {
        id: String,
    },
}

impl WorkerRequest {
    fn id(&self) -> &str {
        match self {
            Self::Encode { id, .. }
            | Self::EncodeBatch { id, .. }
            | Self::InjectPanic { id }
            | Self::Shutdown { id } => id,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkerBatchItem {
    retained_token_count: usize,
    vector: Vec<f32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkerResponse {
    id: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    retained_token_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    vector: Option<Vec<f32>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    items: Option<Vec<WorkerBatchItem>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
}

enum WorkerReply {
    Json(WorkerResponse),
    Binary {
        kind: u8,
        id: String,
        items: Vec<StrictEncoding>,
    },
}

fn run_worker(model_dir: PathBuf, block_network: bool) -> Result<()> {
    if block_network {
        install_network_block()?;
    }
    let model = StrictPotionModel::load(&model_dir, DEFAULT_RETAINED_TOKEN_LIMIT)?;
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    write_frame(&serde_json::json!({
        "ready": true,
        "modelLoadedOnce": true,
        "retainedTokenLimit": DEFAULT_RETAINED_TOKEN_LIMIT,
        "networkBlocked": block_network,
        "binaryF32Frames": true
    }))?;

    let stdin = io::stdin();
    let mut input = stdin.lock();
    let mut line = Vec::new();
    let mut binary_scratch = Vec::with_capacity(64 * 1024 + 512);
    loop {
        line.clear();
        let read = input
            .by_ref()
            .take((MAX_WORKER_FRAME_BYTES + 1) as u64)
            .read_until(b'\n', &mut line)
            .context("failed to read worker frame")?;
        if read == 0 {
            break;
        }
        if line.len() > MAX_WORKER_FRAME_BYTES || !line.ends_with(b"\n") {
            drain_to_newline(&mut input)?;
            write_frame(&WorkerResponse {
                id: String::new(),
                ok: false,
                retained_token_count: None,
                vector: None,
                items: None,
                error_code: Some("FRAME_TOO_LARGE".to_owned()),
            })?;
            continue;
        }
        let request: WorkerRequest = match serde_json::from_slice(&line) {
            Ok(request) => request,
            Err(_) => {
                write_frame(&WorkerResponse {
                    id: String::new(),
                    ok: false,
                    retained_token_count: None,
                    vector: None,
                    items: None,
                    error_code: Some("INVALID_FRAME".to_owned()),
                })?;
                continue;
            }
        };
        let id = request.id().to_owned();
        let should_shutdown = matches!(request, WorkerRequest::Shutdown { .. });
        let handled = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match request {
            WorkerRequest::Encode { role, text, format, .. } => {
                let result = match role {
                    Role::Query => model.encode_query(&text),
                    Role::Document => model.encode_document(&text),
                };
                match result {
                    Ok(encoded) => {
                        if format == ResponseFormat::F32Le {
                            WorkerReply::Binary {
                                kind: BINARY_FRAME_KIND_SINGLE,
                                id,
                                items: vec![encoded],
                            }
                        } else {
                            WorkerReply::Json(WorkerResponse {
                                id,
                                ok: true,
                                retained_token_count: Some(encoded.retained_token_count),
                                vector: Some(encoded.vector),
                                items: None,
                                error_code: None,
                            })
                        }
                    }
                    Err(error) => WorkerReply::Json(WorkerResponse {
                        id,
                        ok: false,
                        retained_token_count: None,
                        vector: None,
                        items: None,
                        error_code: Some(error.code().to_owned()),
                    }),
                }
            }
            WorkerRequest::EncodeBatch { texts, format, .. } => {
                match model.encode_batch(&texts) {
                    Ok(encodings) => {
                        if format == ResponseFormat::F32Le {
                            WorkerReply::Binary {
                                kind: BINARY_FRAME_KIND_BATCH,
                                id,
                                items: encodings,
                            }
                        } else {
                            let items = encodings
                                .into_iter()
                                .map(|enc| WorkerBatchItem {
                                    retained_token_count: enc.retained_token_count,
                                    vector: enc.vector,
                                })
                                .collect();
                            WorkerReply::Json(WorkerResponse {
                                id,
                                ok: true,
                                retained_token_count: None,
                                vector: None,
                                items: Some(items),
                                error_code: None,
                            })
                        }
                    }
                    Err(error) => WorkerReply::Json(WorkerResponse {
                        id,
                        ok: false,
                        retained_token_count: None,
                        vector: None,
                        items: None,
                        error_code: Some(error.code().to_owned()),
                    }),
                }
            }
            WorkerRequest::InjectPanic { .. } => panic!("injected worker boundary panic"),
            WorkerRequest::Shutdown { .. } => WorkerReply::Json(WorkerResponse {
                id,
                ok: true,
                retained_token_count: None,
                vector: None,
                items: None,
                error_code: None,
            }),
        }));
        match handled {
            Ok(WorkerReply::Json(response)) => write_frame(&response)?,
            Ok(WorkerReply::Binary { kind, id, items }) => {
                if encode_binary_frame(kind, &id, &items, &mut binary_scratch)? {
                    write_binary_frame(&binary_scratch)?;
                } else if kind == BINARY_FRAME_KIND_SINGLE {
                    let encoded = items.into_iter().next().expect("single binary item");
                    write_frame(&WorkerResponse {
                        id,
                        ok: true,
                        retained_token_count: Some(encoded.retained_token_count),
                        vector: Some(encoded.vector),
                        items: None,
                        error_code: None,
                    })?;
                } else {
                    let json_items = items
                        .into_iter()
                        .map(|enc| WorkerBatchItem {
                            retained_token_count: enc.retained_token_count,
                            vector: enc.vector,
                        })
                        .collect();
                    write_frame(&WorkerResponse {
                        id,
                        ok: true,
                        retained_token_count: None,
                        vector: None,
                        items: Some(json_items),
                        error_code: None,
                    })?;
                }
            }
            Err(_) => write_frame(&WorkerResponse {
                id: request_id_after_panic(&line),
                ok: false,
                retained_token_count: None,
                vector: None,
                items: None,
                error_code: Some("NATIVE_PANIC_CONTAINED".to_owned()),
            })?,
        }
        if should_shutdown {
            break;
        }
    }
    std::panic::set_hook(default_hook);
    Ok(())
}

fn request_id_after_panic(frame: &[u8]) -> String {
    serde_json::from_slice::<serde_json::Value>(frame)
        .ok()
        .and_then(|value| {
            value
                .get("id")
                .and_then(|id| id.as_str())
                .map(str::to_owned)
        })
        .unwrap_or_default()
}

fn drain_to_newline(input: &mut impl BufRead) -> Result<()> {
    loop {
        let available = input.fill_buf().context("failed to drain worker frame")?;
        if available.is_empty() {
            return Ok(());
        }
        if let Some(position) = available.iter().position(|byte| *byte == b'\n') {
            input.consume(position + 1);
            return Ok(());
        }
        let length = available.len();
        input.consume(length);
    }
}

#[cfg(target_os = "linux")]
fn install_network_block() -> Result<()> {
    const BPF_LD: u16 = 0x00;
    const BPF_W: u16 = 0x00;
    const BPF_ABS: u16 = 0x20;
    const BPF_JMP: u16 = 0x05;
    const BPF_JEQ: u16 = 0x10;
    const BPF_K: u16 = 0x00;
    const BPF_RET: u16 = 0x06;
    const SECCOMP_RET_ALLOW: u32 = 0x7fff0000;
    const SECCOMP_RET_ERRNO: u32 = 0x00050000;
    const SECCOMP_MODE_FILTER: libc::c_ulong = 2;

    let denied_syscalls = [
        libc::SYS_socket,
        libc::SYS_socketpair,
        libc::SYS_connect,
        libc::SYS_bind,
        libc::SYS_listen,
        libc::SYS_accept,
        libc::SYS_accept4,
        libc::SYS_sendto,
        libc::SYS_sendmsg,
        libc::SYS_recvfrom,
        libc::SYS_recvmsg,
        libc::SYS_shutdown,
    ];
    let mut filters = Vec::<libc::sock_filter>::with_capacity(2 + denied_syscalls.len() * 2);
    filters.push(libc::sock_filter {
        code: BPF_LD | BPF_W | BPF_ABS,
        jt: 0,
        jf: 0,
        k: 0,
    });
    for syscall in denied_syscalls {
        filters.push(libc::sock_filter {
            code: BPF_JMP | BPF_JEQ | BPF_K,
            jt: 0,
            jf: 1,
            k: syscall as u32,
        });
        filters.push(libc::sock_filter {
            code: BPF_RET | BPF_K,
            jt: 0,
            jf: 0,
            k: SECCOMP_RET_ERRNO | libc::EPERM as u32,
        });
    }
    filters.push(libc::sock_filter {
        code: BPF_RET | BPF_K,
        jt: 0,
        jf: 0,
        k: SECCOMP_RET_ALLOW,
    });
    let program = libc::sock_fprog {
        len: u16::try_from(filters.len()).context("seccomp filter is too large")?,
        filter: filters.as_mut_ptr(),
    };
    let no_new_privileges = unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) };
    if no_new_privileges != 0 {
        return Err(io::Error::last_os_error()).context("failed to enable no-new-privileges");
    }
    let installed = unsafe {
        libc::prctl(
            libc::PR_SET_SECCOMP,
            SECCOMP_MODE_FILTER,
            &program as *const libc::sock_fprog,
        )
    };
    if installed != 0 {
        return Err(io::Error::last_os_error()).context("failed to install network seccomp filter");
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn install_network_block() -> Result<()> {
    bail!("network blocking is implemented only for the pinned Linux target")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_frame_encodes_exact_f32_bits_and_header() {
        let mut v0 = vec![0.0f32; EXPECTED_DIMENSION];
        v0[0] = -0.0;
        v0[1] = f32::from_bits(0x3f80_0001);
        v0[2] = f32::from_bits(0x0000_0001); // smallest positive subnormal
        v0[255] = -0.12345679;
        let mut v1 = vec![0.0f32; EXPECTED_DIMENSION];
        v1[0] = 1.0;
        let items = vec![
            StrictEncoding {
                vector: v0.clone(),
                retained_token_count: 17,
            },
            StrictEncoding {
                vector: v1.clone(),
                retained_token_count: 4096,
            },
        ];
        let mut buf = Vec::new();
        assert!(encode_binary_frame(BINARY_FRAME_KIND_BATCH, "potion-42", &items, &mut buf).unwrap());
        assert_eq!(&buf[0..4], b"PTF1");
        assert_eq!(buf[4], BINARY_FRAME_KIND_BATCH);
        assert_eq!(buf[5], 0);
        assert_eq!(u16::from_le_bytes([buf[6], buf[7]]), 9);
        assert_eq!(u32::from_le_bytes([buf[8], buf[9], buf[10], buf[11]]), 2);
        assert_eq!(
            u32::from_le_bytes([buf[12], buf[13], buf[14], buf[15]]),
            EXPECTED_DIMENSION as u32
        );
        assert_eq!(u32::from_le_bytes(buf[16..20].try_into().unwrap()), 17);
        assert_eq!(u32::from_le_bytes(buf[20..24].try_into().unwrap()), 4096);
        let vec_start = 16 + 8;
        for (idx, expected) in v0.iter().enumerate() {
            let off = vec_start + idx * 4;
            let actual = u32::from_le_bytes(buf[off..off + 4].try_into().unwrap());
            assert_eq!(actual, expected.to_bits(), "bit mismatch at v0[{idx}]");
        }
        let id_start = vec_start + 2 * EXPECTED_DIMENSION * 4;
        assert_eq!(&buf[id_start..], b"potion-42");
    }

    #[test]
    fn binary_frame_falls_back_on_oversized_id_or_empty_items() {
        let mut buf = Vec::new();
        assert!(!encode_binary_frame(BINARY_FRAME_KIND_BATCH, "potion-1", &[], &mut buf).unwrap());
        let item = StrictEncoding {
            vector: vec![0.0f32; EXPECTED_DIMENSION],
            retained_token_count: 1,
        };
        let long_id = "x".repeat(MAX_BINARY_REQUEST_ID_BYTES + 1);
        assert!(!encode_binary_frame(BINARY_FRAME_KIND_SINGLE, &long_id, &[item], &mut buf).unwrap());
    }
}
