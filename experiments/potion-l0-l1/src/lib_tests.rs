use super::*;
use std::process::Command;

#[test]
fn rejects_zero_nonfinite_and_wrong_dimension_vectors() {
    assert_eq!(
        validate_vector(&vec![0.0; EXPECTED_DIMENSION], EXPECTED_DIMENSION),
        Err(StrictEncodeError::ZeroNormOutput),
    );
    assert_eq!(
        validate_vector(&vec![f32::INFINITY; EXPECTED_DIMENSION], EXPECTED_DIMENSION),
        Err(StrictEncodeError::NonFiniteOutput),
    );
    assert_eq!(
        validate_vector(&vec![1.0; EXPECTED_DIMENSION - 1], EXPECTED_DIMENSION),
        Err(StrictEncodeError::WrongDimensions {
            actual: EXPECTED_DIMENSION - 1,
            expected: EXPECTED_DIMENSION,
        }),
    );
}

fn model_directory() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/mcp/assets/potion/linux-x64/model")
}

fn assert_encodings_match_bit_for_bit(
    left: &[StrictEncoding],
    right: &[StrictEncoding],
) {
    assert_eq!(left.len(), right.len());
    for (left, right) in left.iter().zip(right) {
        assert_eq!(
            left.retained_token_count,
            right.retained_token_count,
            "retained-token count differs"
        );
        assert_eq!(left.vector.len(), right.vector.len());
        for (left_value, right_value) in left.vector.iter().zip(&right.vector) {
            assert_eq!(
                left_value.to_bits(),
                right_value.to_bits(),
                "vector component differs"
            );
        }
    }
}

#[test]
fn batch_pooling_matches_library_bit_for_bit_on_witness_samples() {
    let model = StrictPotionModel::load_with_both_paths(
        &model_directory(),
        DEFAULT_RETAINED_TOKEN_LIMIT,
    )
    .expect("offline Potion model");
    assert!(model.pooling_witness_passed);
    let texts = pooling_witness_texts();
    let encodings = model
        .tokenizer
        .encode_batch_fast(texts.iter().map(String::as_str).collect(), false)
        .expect("witness sample tokenization");
    assert!(encodings[3].get_ids().len() > 512);
    if let Some(unknown_token_id) = model.unknown_token_id {
        assert!(encodings[4].get_ids().contains(&unknown_token_id));
    }

    let expected = model
        .encode_batch_with_library(&texts)
        .expect("library encode_batch");
    let actual = model.encode_batch(&texts).expect("pooled encode_batch");
    assert_encodings_match_bit_for_bit(&expected, &actual);

    let single = texts
        .iter()
        .map(|text| model.encode(text).expect("pooled encode"))
        .collect::<Vec<_>>();
    assert_encodings_match_bit_for_bit(&expected, &single);
}

#[test]
fn load_keeps_only_the_witnessed_pooling_path() {
    let both = StrictPotionModel::load_with_both_paths(
        &model_directory(),
        DEFAULT_RETAINED_TOKEN_LIMIT,
    )
    .expect("offline Potion model");
    let model = StrictPotionModel::load(&model_directory(), DEFAULT_RETAINED_TOKEN_LIMIT)
        .expect("offline Potion model");
    assert!(model.pooling_witness_passed);
    assert!(model.pooling.is_some());
    assert!(model.model.is_none(), "the library copy must be released");

    let texts = pooling_witness_texts();
    let expected = both
        .encode_batch_with_library(&texts)
        .expect("library encode_batch");
    let actual = model.encode_batch(&texts).expect("pooled encode_batch");
    assert_encodings_match_bit_for_bit(&expected, &actual);
}

#[test]
fn failed_pooling_witness_selects_library_path_bit_for_bit() {
    let mut model = StrictPotionModel::load_with_both_paths(
        &model_directory(),
        DEFAULT_RETAINED_TOKEN_LIMIT,
    )
    .expect("offline Potion model");
    assert!(model.pooling_witness_passed);
    let texts = pooling_witness_texts();
    let encoding = model
        .tokenizer
        .encode(texts[0].as_str(), false)
        .expect("smoke text tokenization");
    let token_id = encoding
        .get_ids()
        .iter()
        .copied()
        .find(|id| Some(*id) != model.unknown_token_id)
        .expect("known smoke token");
    let pooling = model.pooling.as_mut().expect("copied pooling data");
    let row_index = pooling.row_index(token_id as usize);
    let columns = pooling.columns;
    pooling.embeddings[row_index * columns] += 1.0;
    model.pooling_witness_passed = model.pooling_witness_passes();
    assert!(!model.pooling_witness_passed);

    let expected = model
        .encode_batch_with_library(&texts)
        .expect("library encode_batch");
    let actual = model.encode_batch(&texts).expect("fallback encode_batch");
    assert_encodings_match_bit_for_bit(&expected, &actual);
}

fn benchmark_texts() -> Vec<String> {
    const CHUNK_CHARS: usize = 1450;
    const TOTAL_CHUNKS: usize = 20_000;
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let output = Command::new("git")
        .arg("-C")
        .arg(&repository)
        .args(["ls-files", "-z", "--", "*.ts", "*.c"])
        .output()
        .expect("list tracked TypeScript and C files");
    assert!(output.status.success(), "git ls-files failed");

    let mut chunks = Vec::new();
    for path in output.stdout.split(|byte| *byte == 0).filter(|path| !path.is_empty()) {
        let relative = std::str::from_utf8(path).expect("tracked path is UTF-8");
        let source = fs::read_to_string(repository.join(relative)).expect("read source file");
        let characters = source.chars().collect::<Vec<_>>();
        for start in (0..characters.len()).step_by(CHUNK_CHARS) {
            let end = (start + CHUNK_CHARS).min(characters.len());
            if end - start >= 500 {
                chunks.push(characters[start..end].iter().collect::<String>());
                if chunks.len() == TOTAL_CHUNKS {
                    return chunks;
                }
            }
        }
    }
    assert!(!chunks.is_empty(), "repository has no code chunks");
    let source_chunks = chunks.clone();
    while chunks.len() < TOTAL_CHUNKS {
        chunks.push(source_chunks[chunks.len() % source_chunks.len()].clone());
    }
    chunks.truncate(TOTAL_CHUNKS);
    chunks
}

fn run_benchmark_path(
    model: &StrictPotionModel,
    texts: &[String],
    batch_size: usize,
    use_library: bool,
) -> Duration {
    let started = Instant::now();
    for batch in texts.chunks(batch_size) {
        let output = if use_library {
            model.encode_batch_with_library(batch)
        } else {
            model.encode_batch(batch)
        }
        .expect("benchmark encoding");
        std::hint::black_box(output);
    }
    started.elapsed()
}

fn median_seconds(samples: [Duration; 3]) -> f64 {
    let mut seconds = samples.map(|sample| sample.as_secs_f64());
    seconds.sort_by(f64::total_cmp);
    seconds[1]
}

#[test]
#[ignore = "encodes 20,000 code chunks three times per path"]
fn benchmark_library_and_single_tokenization_paths() {
    const DEFAULT_BATCH_SIZE: usize = 1024;
    let model = StrictPotionModel::load_with_both_paths(
        &model_directory(),
        DEFAULT_RETAINED_TOKEN_LIMIT,
    )
    .expect("offline Potion model");
    assert!(model.pooling_witness_passed);
    let texts = benchmark_texts();
    assert_eq!(texts.len(), 20_000);
    assert!(texts
        .iter()
        .all(|text| (500..=3000).contains(&text.chars().count())));

    tokenizers::parallelism::set_parallelism(false);
    let old_single = [
        run_benchmark_path(&model, &texts, 1, true),
        run_benchmark_path(&model, &texts, 1, true),
        run_benchmark_path(&model, &texts, 1, true),
    ];
    let new_single = [
        run_benchmark_path(&model, &texts, 1, false),
        run_benchmark_path(&model, &texts, 1, false),
        run_benchmark_path(&model, &texts, 1, false),
    ];

    tokenizers::parallelism::set_parallelism(true);
    let old_batched = [
        run_benchmark_path(&model, &texts, DEFAULT_BATCH_SIZE, true),
        run_benchmark_path(&model, &texts, DEFAULT_BATCH_SIZE, true),
        run_benchmark_path(&model, &texts, DEFAULT_BATCH_SIZE, true),
    ];
    let new_batched = [
        run_benchmark_path(&model, &texts, DEFAULT_BATCH_SIZE, false),
        run_benchmark_path(&model, &texts, DEFAULT_BATCH_SIZE, false),
        run_benchmark_path(&model, &texts, DEFAULT_BATCH_SIZE, false),
    ];

    for (mode, old, new) in [
        ("single-threaded", old_single, new_single),
        ("default-batch-1024", old_batched, new_batched),
    ] {
        let old_seconds = median_seconds(old);
        let new_seconds = median_seconds(new);
        println!(
            "mode={mode} library_median_s={old_seconds:.3} library_chunks_per_s={:.1} pooled_median_s={new_seconds:.3} pooled_chunks_per_s={:.1}",
            texts.len() as f64 / old_seconds,
            texts.len() as f64 / new_seconds,
        );
    }
}


struct TemporaryModelDirectory {
    path: std::path::PathBuf,
}

impl TemporaryModelDirectory {
    fn empty() -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "satori-potion-mapping-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
        ));
        fs::create_dir(&path).expect("create owned model test directory");
        Self { path }
    }

    fn copy_pinned() -> Self {
        let directory = Self::empty();
        for name in ["model.safetensors", "tokenizer.json", "config.json"] {
            fs::copy(model_directory().join(name), directory.path.join(name)).expect("copy pinned model artifact");
        }
        directory
    }
}

impl Drop for TemporaryModelDirectory {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.path).expect("remove owned model test directory");
    }
}

#[test]
fn production_load_keeps_no_expanded_embedding_table() {
    let model = StrictPotionModel::load(&model_directory(), DEFAULT_RETAINED_TOKEN_LIMIT)
        .expect("offline Potion model");
    assert!(model.model.is_none(), "worker startup must not keep the library model");
    assert!(
        model.pooling.as_ref().expect("mapped pooling data").embeddings.is_empty(),
        "production must retain F16 artifact bytes instead of an expanded F32 table",
    );
    let texts = pooling_witness_texts();
    let actual = model.encode_batch(&texts).expect("mapped witness batch");
    let reference = StrictPotionModel::load_with_both_paths(
        &model_directory(), DEFAULT_RETAINED_TOKEN_LIMIT,
    ).expect("qualification library model");
    assert_encodings_match_bit_for_bit(
        &reference.encode_batch_with_library(&texts).expect("library witness batch"),
        &actual,
    );
}

#[test]
fn production_encoding_rejects_observed_model_truncation() {
    let directory = TemporaryModelDirectory::copy_pinned();
    let model = StrictPotionModel::load(&directory.path, DEFAULT_RETAINED_TOKEN_LIMIT)
        .expect("offline Potion model");
    model.encode("find the parser implementation").expect("unchanged model encodes");
    fs::OpenOptions::new().write(true)
        .open(directory.path.join("model.safetensors")).expect("open owned test artifact")
        .set_len(8).expect("truncate owned test artifact");
    assert_eq!(
        model.encode("find the parser implementation").err(),
        Some(StrictEncodeError::ModelEncodingFailed),
        "an observed changed mapping must never return a successful vector",
    );
}

#[test]
fn production_load_rejects_a_symbolic_link_model_artifact() {
    let directory = TemporaryModelDirectory::copy_pinned();
    let artifact = directory.path.join("model.safetensors");
    fs::remove_file(&artifact).expect("remove owned artifact");
    std::os::unix::fs::symlink(model_directory().join("model.safetensors"), &artifact)
        .expect("create owned test symlink");
    assert!(
        StrictPotionModel::load(&directory.path, DEFAULT_RETAINED_TOKEN_LIMIT).is_err(),
        "the mapped model must be opened without following a final symlink",
    );
}

#[test]
fn production_mapping_keeps_the_opened_inode_across_atomic_replacement() {
    let directory = TemporaryModelDirectory::copy_pinned();
    let model = StrictPotionModel::load(&directory.path, DEFAULT_RETAINED_TOKEN_LIMIT)
        .expect("offline Potion model");
    let text = "find the parser implementation";
    let expected = model.encode(text).expect("original mapped model encodes");
    let replacement = directory.path.join("replacement.safetensors");
    fs::write(&replacement, b"replacement is intentionally not a safetensors model")
        .expect("create replacement artifact");
    fs::rename(&replacement, directory.path.join("model.safetensors"))
        .expect("atomically replace the pathname");
    let actual = model.encode(text).expect("opened pinned inode remains authoritative");
    assert_encodings_match_bit_for_bit(&[expected], &[actual]);
}


fn synthetic_model_bytes(dtype: Dtype, mapping_dtype: Dtype) -> Vec<u8> {
    let values = (0..3 * EXPECTED_DIMENSION)
        .map(|index| ((index % 17) as i32 - 8) as f32)
        .collect::<Vec<_>>();
    let mut data = Vec::new();
    for value in values {
        match dtype {
            Dtype::F64 => data.extend_from_slice(&(value as f64).to_le_bytes()),
            Dtype::F32 => data.extend_from_slice(&value.to_le_bytes()),
            Dtype::F16 => data.extend_from_slice(&f16::from_f32(value).to_le_bytes()),
            Dtype::I8 => data.push(value as i8 as u8),
            _ => unreachable!("test uses a supported dtype"),
        }
    }
    let embedding_end = data.len();
    for weight in [0.5_f32, -0.25, 1.5] {
        data.extend_from_slice(&weight.to_le_bytes());
    }
    let weights_end = data.len();
    for row in [2_i64, 0, 1] {
        match mapping_dtype {
            Dtype::I64 => data.extend_from_slice(&row.to_le_bytes()),
            Dtype::I32 => data.extend_from_slice(&(row as i32).to_le_bytes()),
            _ => unreachable!("test uses a supported mapping dtype"),
        }
    }
    let mut header = serde_json::to_vec(&serde_json::json!({
        "embeddings": {
            "dtype": format!("{dtype:?}"),
            "shape": [3, EXPECTED_DIMENSION],
            "data_offsets": [0, embedding_end],
        },
        "weights": {
            "dtype": "F32",
            "shape": [3],
            "data_offsets": [embedding_end, weights_end],
        },
        "mapping": {
            "dtype": format!("{mapping_dtype:?}"),
            "shape": [3],
            "data_offsets": [weights_end, data.len()],
        },
    })).expect("serialize synthetic safetensors metadata");
    while header.len() % 8 != 0 {
        header.push(b' ');
    }
    let mut artifact = (header.len() as u64).to_le_bytes().to_vec();
    artifact.extend(header);
    artifact.extend(data);
    artifact
}

#[test]
fn mapped_rows_preserve_supported_dtype_weight_and_original_id_mapping_bits() {
    let directory = TemporaryModelDirectory::empty();
    for dtype in [Dtype::F16, Dtype::F32, Dtype::F64, Dtype::I8] {
        for mapping_dtype in [Dtype::I32, Dtype::I64] {
            let bytes = synthetic_model_bytes(dtype, mapping_dtype);
            let path = directory.path.join(format!("{dtype:?}-{mapping_dtype:?}.safetensors"));
            fs::write(&path, &bytes).expect("write synthetic artifact");
            for normalize in [false, true] {
                let copied = RawReferenceModel::from_bytes(&bytes, normalize).expect("copied tensor");
                let mapped = RawReferenceModel::from_mapped_file(&path, normalize).expect("mapped tensor");
                assert!(mapped.embeddings.is_empty());
                assert!(mapped.mapped.is_some());
                for ids in [&[0, 1, 2, 2][..], &[2, 0, 1][..], &[1][..]] {
                    let expected = copied.pool(ids).expect("copied vector");
                    let actual = mapped.pool(ids).expect("mapped vector");
                    assert_eq!(
                        expected.iter().map(|value| value.to_bits()).collect::<Vec<_>>(),
                        actual.iter().map(|value| value.to_bits()).collect::<Vec<_>>(),
                        "dtype={dtype:?} mapping={mapping_dtype:?} normalize={normalize}",
                    );
                }
            }
        }
    }
}

#[test]
fn mapped_artifact_rejects_zero_truncated_invalid_shape_and_nonregular_files() {
    let directory = TemporaryModelDirectory::empty();
    let path = directory.path.join("invalid.safetensors");
    for bytes in [Vec::new(), vec![0; 7], vec![255; 64], synthetic_model_bytes(Dtype::F16, Dtype::I32)[..80].to_vec()] {
        fs::write(&path, bytes).expect("write invalid model");
        assert!(RawReferenceModel::from_mapped_file(&path, true).is_err());
    }
    assert!(MappedModelArtifact::open(&directory.path).is_err());

    let mut bytes = synthetic_model_bytes(Dtype::F16, Dtype::I32);
    let header_length = u64::from_le_bytes(bytes[..8].try_into().unwrap()) as usize;
    let mut header: Value = serde_json::from_slice(&bytes[8..8 + header_length]).unwrap();
    header["embeddings"]["shape"] = serde_json::json!([3 * EXPECTED_DIMENSION]);
    let mut encoded = serde_json::to_vec(&header).unwrap();
    while encoded.len() % 8 != 0 { encoded.push(b' '); }
    let data = bytes.split_off(8 + header_length);
    bytes = (encoded.len() as u64).to_le_bytes().to_vec();
    bytes.extend(encoded);
    bytes.extend(data);
    fs::write(&path, bytes).unwrap();
    assert!(RawReferenceModel::from_mapped_file(&path, true).is_err());
}

#[test]
fn mapped_artifact_checks_metadata_after_the_read_before_returning_success() {
    use std::io::Write;
    let directory = TemporaryModelDirectory::empty();
    let path = directory.path.join("observed.bin");
    fs::write(&path, b"abcdefgh").unwrap();
    let mapped = MappedModelArtifact::open(&path).unwrap();
    let result = mapped.with_verified(|bytes| {
        assert_eq!(bytes, b"abcdefgh");
        fs::OpenOptions::new().append(true).open(&path).unwrap()
            .write_all(b"x").unwrap();
        Ok(7)
    });
    assert!(result.is_err(), "post-read changed metadata must discard the result");
}

#[test]
fn mapped_artifact_detects_in_place_changes_even_when_mtime_is_restored() {
    use std::io::Write;
    let directory = TemporaryModelDirectory::empty();
    let path = directory.path.join("restored-mtime.bin");
    fs::write(&path, b"abcdefgh").unwrap();
    let original_mtime = fs::metadata(&path).unwrap().modified().unwrap();
    let mapped = MappedModelArtifact::open(&path).unwrap();
    let mut writer = fs::OpenOptions::new().write(true).open(&path).unwrap();
    writer.write_all(b"X").unwrap();
    writer.set_times(fs::FileTimes::new().set_modified(original_mtime)).unwrap();
    assert!(mapped.verify_unchanged().is_err(), "ctime-only changes must still match the load digest");
}

#[test]
fn production_mapping_is_private_read_only_and_released_on_drop() {
    let directory = TemporaryModelDirectory::copy_pinned();
    let path = directory.path.join("model.safetensors").to_string_lossy().into_owned();
    let model = StrictPotionModel::load(&directory.path, DEFAULT_RETAINED_TOKEN_LIMIT).unwrap();
    let maps = fs::read_to_string("/proc/self/maps").unwrap();
    let owned = maps.lines().filter(|line| line.ends_with(&path)).collect::<Vec<_>>();
    assert_eq!(owned.len(), 1, "exactly one model mapping is retained");
    assert_eq!(owned[0].split_whitespace().nth(1), Some("r--p"));
    drop(model);
    let maps = fs::read_to_string("/proc/self/maps").unwrap();
    assert!(maps.lines().all(|line| !line.ends_with(&path)), "Drop must unmap the owned artifact");
}

#[test]
fn explicit_qualification_rejects_even_one_float_bit_or_token_count_change() {
    let expected = StrictEncoding { vector: vec![0.5, -0.25], retained_token_count: 2 };
    let same = StrictEncoding { vector: expected.vector.clone(), retained_token_count: 2 };
    require_bit_exact_encodings(&[same], std::slice::from_ref(&expected), "same").unwrap();
    let changed = StrictEncoding {
        vector: vec![f32::from_bits(0.5_f32.to_bits() + 1), -0.25],
        retained_token_count: 2,
    };
    assert!(require_bit_exact_encodings(&[changed], std::slice::from_ref(&expected), "one bit").is_err());
    let changed = StrictEncoding { vector: expected.vector.clone(), retained_token_count: 3 };
    assert!(require_bit_exact_encodings(&[changed], &[expected], "retained count").is_err());
}


#[test]
fn mapped_artifact_rejects_restored_content_change_during_read() {
    use std::io::{Seek, SeekFrom, Write};
    let directory = TemporaryModelDirectory::empty();
    let path = directory.path.join("transient-write.bin");
    fs::write(&path, b"abcdefgh").unwrap();
    let original_mtime = fs::metadata(&path).unwrap().modified().unwrap();
    let mapped = MappedModelArtifact::open(&path).unwrap();
    let result = mapped.with_verified(|bytes| {
        let mut writer = fs::OpenOptions::new().write(true).open(&path).unwrap();
        writer.write_all(b"X").unwrap();
        let observed = bytes[0];
        assert_eq!(observed, b'X', "the mapping observed the transient write");
        writer.seek(SeekFrom::Start(0)).unwrap();
        writer.write_all(b"a").unwrap();
        writer.set_times(fs::FileTimes::new().set_modified(original_mtime)).unwrap();
        Ok(observed)
    });
    assert!(
        result.is_err(),
        "a matching final digest cannot validate a result read during an observed mutation",
    );
}


#[test]
fn mapped_load_hash_does_not_populate_model_pages() {
    let directory = TemporaryModelDirectory::empty();
    let path = directory.path.join("untouched-model.bin");
    fs::write(&path, vec![37_u8; 4 * 1024 * 1024]).unwrap();
    let mapped = MappedModelArtifact::open(&path).unwrap();
    let path_text = path.to_string_lossy();
    let smaps = fs::read_to_string("/proc/self/smaps").unwrap();
    let mut owned = false;
    let mut resident_kib = None;
    for line in smaps.lines() {
        if line.split_whitespace().next().is_some_and(|word| word.contains('-')) {
            owned = line.ends_with(path_text.as_ref());
        } else if owned && line.starts_with("Rss:") {
            resident_kib = line.split_whitespace().nth(1).and_then(|value| value.parse::<usize>().ok());
        }
    }
    assert_eq!(
        resident_kib, Some(0),
        "load-time hashing must verify the opened FD without faulting every mapped payload page",
    );
    drop(mapped);
}

#[test]
fn mapped_f16_bulk_rows_preserve_every_finite_half_bit_pattern() {
    let mut scratch = MappedRowScratch::new();
    for first in (0_u32..=u16::MAX as u32).step_by(EXPECTED_DIMENSION) {
        let mut bytes = Vec::with_capacity(EXPECTED_DIMENSION * 2);
        for bits in first..first + EXPECTED_DIMENSION as u32 {
            bytes.extend_from_slice(&(bits as u16).to_le_bytes());
        }
        for scale in [1.0, -0.75] {
            let mut expected = vec![0.0_f32; EXPECTED_DIMENSION];
            for (total, chunk) in expected.iter_mut().zip(bytes.chunks_exact(2)) {
                let value = f16::from_le_bytes(chunk.try_into().unwrap()).to_f32();
                *total += value * scale;
            }
            let mut actual = vec![0.0_f32; EXPECTED_DIMENSION];
            add_mapped_float_row(&mut actual, Dtype::F16, &bytes, scale, &mut scratch);
            for (expected, actual) in expected.iter().zip(&actual) {
                if expected.is_nan() {
                    assert!(actual.is_nan());
                } else {
                    assert_eq!(actual.to_bits(), expected.to_bits(), "first={first} scale={scale}");
                }
            }
            if expected.iter().any(|value| !value.is_finite()) {
                assert_eq!(validate_vector(&actual, EXPECTED_DIMENSION), Err(StrictEncodeError::NonFiniteOutput));
            }
        }
    }
}


#[test]
fn constructor_preserves_normalized_metadata_and_nested_unknown_token_precedence() {
    for unknown in ["[UNK]", "", "未知"] {
        let directory = TemporaryModelDirectory::empty();
        let specification = serde_json::json!({
            "version": "1.0",
            "truncation": { "max_length": 1 },
            "padding": { "length": 1 },
            "added_tokens": [],
            "normalizer": null,
            "pre_tokenizer": null,
            "post_processor": null,
            "decoder": null,
            "model": {
                "type": "WordLevel", "unk_token": unknown,
                "vocab": { (unknown): 0, "known": 1, "top-level-distractor": 2 },
            },
        });
        fs::write(directory.path.join("tokenizer.json"), serde_json::to_vec(&specification).unwrap()).unwrap();
        fs::write(directory.path.join("config.json"), br#"{"normalize":true}"#).unwrap();
        let inputs = StrictModelInputs::load(&directory.path, DEFAULT_RETAINED_TOKEN_LIMIT).unwrap();
        assert_eq!(inputs.unknown_token_id, Some(0));
        assert!(inputs.unknown_token_rules_match);
        assert!(inputs.normalize);
        assert!(inputs.tokenizer.get_truncation().is_none());
        assert!(inputs.tokenizer.get_padding().is_none());
        assert_eq!(inputs.tokenizer.encode("absent", false).unwrap().get_ids(), &[0]);
        assert_eq!(inputs.tokenizer.encode("known", false).unwrap().get_ids(), &[1]);
        let mut expected = specification;
        expected["truncation"] = Value::Null;
        expected["padding"] = Value::Null;
        let normalized: Value = serde_json::from_slice(&inputs.tokenizer_bytes).unwrap();
        assert_eq!(normalized, expected, "normalization must alter only truncation and padding");
    }
}

#[test]
fn constructor_preserves_unknown_vocabulary_and_configuration_error_precedence() {
    let directory = TemporaryModelDirectory::empty();
    let mut specification = serde_json::json!({
        "version": "1.0", "truncation": null, "padding": null,
        "added_tokens": [], "normalizer": null, "pre_tokenizer": null,
        "post_processor": null, "decoder": null,
        "model": { "type": "WordLevel", "unk_token": "[UNK]", "vocab": { "[UNK]": 0, "known": 1 } },
    });
    fs::write(directory.path.join("tokenizer.json"), serde_json::to_vec(&specification).unwrap()).unwrap();
    let error = StrictModelInputs::load(&directory.path, DEFAULT_RETAINED_TOKEN_LIMIT).err().unwrap();
    assert_eq!(error.to_string(), "failed to read model configuration");
    specification["unk_token"] = serde_json::json!("top-level-distractor");
    fs::write(directory.path.join("tokenizer.json"), serde_json::to_vec(&specification).unwrap()).unwrap();
    let error = StrictModelInputs::load(&directory.path, DEFAULT_RETAINED_TOKEN_LIMIT).err().unwrap();
    assert_eq!(error.to_string(), "failed to load tokenizer artifact",
        "an unsupported top-level rule must not override the nested rule or bypass tokenizer validation");
    specification.as_object_mut().unwrap().remove("unk_token");
    specification["model"]["vocab"].as_object_mut().unwrap().remove("[UNK]");
    fs::write(directory.path.join("tokenizer.json"), serde_json::to_vec(&specification).unwrap()).unwrap();
    let error = StrictModelInputs::load(&directory.path, DEFAULT_RETAINED_TOKEN_LIMIT).err().unwrap();
    assert_eq!(error.to_string(), "unk_token '[UNK]' not found in vocabulary");
    let error = StrictModelInputs::load(&directory.path, 0).err().unwrap();
    assert_eq!(error.to_string(), "retained token limit must be positive");
}

#[test]
fn constructor_preserves_malformed_tokenizer_error_precedence() {
    let directory = TemporaryModelDirectory::empty();
    for (bytes, message) in [
        (b"[".as_slice(), "failed to parse tokenizer artifact"),
        (b"[]".as_slice(), "tokenizer artifact is not a JSON object"),
    ] {
        fs::write(directory.path.join("tokenizer.json"), bytes).unwrap();
        let error = StrictModelInputs::load(&directory.path, DEFAULT_RETAINED_TOKEN_LIMIT).err().unwrap();
        assert_eq!(error.to_string(), message);
    }
}
