use super::ort::Session;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, hash::Hash, path::Path, sync::Arc};
use tokenizers::Tokenizer;

#[derive(Deserialize)]
pub struct Profile {
    inference: Inference,
    execution: Execution,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Execution {
    aggregate_request_token_limit: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Inference {
    model_path: String,
    input_ids_name: String,
    attention_mask_name: String,
    output_name: String,
    embedding_dimensions: usize,
    query_prefix: String,
    document_prefix: String,
    lowercase: bool,
    query_token_limit: usize,
    document_token_limit: usize,
    document_skip_token_ids: Vec<u32>,
    candidate_depth: usize,
}
#[derive(Deserialize)]
struct TokenizerConfig {
    model_max_length: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    index: usize,
    relevance_score: f64,
}

type Text = Arc<str>;
type Result<T> = std::result::Result<T, String>;
struct Tokens {
    ids: Vec<i64>,
    mask: Vec<i64>,
}
struct Encoding<T> {
    rows: Vec<T>,
    count: usize,
}

// Keys compare the actual text. Charge key bytes too, so a long input cannot
// retain unbounded strings in the score cache after vector eviction.
struct Cache<K, V> {
    entries: HashMap<K, (V, usize, u64)>,
    clock: u64,
    bytes: usize,
    limit: usize,
    capacity: usize,
}
impl<K: Eq + Hash + Clone, V> Cache<K, V> {
    fn new(limit: usize, capacity: usize) -> Self {
        Self {
            entries: HashMap::new(),
            clock: 0,
            bytes: 0,
            limit,
            capacity,
        }
    }
    fn get(&mut self, key: &K) -> Option<&V> {
        let (v, _, stamp) = self.entries.get_mut(key)?;
        self.clock += 1;
        *stamp = self.clock;
        Some(v)
    }
    fn put(&mut self, key: K, value: V, bytes: usize) {
        if bytes > self.capacity {
            return;
        }
        if let Some((_, old, _)) = self.entries.remove(&key) {
            self.bytes -= old
        }
        while self.bytes + bytes > self.capacity || self.entries.len() >= self.limit {
            let oldest = self
                .entries
                .iter()
                .min_by_key(|(_, (_, _, stamp))| *stamp)
                .unwrap()
                .0
                .clone();
            self.bytes -= self.entries.remove(&oldest).unwrap().1;
        }
        self.clock += 1;
        self.entries.insert(key, (value, bytes, self.clock));
        self.bytes += bytes;
    }
}

pub struct Engine {
    model: Session,
    tokenizer: Tokenizer,
    profile: Profile,
    callers: usize,
    queries: Cache<Text, Arc<Encoding<f64>>>,
    documents: Cache<Text, Encoding<f32>>,
    scores: Cache<(Text, Text), (f64, usize)>,
}

fn normalize(rows: &[f32], width: usize) -> Result<Vec<f64>> {
    let mut output = Vec::with_capacity(rows.len());
    for row in rows.chunks_exact(width) {
        let mut norm = 0.;
        for &x in row {
            let v = f64::from(x);
            norm += v * v;
        }
        let norm = norm.sqrt();
        if norm == 0. || !norm.is_finite() {
            return Err("non-normalizable LateOn vector".into());
        }
        output.extend(row.iter().map(|&v| f64::from(v) / norm));
    }
    Ok(output)
}

fn score(query: &[f64], doc: &[f32], width: usize) -> Result<f64> {
    if query.is_empty() || doc.is_empty() {
        return Ok(0.);
    }
    let vectors = normalize(doc, width)?;
    let mut sum = 0.;
    for q in query.chunks_exact(width) {
        let mut best = f64::NEG_INFINITY;
        for d in vectors.chunks_exact(width) {
            // Preserve the left-to-right Float64 operations used by MaxSim.
            let mut dot = 0.;
            for (a, b) in q.iter().zip(d) {
                dot += a * b;
            }
            best = best.max(dot);
        }
        sum += best;
    }
    Ok(sum)
}

impl Engine {
    pub fn open(
        directory: &str,
        library: &str,
        mut profile: Profile,
        callers: usize,
    ) -> Result<Self> {
        let dir = Path::new(directory);
        let p = &mut profile.inference;
        let config: TokenizerConfig = serde_json::from_reader(
            std::fs::File::open(dir.join("tokenizer_config.json")).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        p.query_token_limit = p.query_token_limit.min(config.model_max_length);
        p.document_token_limit = p.document_token_limit.min(config.model_max_length);
        if p.embedding_dimensions != 48
            || p.candidate_depth > 24
            || p.query_token_limit > 256
            || p.document_token_limit > 2048
            || config.model_max_length == 0
        {
            return Err("unsupported LateOn profile".into());
        }
        tokenizers::parallelism::set_parallelism(false);
        let mut tokenizer =
            Tokenizer::from_file(dir.join("tokenizer.json")).map_err(|e| e.to_string())?;
        // JS slices after special tokens are inserted. Built-in truncation
        // reserves the final separator and changes the last retained token.
        tokenizer.with_truncation(None).map_err(|e| e.to_string())?;
        tokenizer.with_padding(None);
        let model = Session::new(
            library,
            dir.join(&p.model_path)
                .to_str()
                .ok_or("invalid model path")?,
            &p.input_ids_name,
            &p.attention_mask_name,
            &p.output_name,
            p.embedding_dimensions,
        )?;
        Ok(Self {
            model,
            tokenizer,
            profile,
            callers,
            queries: Cache::new(64, 16 << 20),
            documents: Cache::new(usize::MAX, 64 << 20),
            scores: Cache::new(4096, 16 << 20),
        })
    }
    fn tokens(&self, text: &str, query: bool) -> Result<Tokens> {
        let p = &self.profile.inference;
        let (prefix, limit) = if query {
            (&p.query_prefix, p.query_token_limit)
        } else {
            (&p.document_prefix, p.document_token_limit)
        };
        let mut input = prefix.clone();
        if p.lowercase {
            input.push_str(&text.to_lowercase())
        } else {
            input.push_str(text)
        }
        let encoded = self
            .tokenizer
            .encode_fast(input, true)
            .map_err(|e| e.to_string())?;
        let n = encoded.len().min(limit);
        if n == 0 {
            return Err("empty LateOn encoding".into());
        }
        Ok(Tokens {
            ids: encoded.get_ids()[..n]
                .iter()
                .map(|&x| i64::from(x))
                .collect(),
            mask: encoded.get_attention_mask()[..n]
                .iter()
                .map(|&x| i64::from(x))
                .collect(),
        })
    }

    fn encode(&self, tokens: &Tokens, query: bool) -> Result<Encoding<f32>> {
        let p = &self.profile.inference;
        let mut rows = self.model.run(&tokens.ids, &tokens.mask)?;
        let width = p.embedding_dimensions;
        let mut kept = 0;
        for (i, &id) in tokens.ids.iter().enumerate() {
            if tokens.mask[i] != 0 && (query || !p.document_skip_token_ids.contains(&(id as u32))) {
                if i != kept {
                    rows.copy_within(i * width..(i + 1) * width, kept * width);
                }
                kept += 1;
            }
        }
        rows.truncate(kept * width);
        Ok(Encoding {
            rows,
            count: tokens.ids.len(),
        })
    }

    pub fn rank(
        &mut self,
        query: String,
        documents: Vec<String>,
        identities: Vec<String>,
        cancelled: impl Fn() -> bool + Sync,
    ) -> Result<Vec<Row>> {
        let p = &self.profile.inference;
        if documents.len() != identities.len() || documents.len() > p.candidate_depth {
            return Err("invalid candidate set".into());
        }
        if cancelled() {
            return Err("cancelled".into());
        }
        let key: Text = query.into();
        let width = p.embedding_dimensions;
        let q = if let Some(cached) = self.queries.get(&key) {
            cached.clone()
        } else {
            let raw = self.encode(&self.tokens(&key, true)?, true)?;
            Arc::new(Encoding {
                rows: normalize(&raw.rows, width)?,
                count: raw.count,
            })
        };
        let mut total = q.count;
        let mut results = vec![0.; documents.len()];
        let mut groups: Vec<Job> = Vec::new();
        let mut writes = Vec::new();
        for (index, text) in documents.into_iter().enumerate() {
            if cancelled() {
                return Err("cancelled".into());
            }
            let doc: Text = text.into();
            let pair = (key.clone(), doc.clone());
            if let Some(&(value, count)) = self.scores.get(&pair) {
                results[index] = value;
                total += count;
            } else if let Some(cached) = self.documents.get(&doc) {
                let value = score(&q.rows, &cached.rows, width)?;
                results[index] = value;
                total += cached.count;
                writes.push((doc, value, cached.count, None));
            } else if let Some(job) = groups.iter_mut().find(|j| j.text == doc) {
                job.indices.push(index);
                total += job.tokens.ids.len();
            } else {
                let tokens = self.tokens(&doc, false)?;
                total += tokens.ids.len();
                groups.push(Job {
                    text: doc,
                    tokens,
                    indices: vec![index],
                });
            }
        }
        if total > self.profile.execution.aggregate_request_token_limit {
            return Err("LateOn aggregate token limit exceeded".into());
        }
        groups.sort_by_key(|job| std::cmp::Reverse(job.tokens.ids.len()));
        while !groups.is_empty() {
            if cancelled() {
                return Err("cancelled".into());
            }
            let mut wave = next_wave(&mut groups, self.callers);
            let compute = |job: Job| -> Result<_> {
                if cancelled() {
                    return Err("cancelled".into());
                }
                let doc = self.encode(&job.tokens, false)?;
                let value = score(&q.rows, &doc.rows, width)?;
                Ok((job, doc, value))
            };
            let completed = std::thread::scope(|scope| -> Result<Vec<_>> {
                let first = wave.remove(0);
                let handles: Vec<_> = wave
                    .into_iter()
                    .map(|job| scope.spawn(move || compute(job)))
                    .collect();
                let mut batch = vec![compute(first)?];
                for h in handles {
                    batch.push(h.join().map_err(|_| "LateOn lane failed")??);
                }
                Ok(batch)
            })?;
            for (job, doc, value) in completed {
                for index in job.indices {
                    results[index] = value;
                }
                writes.push((job.text, value, doc.count, Some(doc)));
            }
        }
        let mut rows: Vec<Row> = results
            .into_iter()
            .enumerate()
            .map(|(index, relevance_score)| Row {
                index,
                relevance_score,
            })
            .collect();
        // JS string ordering compares UTF-16 code units, including astral symbols.
        rows.sort_by(|a, b| {
            b.relevance_score
                .partial_cmp(&a.relevance_score)
                .unwrap()
                .then_with(|| {
                    identities[a.index]
                        .encode_utf16()
                        .cmp(identities[b.index].encode_utf16())
                })
        });
        if cancelled() {
            return Err("cancelled".into());
        }
        self.queries
            .put(key.clone(), q.clone(), key.len() + 8 * q.rows.len());
        for (doc, value, count, encoding) in writes {
            if let Some(encoded) = encoding {
                // Charge the normalized footprint just as the original LRU did.
                let bytes =
                    256 + doc.len() + (encoded.rows.len() * 8).max(encoded.rows.capacity() * 4);
                self.documents.put(doc.clone(), encoded, bytes);
            }
            let bytes = key.len() + doc.len();
            self.scores.put((key.clone(), doc), (value, count), bytes);
        }
        Ok(rows)
    }
}

struct Job {
    text: Text,
    tokens: Tokens,
    indices: Vec<usize>,
}

// Attention workspace grows roughly quadratically. Four 512-token requests
// share a budget with one 1024-token request. Longer inputs always run alone.
const TOKEN_BUDGET: usize = 4 * 512 * 512;
fn cost(tokens: usize) -> usize {
    (tokens * tokens).min(TOKEN_BUDGET)
}

fn next_wave(groups: &mut Vec<Job>, callers: usize) -> Vec<Job> {
    let mut budget = TOKEN_BUDGET;
    let mut wave = Vec::new();
    while wave.len() < callers {
        let Some(i) = groups
            .iter()
            .position(|j| cost(j.tokens.ids.len()) <= budget)
        else {
            break;
        };
        let job = groups.remove(i);
        budget -= cost(job.tokens.ids.len());
        wave.push(job);
    }
    wave
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn waves_respect_attention_budget_affinity_and_progress() {
        let mut jobs: Vec<_> = [2047, 1024, 768, 512, 512, 512, 512, 512, 256]
            .into_iter()
            .map(|n| Job {
                text: "".into(),
                tokens: Tokens {
                    ids: vec![0; n],
                    mask: vec![],
                },
                indices: vec![],
            })
            .collect();
        let mut take = |callers| {
            next_wave(&mut jobs, callers)
                .into_iter()
                .map(|j| j.tokens.ids.len())
                .collect::<Vec<_>>()
        };
        assert_eq!(take(4), [2047]);
        assert_eq!(take(4), [1024]);
        assert_eq!(take(4), [768, 512, 256]);
        assert_eq!(take(2), [512, 512]);
        assert_eq!(take(4), [512, 512]);
        assert_eq!(cost(512) * 4, TOKEN_BUDGET);
    }
    #[test]
    fn cache_evicts_least_recent_key_by_bytes_and_count() {
        let mut cache = Cache::new(2, 10);
        cache.put("a", 1, 4);
        cache.put("b", 2, 4);
        assert_eq!(cache.get(&"a"), Some(&1));
        cache.put("c", 3, 5);
        assert_eq!(cache.get(&"b"), None);
        cache.put("a", 4, 6);
        assert_eq!(cache.get(&"c"), None);
        assert_eq!(cache.get(&"a"), Some(&4));
    }
    #[test]
    fn scores_keep_negative_maxima_and_skip_empty_documents() {
        assert_eq!(score(&[1., 0.], &[-2., 0.], 2).unwrap(), -1.);
        assert_eq!(score(&[1., 0.], &[], 2).unwrap(), 0.);
        assert!(normalize(&[0., 0.], 2).is_err());
    }
}
