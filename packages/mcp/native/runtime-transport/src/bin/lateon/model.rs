use crate::ort::Session;
use serde::Deserialize;
use std::path::Path;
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

type Result<T> = std::result::Result<T, String>;
pub(super) struct Tokens {
    pub(super) ids: Vec<i64>,
    pub(super) mask: Vec<i64>,
}
pub(super) struct Encoding<T> {
    pub(super) rows: Vec<T>,
    pub(super) count: usize,
}

pub(super) struct LateOn {
    model: Session,
    tokenizer: Tokenizer,
    profile: Profile,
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

impl LateOn {
    pub fn open(directory: &str, library: &str, mut profile: Profile) -> Result<Self> {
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

    pub(super) fn candidate_depth(&self) -> usize {
        self.profile.inference.candidate_depth
    }
    pub(super) fn token_limit(&self) -> usize {
        self.profile.execution.aggregate_request_token_limit
    }
    pub(super) fn query(&self, text: &str) -> Result<Encoding<f64>> {
        let raw = self.encode(&self.tokens(text, true)?, true)?;
        Ok(Encoding {
            rows: normalize(&raw.rows, self.profile.inference.embedding_dimensions)?,
            count: raw.count,
        })
    }
    pub(super) fn document_tokens(&self, text: &str) -> Result<Tokens> {
        self.tokens(text, false)
    }
    pub(super) fn document(&self, tokens: &Tokens) -> Result<Encoding<f32>> {
        self.encode(tokens, false)
    }
    pub(super) fn score(&self, query: &Encoding<f64>, doc: &Encoding<f32>) -> Result<f64> {
        score(
            &query.rows,
            &doc.rows,
            self.profile.inference.embedding_dimensions,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scores_keep_negative_maxima_and_skip_empty_documents() {
        assert_eq!(score(&[1., 0.], &[-2., 0.], 2).unwrap(), -1.);
        assert_eq!(score(&[1., 0.], &[], 2).unwrap(), 0.);
        assert!(normalize(&[0., 0.], 2).is_err());
    }
}
