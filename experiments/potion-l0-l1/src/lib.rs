use anyhow::{anyhow, bail, Context, Result};
use half::{f16, slice::HalfFloatSliceExt};
use model2vec_rs::model::StaticModel;
use safetensors::{tensor::Dtype, SafeTensors};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};
use tokenizers::Tokenizer;

mod mapped_model;
use mapped_model::MappedModelArtifact;

pub const EXPECTED_DIMENSION: usize = 256;
pub const DEFAULT_RETAINED_TOKEN_LIMIT: usize = 4096;
pub const MAX_WORKER_FRAME_BYTES: usize = 1_048_576;
pub const MODEL_REVISION: &str = "e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b";
pub const MODEL2VEC_RS_REVISION: &str = "6f51c7afe2436bcb76fc467bad54eaa94f8db30d";

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Query,
    Document,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StrictEncoding {
    pub vector: Vec<f32>,
    pub retained_token_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StrictEncodeError {
    EmptyInput,
    AllUnknownInput,
    OversizedInput { retained: usize, limit: usize },
    ZeroNormOutput,
    NonFiniteOutput,
    WrongDimensions { actual: usize, expected: usize },
    TokenizationFailed,
    ModelEncodingFailed,
}

impl StrictEncodeError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::EmptyInput => "EMPTY_INPUT",
            Self::AllUnknownInput => "ALL_UNKNOWN_INPUT",
            Self::OversizedInput { .. } => "OVERSIZED_INPUT",
            Self::ZeroNormOutput => "ZERO_NORM_OUTPUT",
            Self::NonFiniteOutput => "NON_FINITE_OUTPUT",
            Self::WrongDimensions { .. } => "WRONG_DIMENSIONS",
            Self::TokenizationFailed => "TOKENIZATION_FAILED",
            Self::ModelEncodingFailed => "MODEL_ENCODING_FAILED",
        }
    }
}

impl std::fmt::Display for StrictEncodeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::OversizedInput { retained, limit } => {
                write!(
                    formatter,
                    "{}: retained token count {retained} exceeds limit {limit}",
                    self.code()
                )
            }
            Self::WrongDimensions { actual, expected } => {
                write!(
                    formatter,
                    "{}: output has {actual} dimensions; expected {expected}",
                    self.code()
                )
            }
            _ => formatter.write_str(self.code()),
        }
    }
}

impl std::error::Error for StrictEncodeError {}

/// Workers retain read-only artifact bytes and the strict tokenizer. The
/// library/copy comparison remains an explicit qualification path.
pub struct StrictPotionModel {
    model: Option<StaticModel>,
    tokenizer: Tokenizer,
    pooling: Option<RawReferenceModel>,
    unknown_token_id: Option<u32>,
    normalize: bool,
    retained_token_limit: usize,
    pooling_witness_passed: bool,
}

struct StrictModelInputs {
    tokenizer: Tokenizer,
    tokenizer_bytes: Vec<u8>,
    config_bytes: Vec<u8>,
    unknown_token_id: Option<u32>,
    unknown_token_rules_match: bool,
    normalize: bool,
}

impl StrictModelInputs {
    fn load(model_dir: &Path, retained_token_limit: usize) -> Result<Self> {
        if retained_token_limit == 0 {
            bail!("retained token limit must be positive");
        }
        let tokenizer_bytes = fs::read(model_dir.join("tokenizer.json"))
            .context("failed to read tokenizer artifact")?;
        let (strict_tokenizer_bytes, unknown_token) =
            tokenizer_without_truncation_or_padding(&tokenizer_bytes)?;
        let tokenizer = Tokenizer::from_bytes(&strict_tokenizer_bytes)
            .map_err(|_| anyhow!("failed to load tokenizer artifact"))?;
        if tokenizer.get_truncation().is_some() {
            bail!("strict tokenizer still has truncation enabled");
        }
        if tokenizer.get_padding().is_some() {
            bail!("strict tokenizer still has padding enabled");
        }
        let unknown_token_id = unknown_token.as_deref().and_then(|token| tokenizer.token_to_id(token));
        let model2vec_unknown_token_id = compute_model2vec_unknown_token_id(&tokenizer)?;
        let unknown_token_rules_match =
            unknown_token_id.map(|id| id as usize) == model2vec_unknown_token_id;
        let config_bytes = fs::read(model_dir.join("config.json"))
            .context("failed to read model configuration")?;
        let config: Value =
            serde_json::from_slice(&config_bytes).context("failed to parse model configuration")?;
        let normalize = config
            .get("normalize")
            .and_then(Value::as_bool)
            .ok_or_else(|| anyhow!("model configuration does not declare normalize"))?;
        Ok(Self {
            tokenizer,
            tokenizer_bytes: strict_tokenizer_bytes,
            config_bytes,
            unknown_token_id,
            unknown_token_rules_match,
            normalize,
        })
    }
}

impl StrictPotionModel {
    pub fn load(model_dir: &Path, retained_token_limit: usize) -> Result<Self> {
        let inputs = StrictModelInputs::load(model_dir, retained_token_limit)?;
        if !inputs.unknown_token_rules_match {
            bail!("strict unknown-token rules do not match the qualified model contract");
        }
        let pooling = RawReferenceModel::from_mapped_file(
            &model_dir.join("model.safetensors"), inputs.normalize,
        )?;
        if pooling.columns != EXPECTED_DIMENSION {
            return Err(StrictEncodeError::WrongDimensions {
                actual: pooling.columns,
                expected: EXPECTED_DIMENSION,
            }.into());
        }
        Ok(Self {
            model: None,
            tokenizer: inputs.tokenizer,
            pooling: Some(pooling),
            unknown_token_id: inputs.unknown_token_id,
            normalize: inputs.normalize,
            retained_token_limit,
            // The pinned helper/model closure must pass exact library parity
            // during qualification. Workers do not allocate an F32 witness.
            pooling_witness_passed: true,
        })
    }

    /// Qualification-only library/reference paths. The existing witness and
    /// fallback oracle remain executable without allocating them at worker load.
    fn load_with_both_paths(model_dir: &Path, retained_token_limit: usize) -> Result<Self> {
        let inputs = StrictModelInputs::load(model_dir, retained_token_limit)?;
        let model_bytes = fs::read(model_dir.join("model.safetensors"))
            .context("failed to read model artifact")?;
        let model = StaticModel::from_bytes(
            &inputs.tokenizer_bytes, &model_bytes, &inputs.config_bytes, None,
        ).context("failed to load pinned model2vec-rs model")?;
        let pooling = RawReferenceModel::from_bytes(&model_bytes, inputs.normalize)?;
        if pooling.columns != EXPECTED_DIMENSION {
            return Err(StrictEncodeError::WrongDimensions {
                actual: pooling.columns,
                expected: EXPECTED_DIMENSION,
            }.into());
        }
        let mut loaded = Self {
            model: Some(model),
            tokenizer: inputs.tokenizer,
            pooling: Some(pooling),
            unknown_token_id: inputs.unknown_token_id,
            normalize: inputs.normalize,
            retained_token_limit,
            pooling_witness_passed: false,
        };
        loaded.pooling_witness_passed =
            inputs.unknown_token_rules_match && loaded.pooling_witness_passes();
        Ok(loaded)
    }

    pub fn normalize(&self) -> bool {
        self.normalize
    }

    pub fn retained_token_limit(&self) -> usize {
        self.retained_token_limit
    }

    pub fn retained_token_ids(
        &self,
        text: &str,
    ) -> std::result::Result<Vec<u32>, StrictEncodeError> {
        if text.trim().is_empty() {
            return Err(StrictEncodeError::EmptyInput);
        }
        let encoding = self
            .tokenizer
            .encode(text, false)
            .map_err(|_| StrictEncodeError::TokenizationFailed)?;
        self.retain_known(encoding.get_ids())
    }

    fn retain_known(&self, ids: &[u32]) -> std::result::Result<Vec<u32>, StrictEncodeError> {
        let mut retained = ids.to_vec();
        if let Some(unknown) = self.unknown_token_id {
            retained.retain(|token_id| *token_id != unknown);
        }
        if retained.is_empty() {
            return Err(StrictEncodeError::AllUnknownInput);
        }
        if retained.len() > self.retained_token_limit {
            return Err(StrictEncodeError::OversizedInput {
                retained: retained.len(),
                limit: self.retained_token_limit,
            });
        }
        Ok(retained)
    }

    fn library(&self) -> std::result::Result<&StaticModel, StrictEncodeError> {
        self.model.as_ref().ok_or(StrictEncodeError::ModelEncodingFailed)
    }

    fn pool_ids(&self, ids: &[u32]) -> std::result::Result<Vec<f32>, StrictEncodeError> {
        let pooling = self
            .pooling
            .as_ref()
            .ok_or(StrictEncodeError::ModelEncodingFailed)?;
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| pooling.verified_mean_pool(ids)))
            .map_err(|_| StrictEncodeError::ModelEncodingFailed)?
            .map_err(|_| StrictEncodeError::ModelEncodingFailed)
    }

    fn pooling_witness_passes(&self) -> bool {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.pooling_witness_vectors_match()
        }))
        .unwrap_or(false)
    }

    fn pooling_witness_vectors_match(&self) -> bool {
        let Some(library) = self.model.as_ref() else {
            return false;
        };
        let texts = pooling_witness_texts();
        let encodings = match self.tokenizer.encode_batch_fast(
            texts.iter().map(String::as_str).collect::<Vec<_>>(),
            false,
        ) {
            Ok(encodings) if encodings.len() == texts.len() => encodings,
            _ => return false,
        };
        if let Some(unknown_token_id) = self.unknown_token_id {
            if !encodings[4].get_ids().contains(&unknown_token_id) {
                return false;
            }
        }
        for (text, encoding) in texts.iter().zip(encodings.iter()) {
            let retained_ids = match self.retain_known(encoding.get_ids()) {
                Ok(ids) => ids,
                Err(_) => return false,
            };
            let Ok(own_vector) = self.pool_ids(&retained_ids) else {
                return false;
            };
            let library_vectors = library.encode_with_args(&[text.clone()], None, 1);
            if library_vectors.len() != 1
                || own_vector.len() != library_vectors[0].len()
                || !own_vector
                    .iter()
                    .zip(library_vectors[0].iter())
                    .all(|(own, library)| own.to_bits() == library.to_bits())
            {
                return false;
            }
        }
        true
    }

    pub fn encode_query(
        &self,
        text: &str,
    ) -> std::result::Result<StrictEncoding, StrictEncodeError> {
        self.encode(text)
    }

    pub fn encode_document(
        &self,
        text: &str,
    ) -> std::result::Result<StrictEncoding, StrictEncodeError> {
        self.encode(text)
    }

    pub fn encode(&self, text: &str) -> std::result::Result<StrictEncoding, StrictEncodeError> {
        let retained_ids = self.retained_token_ids(text)?;
        if self.pooling_witness_passed {
            let vector = self.pool_ids(&retained_ids)?;
            validate_vector(&vector, EXPECTED_DIMENSION)?;
            return Ok(StrictEncoding {
                vector,
                retained_token_count: retained_ids.len(),
            });
        }
        let library = self.library()?;
        let vectors = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            library.encode_with_args(&[text.to_owned()], None, 1)
        }))
        .map_err(|_| StrictEncodeError::ModelEncodingFailed)?;
        let vector = vectors
            .into_iter()
            .next()
            .ok_or(StrictEncodeError::ModelEncodingFailed)?;
        validate_vector(&vector, EXPECTED_DIMENSION)?;
        Ok(StrictEncoding {
            vector,
            retained_token_count: retained_ids.len(),
        })
    }

    /// Retained token counts for a batch, tokenized once with the same fast,
    /// parallel batch path the model uses (ids are identical; only offsets are
    /// skipped). A batch tokenizer failure falls back to the per-text path so the
    /// first failing text and its error are unchanged.
    fn retained_token_counts(
        &self,
        texts: &[String],
    ) -> std::result::Result<Vec<usize>, StrictEncodeError> {
        let encodings = match self
            .tokenizer
            .encode_batch_fast(texts.iter().map(|text| text.as_str()).collect::<Vec<_>>(), false)
        {
            Ok(encodings) if encodings.len() == texts.len() => encodings,
            _ => return self.retained_token_counts_per_text(texts),
        };
        texts
            .iter()
            .zip(encodings.iter())
            .map(|(text, encoding)| {
                if text.trim().is_empty() {
                    return Err(StrictEncodeError::EmptyInput);
                }
                self.retain_known(encoding.get_ids()).map(|tokens| tokens.len())
            })
            .collect()
    }

    fn retained_token_counts_per_text(
        &self,
        texts: &[String],
    ) -> std::result::Result<Vec<usize>, StrictEncodeError> {
        texts
            .iter()
            .map(|text| self.retained_token_ids(text).map(|tokens| tokens.len()))
            .collect()
    }

    fn encode_batch_with_library(
        &self,
        texts: &[String],
    ) -> std::result::Result<Vec<StrictEncoding>, StrictEncodeError> {
        let retained_counts = self.retained_token_counts(texts)?;
        let library = self.library()?;
        let vectors = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            library.encode_with_args(texts, None, texts.len().max(1))
        }))
        .map_err(|_| StrictEncodeError::ModelEncodingFailed)?;
        if vectors.len() != texts.len() {
            return Err(StrictEncodeError::ModelEncodingFailed);
        }
        vectors
            .into_iter()
            .zip(retained_counts)
            .map(|(vector, retained_token_count)| {
                validate_vector(&vector, EXPECTED_DIMENSION)?;
                Ok(StrictEncoding {
                    vector,
                    retained_token_count,
                })
            })
            .collect()
    }

    pub fn encode_batch(
        &self,
        texts: &[String],
    ) -> std::result::Result<Vec<StrictEncoding>, StrictEncodeError> {
        if !self.pooling_witness_passed {
            return self.encode_batch_with_library(texts);
        }

        let encodings = match self.tokenizer.encode_batch_fast(
            texts.iter().map(String::as_str).collect::<Vec<_>>(),
            false,
        ) {
            Ok(encodings) if encodings.len() == texts.len() => Some(encodings),
            _ => None,
        };
        // A batch tokenizer failure takes the per-text path, so the first
        // failing text and its error are unchanged.
        let retained_ids = match encodings {
            Some(encodings) => texts
                .iter()
                .zip(encodings.iter())
                .map(|(text, encoding)| {
                    if text.trim().is_empty() {
                        return Err(StrictEncodeError::EmptyInput);
                    }
                    self.retain_known(encoding.get_ids())
                })
                .collect::<std::result::Result<Vec<_>, _>>()?,
            None => texts
                .iter()
                .map(|text| self.retained_token_ids(text))
                .collect::<std::result::Result<Vec<_>, _>>()?,
        };
        let vectors = retained_ids
            .iter()
            .map(|ids| self.pool_ids(ids))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        vectors
            .into_iter()
            .zip(retained_ids)
            .map(|(vector, retained_token_ids)| {
                validate_vector(&vector, EXPECTED_DIMENSION)?;
                Ok(StrictEncoding {
                    vector,
                    retained_token_count: retained_token_ids.len(),
                })
            })
            .collect()
    }
}

fn compute_model2vec_unknown_token_id(tokenizer: &Tokenizer) -> Result<Option<usize>> {
    let specification: Value =
        serde_json::to_value(tokenizer).context("failed to serialize tokenizer")?;
    let unknown_token = specification
        .get("model")
        .and_then(|model| model.get("unk_token"))
        .and_then(Value::as_str);
    match unknown_token {
        Some(token) => tokenizer
            .token_to_id(token)
            .map(|id| Some(id as usize))
            .ok_or_else(|| anyhow!("unk_token '{token}' not found in vocabulary")),
        None => Ok(None),
    }
}

fn pooling_witness_texts() -> Vec<String> {
    vec![
        "Where is runtime profile validation implemented?".to_owned(),
        "pub fn add(left: i32, right: i32) -> i32 { left + right }".to_owned(),
        "fn normalize_path(入力: &str) -> String { format!(\"✓ {入力}\") }".to_owned(),
        "a ".repeat(513),
        "Where is runtime profile validation implemented? \u{10ffff}".to_owned(),
    ]
}

pub fn validate_vector(
    vector: &[f32],
    expected_dimension: usize,
) -> std::result::Result<(), StrictEncodeError> {
    if vector.len() != expected_dimension {
        return Err(StrictEncodeError::WrongDimensions {
            actual: vector.len(),
            expected: expected_dimension,
        });
    }
    if vector.iter().any(|value| !value.is_finite()) {
        return Err(StrictEncodeError::NonFiniteOutput);
    }
    let squared_norm = vector.iter().map(|value| value * value).sum::<f32>();
    if !squared_norm.is_finite() {
        return Err(StrictEncodeError::NonFiniteOutput);
    }
    if squared_norm <= f32::EPSILON {
        return Err(StrictEncodeError::ZeroNormOutput);
    }
    Ok(())
}

fn tokenizer_without_truncation_or_padding(
    tokenizer_bytes: &[u8],
) -> Result<(Vec<u8>, Option<String>)> {
    let mut specification: Value =
        serde_json::from_slice(tokenizer_bytes).context("failed to parse tokenizer artifact")?;
    let object = specification
        .as_object_mut()
        .ok_or_else(|| anyhow!("tokenizer artifact is not a JSON object"))?;
    object.insert("truncation".to_owned(), Value::Null);
    object.insert("padding".to_owned(), Value::Null);
    // Carry only the small input rule; do not parse another full vocabulary
    // tree after constructing the tokenizer. The library rule witness still
    // reads the loaded tokenizer independently.
    let unknown_token = object.get("model")
        .and_then(|model| model.get("unk_token"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let bytes = serde_json::to_vec(&specification).context("failed to serialize strict tokenizer")?;
    Ok((bytes, unknown_token))
}

struct MappedEmbedding {
    artifact: MappedModelArtifact,
    data_offset: usize,
    data_length: usize,
    dtype: Dtype,
    element_bytes: usize,
}

pub struct RawReferenceModel {
    embeddings: Vec<f32>,
    mapped: Option<MappedEmbedding>,
    rows: usize,
    columns: usize,
    weights: Option<Vec<f32>>,
    mapping: Option<Vec<usize>>,
    normalize: bool,
}

impl RawReferenceModel {
    pub fn load(model_dir: &Path) -> Result<Self> {
        let model_bytes = fs::read(model_dir.join("model.safetensors"))
            .context("failed to read reference model artifact")?;
        let config: Value = serde_json::from_slice(
            &fs::read(model_dir.join("config.json")).context("failed to read reference config")?,
        )
        .context("failed to parse reference config")?;
        let normalize = config
            .get("normalize")
            .and_then(Value::as_bool)
            .ok_or_else(|| anyhow!("reference config does not declare normalize"))?;
        Self::from_bytes(&model_bytes, normalize)
    }

    fn from_bytes(model_bytes: &[u8], normalize: bool) -> Result<Self> {
        let tensors = SafeTensors::deserialize(model_bytes)
            .context("failed to parse reference model artifact")?;
        let embedding = tensors
            .tensor("embeddings")
            .or_else(|_| tensors.tensor("0"))
            .or_else(|_| tensors.tensor("embedding.weight"))
            .context("reference embedding tensor is missing")?;
        let [rows, columns]: [usize; 2] = embedding
            .shape()
            .try_into()
            .map_err(|_| anyhow!("reference embedding tensor is not two dimensional"))?;
        let embeddings = decode_float_tensor(embedding.dtype(), embedding.data())?;
        if embeddings.len() != rows * columns {
            bail!("reference embedding tensor length is inconsistent");
        }
        let weights = tensors
            .tensor("weights")
            .ok()
            .map(|tensor| decode_float_tensor(tensor.dtype(), tensor.data()))
            .transpose()?;
        let mapping = tensors
            .tensor("mapping")
            .ok()
            .map(|tensor| decode_mapping(tensor.dtype(), tensor.data()))
            .transpose()?;
        Ok(Self {
            embeddings,
            mapped: None,
            rows,
            columns,
            weights,
            mapping,
            normalize,
        })
    }

    fn from_mapped_file(path: &Path, normalize: bool) -> Result<Self> {
        let artifact = MappedModelArtifact::open(path)?;
        let (rows, columns, data_offset, data_length, dtype, element_bytes, weights, mapping) =
            artifact.with_verified(|bytes| {
                let tensors = SafeTensors::deserialize(bytes)
                    .context("failed to parse reference model artifact")?;
                let embedding = tensors
                    .tensor("embeddings")
                    .or_else(|_| tensors.tensor("0"))
                    .or_else(|_| tensors.tensor("embedding.weight"))
                    .context("reference embedding tensor is missing")?;
                let [rows, columns]: [usize; 2] = embedding.shape().try_into()
                    .map_err(|_| anyhow!("reference embedding tensor is not two dimensional"))?;
                let dtype = embedding.dtype();
                let element_bytes = float_tensor_element_bytes(dtype)?;
                let data_length = rows.checked_mul(columns)
                    .and_then(|elements| elements.checked_mul(element_bytes))
                    .ok_or_else(|| anyhow!("reference embedding tensor size overflows"))?;
                if data_length != embedding.data().len() {
                    bail!("reference embedding tensor length is inconsistent");
                }
                let data_offset = (embedding.data().as_ptr() as usize)
                    .checked_sub(bytes.as_ptr() as usize)
                    .ok_or_else(|| anyhow!("embedding tensor is outside its mapped artifact"))?;
                if data_offset.checked_add(data_length).is_none_or(|end| end > bytes.len()) {
                    bail!("embedding tensor is outside its mapped artifact");
                }
                let weights = tensors.tensor("weights").ok()
                    .map(|tensor| decode_float_tensor(tensor.dtype(), tensor.data()))
                    .transpose()?;
                let mapping = tensors.tensor("mapping").ok()
                    .map(|tensor| decode_mapping(tensor.dtype(), tensor.data()))
                    .transpose()?;
                Ok((rows, columns, data_offset, data_length, dtype, element_bytes, weights, mapping))
            })?;
        Ok(Self {
            embeddings: Vec::new(),
            mapped: Some(MappedEmbedding {
                artifact, data_offset, data_length, dtype, element_bytes,
            }),
            rows, columns, weights, mapping, normalize,
        })
    }

    fn verified_mean_pool(&self, ids: &[u32]) -> Result<Vec<f32>> {
        match &self.mapped {
            Some(mapped) => mapped.artifact.with_verified(|_| Ok(self.mean_pool(ids))),
            None => Ok(self.mean_pool(ids)),
        }
    }

    fn row_index(&self, token_id: usize) -> usize {
        self.mapping
            .as_ref()
            .and_then(|mapping| mapping.get(token_id))
            .copied()
            .unwrap_or(token_id)
    }

    pub fn pool(&self, original_token_ids: &[u32]) -> Result<Vec<f32>> {
        if original_token_ids.is_empty() {
            bail!("reference pooling requires at least one retained token");
        }
        if original_token_ids
            .iter()
            .any(|id| self.row_index(*id as usize) >= self.rows)
        {
            bail!("reference mapping points outside the embedding table");
        }
        let pooled = self.verified_mean_pool(original_token_ids)?;
        validate_vector(&pooled, EXPECTED_DIMENSION)?;
        Ok(pooled)
    }

    /// Mean pooling copied operation for operation from the pinned
    /// model2vec-rs `StaticModel::pool_ids`, so the result is bit-identical.
    /// Explicit helper qualification checks that claim against the library.
    /// Panics when a row index is outside the table, as the library does.
    fn mean_pool(&self, ids: &[u32]) -> Vec<f32> {
        let mut sum = vec![0.0_f32; self.columns];
        let mut row_scratch = MappedRowScratch::new();
        let mut count = 0usize;
        for &id in ids {
            let token_id = id as usize;
            let row_index = self.row_index(token_id);
            let scale = self
                .weights
                .as_ref()
                .and_then(|weights| weights.get(token_id))
                .copied()
                .unwrap_or(1.0);
            assert!(row_index < self.rows);
            let row_start = row_index * self.columns;
            if let Some(mapped) = &self.mapped {
                let table = &mapped.artifact.bytes()[mapped.data_offset..mapped.data_offset + mapped.data_length];
                let byte_start = row_start * mapped.element_bytes;
                let row = &table[byte_start..byte_start + self.columns * mapped.element_bytes];
                add_mapped_float_row(&mut sum, mapped.dtype, row, scale, &mut row_scratch);
            } else {
                let row = &self.embeddings[row_start..row_start + self.columns];
                for (total, &value) in sum.iter_mut().zip(row.iter()) {
                    *total += value * scale;
                }
            }
            count += 1;
        }
        let denominator = count.max(1) as f32;
        for value in &mut sum {
            *value /= denominator;
        }
        if self.normalize {
            let norm = sum
                .iter()
                .map(|&value| value * value)
                .sum::<f32>()
                .sqrt()
                .max(1e-12);
            for value in &mut sum {
                *value /= norm;
            }
        }
        sum
    }
}

fn float_tensor_element_bytes(dtype: Dtype) -> Result<usize> {
    match dtype {
        Dtype::F64 => Ok(8),
        Dtype::F32 => Ok(4),
        Dtype::F16 => Ok(2),
        Dtype::I8 => Ok(1),
        other => bail!("unsupported reference float tensor dtype: {other:?}"),
    }
}

struct MappedRowScratch {
    halves: [f16; EXPECTED_DIMENSION],
    floats: [f32; EXPECTED_DIMENSION],
}

impl MappedRowScratch {
    fn new() -> Self {
        Self { halves: [f16::ZERO; EXPECTED_DIMENSION], floats: [0.0; EXPECTED_DIMENSION] }
    }
}

fn add_mapped_float_row(
    sum: &mut [f32], dtype: Dtype, bytes: &[u8], scale: f32, scratch: &mut MappedRowScratch,
) {
    // Decode selected values exactly as decode_float_tensor does, then keep
    // the pinned multiply/add order. Only one bounded stack row is expanded.
    match dtype {
        Dtype::F64 => {
            for (total, chunk) in sum.iter_mut().zip(bytes.chunks_exact(8)) {
                let value = f64::from_le_bytes(chunk.try_into().expect("fixed f64 width")) as f32;
                *total += value * scale;
            }
        }
        Dtype::F32 => {
            for (total, chunk) in sum.iter_mut().zip(bytes.chunks_exact(4)) {
                let value = f32::from_le_bytes(chunk.try_into().expect("fixed f32 width"));
                *total += value * scale;
            }
        }
        Dtype::F16 => {
            for (totals, encoded) in sum.chunks_mut(EXPECTED_DIMENSION)
                .zip(bytes.chunks(EXPECTED_DIMENSION * 2))
            {
                let length = totals.len();
                for (half, chunk) in scratch.halves[..length].iter_mut().zip(encoded.chunks_exact(2)) {
                    *half = f16::from_le_bytes(chunk.try_into().expect("fixed f16 width"));
                }
                scratch.halves[..length].convert_to_f32_slice(&mut scratch.floats[..length]);
                for (total, &value) in totals.iter_mut().zip(&scratch.floats[..length]) {
                    *total += value * scale;
                }
            }
        }
        Dtype::I8 => {
            for (total, byte) in sum.iter_mut().zip(bytes) {
                let value = f32::from(*byte as i8);
                *total += value * scale;
            }
        }
        _ => unreachable!("mapped tensor dtype was validated at load"),
    }
}

fn decode_float_tensor(dtype: Dtype, bytes: &[u8]) -> Result<Vec<f32>> {
    match dtype {
        Dtype::F64 => Ok(bytes
            .chunks_exact(8)
            .map(|chunk| f64::from_le_bytes(chunk.try_into().expect("fixed f64 width")) as f32)
            .collect()),
        Dtype::F32 => Ok(bytes
            .chunks_exact(4)
            .map(|chunk| f32::from_le_bytes(chunk.try_into().expect("fixed f32 width")))
            .collect()),
        Dtype::F16 => Ok(bytes
            .chunks_exact(2)
            .map(|chunk| f16::from_le_bytes(chunk.try_into().expect("fixed f16 width")).to_f32())
            .collect()),
        Dtype::I8 => Ok(bytes.iter().map(|byte| f32::from(*byte as i8)).collect()),
        other => bail!("unsupported reference float tensor dtype: {other:?}"),
    }
}

fn decode_mapping(dtype: Dtype, bytes: &[u8]) -> Result<Vec<usize>> {
    match dtype {
        Dtype::I64 => bytes
            .chunks_exact(8)
            .map(|chunk| {
                let value = i64::from_le_bytes(chunk.try_into().expect("fixed i64 width"));
                usize::try_from(value).context("negative reference mapping entry")
            })
            .collect(),
        Dtype::I32 => bytes
            .chunks_exact(4)
            .map(|chunk| {
                let value = i32::from_le_bytes(chunk.try_into().expect("fixed i32 width"));
                usize::try_from(value).context("negative reference mapping entry")
            })
            .collect(),
        other => bail!("unsupported reference mapping dtype: {other:?}"),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FixtureInputs {
    pub schema_version: u32,
    pub model_revision: String,
    pub model2vec_rs_revision: String,
    pub tolerance: NumericalTolerance,
    pub cases: Vec<FixtureInputCase>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NumericalTolerance {
    pub max_absolute_difference: f32,
    pub minimum_cosine_similarity: f32,
}

#[derive(Debug, Deserialize)]
pub struct FixtureInputCase {
    pub id: String,
    pub role: Role,
    pub text: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrozenFixtures {
    pub schema_version: u32,
    pub model_revision: String,
    pub model2vec_rs_revision: String,
    pub tokenizer_override: String,
    pub retained_token_limit: usize,
    pub query_treatment: String,
    pub document_treatment: String,
    pub pooling: String,
    pub normalization: bool,
    pub tolerance: NumericalTolerance,
    pub cases: Vec<FrozenFixtureCase>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrozenFixtureCase {
    pub id: String,
    pub role: Role,
    pub text: String,
    pub retained_token_count: usize,
    pub vector: Vec<f32>,
    pub vector_f32le_sha256: String,
}

pub fn freeze_fixtures(
    model: &StrictPotionModel,
    input_path: &Path,
    output_path: &Path,
) -> Result<()> {
    let inputs: FixtureInputs =
        serde_json::from_slice(&fs::read(input_path).context("failed to read fixture inputs")?)
            .context("failed to parse fixture inputs")?;
    if inputs.model_revision != MODEL_REVISION
        || inputs.model2vec_rs_revision != MODEL2VEC_RS_REVISION
    {
        bail!("fixture input authority does not match the compiled contract");
    }
    let cases = inputs
        .cases
        .into_iter()
        .map(|case| {
            let encoded = match case.role {
                Role::Query => model.encode_query(&case.text),
                Role::Document => model.encode_document(&case.text),
            }?;
            Ok(FrozenFixtureCase {
                id: case.id,
                role: case.role,
                text: case.text,
                retained_token_count: encoded.retained_token_count,
                vector_f32le_sha256: vector_sha256(&encoded.vector),
                vector: encoded.vector,
            })
        })
        .collect::<std::result::Result<Vec<_>, StrictEncodeError>>()?;
    let frozen = FrozenFixtures {
        schema_version: inputs.schema_version,
        model_revision: inputs.model_revision,
        model2vec_rs_revision: inputs.model2vec_rs_revision,
        tokenizer_override: "serialized truncation=null; padding=null".to_owned(),
        retained_token_limit: model.retained_token_limit(),
        query_treatment: "symmetric; exact input; no prefix".to_owned(),
        document_treatment: "symmetric; exact input; no prefix".to_owned(),
        pooling: "unknown removal -> original-ID mapping -> original-ID weight -> sum -> retained-count denominator".to_owned(),
        normalization: model.normalize(),
        tolerance: inputs.tolerance,
        cases,
    };
    let mut bytes =
        serde_json::to_vec_pretty(&frozen).context("failed to serialize frozen fixtures")?;
    bytes.push(b'\n');
    fs::write(output_path, bytes).context("failed to write frozen fixtures")
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConformanceReport {
    pub schema_version: u32,
    pub passed: bool,
    pub model_revision: String,
    pub model2vec_rs_revision: String,
    pub retained_token_limit: usize,
    pub dimensions: usize,
    pub normalize: bool,
    pub fixture_count: usize,
    pub maximum_fixture_absolute_difference: f32,
    pub minimum_fixture_cosine_similarity: f32,
    pub maximum_raw_reference_absolute_difference: f32,
    pub minimum_raw_reference_cosine_similarity: f32,
    pub accepted_retained_tokens_above_512: usize,
    pub symmetric_query_document_max_difference: f32,
    pub error_behavior: Vec<ErrorBehavior>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorBehavior {
    pub case: String,
    pub observed_code: String,
    pub passed: bool,
}

fn require_bit_exact_encodings(
    actual: &[StrictEncoding],
    expected: &[StrictEncoding],
    label: &str,
) -> Result<()> {
    if actual.len() != expected.len()
        || actual.iter().zip(expected).any(|(actual, expected)| {
            actual.retained_token_count != expected.retained_token_count
                || actual.vector.len() != expected.vector.len()
                || actual.vector.iter().zip(&expected.vector)
                    .any(|(actual, expected)| actual.to_bits() != expected.to_bits())
        })
    {
        bail!("exact model2vec-rs qualification failed for {label}");
    }
    Ok(())
}

pub fn verify_conformance(model_dir: &Path, fixtures_path: &Path) -> Result<ConformanceReport> {
    let fixtures: FrozenFixtures =
        serde_json::from_slice(&fs::read(fixtures_path).context("failed to read frozen fixtures")?)
            .context("failed to parse frozen fixtures")?;
    if fixtures.model_revision != MODEL_REVISION
        || fixtures.model2vec_rs_revision != MODEL2VEC_RS_REVISION
    {
        bail!("frozen fixture authority does not match the compiled contract");
    }
    if fixtures.retained_token_limit != DEFAULT_RETAINED_TOKEN_LIMIT {
        bail!("frozen fixture retained-token limit is not the selected contract limit");
    }
    let model = StrictPotionModel::load(model_dir, fixtures.retained_token_limit)?;
    let library = StrictPotionModel::load_with_both_paths(model_dir, fixtures.retained_token_limit)?;
    if !library.pooling_witness_passed {
        bail!("pinned pooling/unknown-token witness failed during helper qualification");
    }
    let witness_texts = pooling_witness_texts();
    require_bit_exact_encodings(
        &model.encode_batch(&witness_texts)?,
        &library.encode_batch_with_library(&witness_texts)?,
        "pooling witness samples",
    )?;
    let reference = RawReferenceModel::load(model_dir)?;

    let mut maximum_fixture_absolute_difference = 0.0_f32;
    let mut minimum_fixture_cosine_similarity = 1.0_f32;
    let mut maximum_raw_reference_absolute_difference = 0.0_f32;
    let mut minimum_raw_reference_cosine_similarity = 1.0_f32;
    for fixture in &fixtures.cases {
        let encoded = match fixture.role {
            Role::Query => model.encode_query(&fixture.text),
            Role::Document => model.encode_document(&fixture.text),
        }?;
        require_bit_exact_encodings(
            std::slice::from_ref(&encoded),
            &library.encode_batch_with_library(std::slice::from_ref(&fixture.text))?,
            &fixture.id,
        )?;
        if encoded.retained_token_count != fixture.retained_token_count {
            bail!("fixture retained-token count changed for {}", fixture.id);
        }
        if vector_sha256(&encoded.vector) != fixture.vector_f32le_sha256 {
            let (difference, cosine) = compare_vectors(&encoded.vector, &fixture.vector)?;
            if difference > fixtures.tolerance.max_absolute_difference
                || cosine < fixtures.tolerance.minimum_cosine_similarity
            {
                bail!("fixture numerical tolerance failed for {}", fixture.id);
            }
        }
        let (fixture_difference, fixture_cosine) =
            compare_vectors(&encoded.vector, &fixture.vector)?;
        maximum_fixture_absolute_difference =
            maximum_fixture_absolute_difference.max(fixture_difference);
        minimum_fixture_cosine_similarity = minimum_fixture_cosine_similarity.min(fixture_cosine);

        let retained_ids = model.retained_token_ids(&fixture.text)?;
        let raw = reference.pool(&retained_ids)?;
        let (raw_difference, raw_cosine) = compare_vectors(&encoded.vector, &raw)?;
        maximum_raw_reference_absolute_difference =
            maximum_raw_reference_absolute_difference.max(raw_difference);
        minimum_raw_reference_cosine_similarity =
            minimum_raw_reference_cosine_similarity.min(raw_cosine);
        if raw_difference > fixtures.tolerance.max_absolute_difference
            || raw_cosine < fixtures.tolerance.minimum_cosine_similarity
        {
            bail!("raw pooling conformance failed for {}", fixture.id);
        }
    }

    let long_input = "a ".repeat(513);
    let long_encoding = model.encode_document(&long_input)?;
    if long_encoding.retained_token_count <= 512 {
        bail!("non-truncating witness did not retain more than 512 tokens");
    }

    let symmetric_text = &fixtures
        .cases
        .first()
        .ok_or_else(|| anyhow!("frozen fixture set is empty"))?
        .text;
    let query = model.encode_query(symmetric_text)?;
    let document = model.encode_document(symmetric_text)?;
    let (symmetric_difference, _) = compare_vectors(&query.vector, &document.vector)?;
    if symmetric_difference != 0.0 {
        bail!("query and document treatment are not symmetric");
    }

    let error_behavior = vec![
        observe_error(
            "empty_input",
            model.encode(""),
            StrictEncodeError::EmptyInput,
        ),
        observe_error(
            "all_unknown_input",
            model.encode("\u{10ffff}"),
            StrictEncodeError::AllUnknownInput,
        ),
        observe_error(
            "oversized_input",
            model.encode(&"a ".repeat(DEFAULT_RETAINED_TOKEN_LIMIT + 1)),
            StrictEncodeError::OversizedInput {
                retained: DEFAULT_RETAINED_TOKEN_LIMIT + 1,
                limit: DEFAULT_RETAINED_TOKEN_LIMIT,
            },
        ),
        observe_validation_error(
            "zero_norm_output",
            validate_vector(&vec![0.0; EXPECTED_DIMENSION], EXPECTED_DIMENSION),
            StrictEncodeError::ZeroNormOutput,
        ),
        observe_validation_error(
            "non_finite_output",
            validate_vector(&vec![f32::NAN; EXPECTED_DIMENSION], EXPECTED_DIMENSION),
            StrictEncodeError::NonFiniteOutput,
        ),
        observe_validation_error(
            "wrong_dimensions",
            validate_vector(&vec![1.0; EXPECTED_DIMENSION - 1], EXPECTED_DIMENSION),
            StrictEncodeError::WrongDimensions {
                actual: EXPECTED_DIMENSION - 1,
                expected: EXPECTED_DIMENSION,
            },
        ),
    ];
    if error_behavior.iter().any(|behavior| !behavior.passed) {
        bail!("one or more invalid-input/output contracts failed");
    }

    Ok(ConformanceReport {
        schema_version: 1,
        passed: true,
        model_revision: MODEL_REVISION.to_owned(),
        model2vec_rs_revision: MODEL2VEC_RS_REVISION.to_owned(),
        retained_token_limit: DEFAULT_RETAINED_TOKEN_LIMIT,
        dimensions: EXPECTED_DIMENSION,
        normalize: model.normalize(),
        fixture_count: fixtures.cases.len(),
        maximum_fixture_absolute_difference,
        minimum_fixture_cosine_similarity,
        maximum_raw_reference_absolute_difference,
        minimum_raw_reference_cosine_similarity,
        accepted_retained_tokens_above_512: long_encoding.retained_token_count,
        symmetric_query_document_max_difference: symmetric_difference,
        error_behavior,
    })
}

fn observe_error(
    case: &str,
    result: std::result::Result<StrictEncoding, StrictEncodeError>,
    expected: StrictEncodeError,
) -> ErrorBehavior {
    let observed = result.err();
    ErrorBehavior {
        case: case.to_owned(),
        observed_code: observed
            .as_ref()
            .map(|error| error.code().to_owned())
            .unwrap_or_else(|| "NO_ERROR".to_owned()),
        passed: observed.as_ref().map(StrictEncodeError::code) == Some(expected.code()),
    }
}

fn observe_validation_error(
    case: &str,
    result: std::result::Result<(), StrictEncodeError>,
    expected: StrictEncodeError,
) -> ErrorBehavior {
    let observed = result.err();
    ErrorBehavior {
        case: case.to_owned(),
        observed_code: observed
            .as_ref()
            .map(|error| error.code().to_owned())
            .unwrap_or_else(|| "NO_ERROR".to_owned()),
        passed: observed.as_ref().map(StrictEncodeError::code) == Some(expected.code()),
    }
}

pub fn vector_sha256(vector: &[f32]) -> String {
    let mut hasher = Sha256::new();
    for component in vector {
        hasher.update(component.to_le_bytes());
    }
    format!("{:x}", hasher.finalize())
}

pub fn compare_vectors(left: &[f32], right: &[f32]) -> Result<(f32, f32)> {
    if left.len() != right.len() {
        bail!("cannot compare vectors with different dimensions");
    }
    let mut maximum_absolute_difference = 0.0_f32;
    let mut dot = 0.0_f32;
    let mut left_norm = 0.0_f32;
    let mut right_norm = 0.0_f32;
    for (left_component, right_component) in left.iter().zip(right) {
        maximum_absolute_difference =
            maximum_absolute_difference.max((left_component - right_component).abs());
        dot += left_component * right_component;
        left_norm += left_component * left_component;
        right_norm += right_component * right_component;
    }
    let denominator = left_norm.sqrt() * right_norm.sqrt();
    if denominator <= f32::EPSILON || !denominator.is_finite() {
        bail!("cannot compare zero-norm or non-finite vectors");
    }
    Ok((maximum_absolute_difference, dot / denominator))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BenchmarkReport {
    pub schema_version: u32,
    pub model_load_ms: f64,
    pub rss_before_load_bytes: u64,
    pub rss_after_load_bytes: u64,
    pub model_related_rss_bytes: u64,
    pub batch_size: usize,
    pub batch_warmups: usize,
    pub batch_samples: usize,
    pub batch_items_per_second: f64,
    pub latency_warmups: usize,
    pub latency_samples: usize,
    pub warm_latency_p50_ms: f64,
    pub warm_latency_p95_ms: f64,
    pub deterministic_repetitions: usize,
    pub deterministic_max_absolute_variance: f32,
    pub timing_clock: String,
    pub percentile_method: String,
    pub operation_order: Vec<String>,
}

pub fn benchmark(model_dir: &Path, fixtures_path: &Path) -> Result<BenchmarkReport> {
    const BATCH_SIZE: usize = 64;
    const BATCH_WARMUPS: usize = 5;
    const BATCH_SAMPLES: usize = 100;
    const LATENCY_WARMUPS: usize = 20;
    const LATENCY_SAMPLES: usize = 500;
    const DETERMINISTIC_REPETITIONS: usize = 50;

    let fixtures: FrozenFixtures = serde_json::from_slice(
        &fs::read(fixtures_path).context("failed to read benchmark fixtures")?,
    )
    .context("failed to parse benchmark fixtures")?;
    let rss_before_load_bytes = resident_set_bytes()?;
    let load_started = Instant::now();
    let model = StrictPotionModel::load(model_dir, DEFAULT_RETAINED_TOKEN_LIMIT)?;
    let model_load_ms = duration_ms(load_started.elapsed());
    let rss_after_load_bytes = resident_set_bytes()?;

    let seed_texts: Vec<String> = fixtures
        .cases
        .iter()
        .map(|case| case.text.clone())
        .collect();
    if seed_texts.is_empty() {
        bail!("benchmark fixture set is empty");
    }
    let batch: Vec<String> = (0..BATCH_SIZE)
        .map(|index| seed_texts[index % seed_texts.len()].clone())
        .collect();
    for _ in 0..BATCH_WARMUPS {
        model.encode_batch(&batch)?;
    }
    let batch_started = Instant::now();
    for _ in 0..BATCH_SAMPLES {
        model.encode_batch(&batch)?;
    }
    let batch_elapsed = batch_started.elapsed();
    let batch_items_per_second = (BATCH_SIZE * BATCH_SAMPLES) as f64 / batch_elapsed.as_secs_f64();

    let latency_text = &seed_texts[0];
    for _ in 0..LATENCY_WARMUPS {
        model.encode_query(latency_text)?;
    }
    let mut latencies = Vec::with_capacity(LATENCY_SAMPLES);
    for _ in 0..LATENCY_SAMPLES {
        let started = Instant::now();
        model.encode_query(latency_text)?;
        latencies.push(started.elapsed());
    }

    let baseline = model.encode_query(latency_text)?.vector;
    let mut deterministic_max_absolute_variance = 0.0_f32;
    for _ in 0..DETERMINISTIC_REPETITIONS {
        let repeated = model.encode_query(latency_text)?.vector;
        let (difference, _) = compare_vectors(&baseline, &repeated)?;
        deterministic_max_absolute_variance = deterministic_max_absolute_variance.max(difference);
    }

    Ok(BenchmarkReport {
        schema_version: 1,
        model_load_ms,
        rss_before_load_bytes,
        rss_after_load_bytes,
        model_related_rss_bytes: rss_after_load_bytes.saturating_sub(rss_before_load_bytes),
        batch_size: BATCH_SIZE,
        batch_warmups: BATCH_WARMUPS,
        batch_samples: BATCH_SAMPLES,
        batch_items_per_second,
        latency_warmups: LATENCY_WARMUPS,
        latency_samples: LATENCY_SAMPLES,
        warm_latency_p50_ms: duration_ms(nearest_rank(&mut latencies.clone(), 0.50)),
        warm_latency_p95_ms: duration_ms(nearest_rank(&mut latencies, 0.95)),
        deterministic_repetitions: DETERMINISTIC_REPETITIONS,
        deterministic_max_absolute_variance,
        timing_clock: "std::time::Instant monotonic clock".to_owned(),
        percentile_method: "nearest rank: sorted[ceil(p*n)-1]".to_owned(),
        operation_order: vec![
            "cold process/model load with uncontrolled OS page cache".to_owned(),
            "RSS readback".to_owned(),
            "batch warmups".to_owned(),
            "batch samples".to_owned(),
            "single-item warmups".to_owned(),
            "single-item latency samples".to_owned(),
            "determinism repetitions".to_owned(),
        ],
    })
}

fn resident_set_bytes() -> Result<u64> {
    let status =
        fs::read_to_string("/proc/self/status").context("failed to read process status")?;
    let line = status
        .lines()
        .find(|line| line.starts_with("VmRSS:"))
        .ok_or_else(|| anyhow!("process status does not contain VmRSS"))?;
    let kilobytes = line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| anyhow!("VmRSS is malformed"))?
        .parse::<u64>()
        .context("VmRSS is not numeric")?;
    Ok(kilobytes * 1024)
}

fn duration_ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

fn nearest_rank(values: &mut [Duration], percentile: f64) -> Duration {
    values.sort_unstable();
    let index = ((percentile * values.len() as f64).ceil() as usize)
        .saturating_sub(1)
        .min(values.len().saturating_sub(1));
    values[index]
}

#[cfg(test)]
#[path = "lib_tests.rs"]
mod tests;
