#[path = "model.rs"]
mod model;
use model::{Encoding, LateOn, Profile, Tokens};
use serde::Serialize;
use std::{collections::HashMap, hash::Hash, sync::Arc};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    index: usize,
    relevance_score: f64,
}

type Text = Arc<str>;
type Result<T> = std::result::Result<T, String>;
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
    model: LateOn,
    callers: usize,
    queries: Cache<Text, Arc<Encoding<f64>>>,
    documents: Cache<Text, Encoding<f32>>,
    scores: Cache<(Text, Text), (f64, usize)>,
}

impl Engine {
    pub fn open(directory: &str, library: &str, profile: Profile, callers: usize) -> Result<Self> {
        Ok(Self {
            model: LateOn::open(directory, library, profile)?,
            callers,
            queries: Cache::new(64, 16 << 20),
            documents: Cache::new(usize::MAX, 64 << 20),
            scores: Cache::new(4096, 16 << 20),
        })
    }
    pub fn rank(
        &mut self,
        query: String,
        documents: Vec<String>,
        identities: Vec<String>,
        cancelled: impl Fn() -> bool + Sync,
    ) -> Result<Vec<Row>> {
        if documents.len() != identities.len() || documents.len() > self.model.candidate_depth() {
            return Err("invalid candidate set".into());
        }
        if cancelled() {
            return Err("cancelled".into());
        }
        let key: Text = query.into();
        let q = if let Some(cached) = self.queries.get(&key) {
            cached.clone()
        } else {
            Arc::new(self.model.query(&key)?)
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
                let value = self.model.score(&q, cached)?;
                results[index] = value;
                total += cached.count;
                writes.push((doc, value, cached.count, None));
            } else if let Some(job) = groups.iter_mut().find(|j| j.text == doc) {
                job.indices.push(index);
                total += job.tokens.ids.len();
            } else {
                let tokens = self.model.document_tokens(&doc)?;
                total += tokens.ids.len();
                groups.push(Job {
                    text: doc,
                    tokens,
                    indices: vec![index],
                });
            }
        }
        if total > self.model.token_limit() {
            return Err("LateOn aggregate token limit exceeded".into());
        }
        groups.sort_by_key(|job| std::cmp::Reverse(job.tokens.ids.len()));
        while !groups.is_empty() {
            if cancelled() {
                return Err("cancelled".into());
            }
            let mut wave = next_wave(&mut groups, self.callers, TOKEN_BUDGET);
            let compute = |job: Job| -> Result<_> {
                if cancelled() {
                    return Err("cancelled".into());
                }
                let doc = self.model.document(&job.tokens)?;
                let value = self.model.score(&q, &doc)?;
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

// Attention workspace grows roughly quadratically. Two 1024-token documents
// fit together. A document over budget always makes progress on its own.
const TOKEN_BUDGET: usize = 2 * 1024 * 1024;
fn cost(tokens: usize) -> usize {
    tokens * tokens
}

fn next_wave(groups: &mut Vec<Job>, callers: usize, mut budget: usize) -> Vec<Job> {
    let mut wave = Vec::new();
    while wave.len() < callers {
        let Some(i) = groups
            .iter()
            .position(|j| wave.is_empty() || cost(j.tokens.ids.len()) <= budget)
        else {
            break;
        };
        let job = groups.remove(i);
        budget = budget.saturating_sub(cost(job.tokens.ids.len()));
        wave.push(job);
    }
    wave
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn waves_respect_attention_budget_affinity_and_progress() {
        const TOKEN_BUDGET: usize = 4 * 512 * 512;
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
            next_wave(&mut jobs, callers, TOKEN_BUDGET)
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
    fn production_budget_pairs_long_documents_and_serializes_oversized_inputs() {
        let mut jobs = [2047, 1024, 1024, 1024, 1024, 512, 512, 512, 512]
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
        for expected in [1, 2, 2, 4] {
            assert_eq!(next_wave(&mut jobs, 4, TOKEN_BUDGET).len(), expected);
        }
        assert!(jobs.is_empty());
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
}
