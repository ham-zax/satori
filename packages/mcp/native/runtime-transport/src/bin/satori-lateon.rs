//! Private, single-session LateOn child. Only text and ranked scores cross IPC.
#[path = "lateon/ort.rs"]
mod ort;
#[path = "lateon/rank.rs"]
mod rank;
use serde::Deserialize;
use serde_json::json;
use std::io::{self, BufRead, Read, Write};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    mpsc,
};

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Message {
    Rerank {
        request_id: u64,
        query: String,
        documents: Vec<String>,
        identities: Vec<String>,
    },
    Cancel {
        request_id: u64,
    },
}

// Bound malformed input before allocating the JSON tree. Each frame is one
// request, never a stream of model tensors.
fn frame(input: &mut impl BufRead) -> Result<Option<Vec<u8>>, String> {
    let mut bytes = Vec::new();
    input
        .take(16 * 1024 * 1024)
        .read_until(b'\n', &mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.is_empty() {
        return Ok(None);
    }
    if bytes.last() != Some(&b'\n') {
        return Err("oversized or truncated LateOn frame".into());
    }
    Ok(Some(bytes))
}
fn reply(value: serde_json::Value) -> Result<(), String> {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}")
        .and_then(|_| out.flush())
        .map_err(|e| e.to_string())
}

fn main() -> Result<(), String> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [parent, library, directory, lanes] = &args[..] else {
        return Err("invalid worker arguments".into());
    };
    // SAFETY: Linux prctl takes a signal number and no pointers for PDEATHSIG.
    // Recheck the parent after registration to close the early-disconnect race.
    if unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) } != 0
        || unsafe { libc::getppid() }.to_string() != *parent
    {
        return Err("lost worker parent".into());
    }
    let mut set = std::mem::MaybeUninit::<libc::cpu_set_t>::uninit();
    // SAFETY: sched_getaffinity initializes the supplied mask on success.
    let affinity = unsafe {
        if libc::sched_getaffinity(0, std::mem::size_of_val(&set), set.as_mut_ptr()) != 0 {
            return Err("cannot read CPU affinity".into());
        }
        libc::CPU_COUNT(&set.assume_init()) as u32
    };
    let callers = lanes.parse::<u32>().map_err(|e| e.to_string())?;
    if !(1..=4).contains(&callers) || callers > affinity {
        return Err("invalid caller count".into());
    }
    let mut input = io::stdin().lock();
    let profile = serde_json::from_slice(&frame(&mut input)?.ok_or("missing profile")?)
        .map_err(|e| e.to_string())?;
    let mut engine = rank::Engine::open(directory, library, profile, callers as usize)?;
    reply(
        json!({"encoderSessions":1,"concurrentCallers":callers,"intraOpThreads":1,"cpuMemArena":true,"affinityCpuCount":affinity}),
    )?;
    let cancelled = AtomicU64::new(0);
    // Keep the reader responsive to cancellation while ORT is running. The
    // engine serializes requests and owns the operation deadline.
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::scope(|scope| {
        let flag = &cancelled;
        let worker = scope.spawn(move || {
            while let Ok(Message::Rerank {
                request_id,
                query,
                documents,
                identities,
            }) = rx.recv()
            {
                let stop = || flag.load(Ordering::Acquire) == request_id;
                let response = match engine.rank(query, documents, identities, stop) {
                    Ok(rows) => json!({"type":"result","requestId":request_id,"results":rows}),
                    Err(_) if stop() => json!({"type":"cancelled","requestId":request_id}),
                    Err(message) => {
                        json!({"type":"error","requestId":request_id,"message":message})
                    }
                };
                reply(response)?;
            }
            Ok::<_, String>(())
        });
        while let Some(bytes) = frame(&mut input)? {
            match serde_json::from_slice(&bytes).map_err(|e| e.to_string())? {
                Message::Cancel { request_id } => cancelled.store(request_id, Ordering::Release),
                job => tx
                    .try_send(job)
                    .map_err(|_| "overlapping LateOn requests")?,
            }
        }
        drop(tx);
        worker.join().map_err(|_| "ranking thread failed")?
    })
}
