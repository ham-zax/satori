// Evaluation-only Ettin-17M cross-encoder scorer for offline shootout benchmarking.
// Uses only already-installed @huggingface/tokenizers and onnxruntime-node from packages/mcp.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SATORI_REPO = path.resolve(HERE, '../..');
const mcpRequire = createRequire(path.join(SATORI_REPO, 'packages/mcp/package.json'));

export const DEFAULT_ETTIN_MAX_LENGTH = 512;
export const DEFAULT_ETTIN_INTRA_OP_THREADS = 4;

function resolveTokenizerFiles(tokenizerPath) {
  if (typeof tokenizerPath !== 'string' || tokenizerPath.trim().length === 0) {
    throw new TypeError('tokenizerPath must be a non-empty file or directory path.');
  }
  const resolved = path.resolve(tokenizerPath);
  const stat = fs.statSync(resolved);
  const tokenizerJsonPath = stat.isDirectory() ? path.join(resolved, 'tokenizer.json') : resolved;
  const configPath = path.join(path.dirname(tokenizerJsonPath), 'tokenizer_config.json');
  const tokenizerJson = JSON.parse(fs.readFileSync(tokenizerJsonPath, 'utf8'));
  const tokenizerConfig = fs.existsSync(configPath)
    ? JSON.parse(fs.readFileSync(configPath, 'utf8'))
    : {};
  return { tokenizerJsonPath, tokenizerJson, tokenizerConfig };
}

function truncateLongestFirst(aLen, bLen, budget) {
  let keptA = aLen;
  let keptB = bLen;
  while (keptA + keptB > budget) {
    if (keptA >= keptB) {
      keptA -= 1;
    } else {
      keptB -= 1;
    }
  }
  return { keptA, keptB };
}

/**
 * Creates a pair tokenizer matching ModernBERT / Ettin cross-encoder contract:
 * - preserve_case (no lowercasing)
 * - [CLS] A [SEP] B [SEP]
 * - longest_first truncation before special-token template (terminal [SEP] always preserved)
 * - all_ones_pair_mask
 */
export function createEttinPairTokenizer(tokenizerPath, options = {}) {
  const maxLength = options.maxLength ?? DEFAULT_ETTIN_MAX_LENGTH;
  if (!Number.isSafeInteger(maxLength) || maxLength < 3) {
    throw new RangeError(`maxLength must be an integer >= 3; got ${maxLength}.`);
  }

  const { Tokenizer } = mcpRequire('@huggingface/tokenizers');
  const { tokenizerJson, tokenizerConfig } = resolveTokenizerFiles(tokenizerPath);
  const rawTokenizer = new Tokenizer(tokenizerJson, tokenizerConfig);

  const clsToken = typeof tokenizerConfig.cls_token === 'string' ? tokenizerConfig.cls_token : '[CLS]';
  const sepToken = typeof tokenizerConfig.sep_token === 'string' ? tokenizerConfig.sep_token : '[SEP]';
  const clsId = rawTokenizer.token_to_id(clsToken);
  const sepId = rawTokenizer.token_to_id(sepToken);
  if (!Number.isSafeInteger(clsId) || !Number.isSafeInteger(sepId)) {
    throw new Error(`Ettin tokenizer missing special token IDs (${clsToken}=${clsId}, ${sepToken}=${sepId}).`);
  }

  const contentBudget = maxLength - 3;

  function encodeSegments(query, document) {
    if (typeof query !== 'string' || typeof document !== 'string') {
      throw new TypeError('Both query and document must be strings.');
    }
    const encA = rawTokenizer.encode(query, { add_special_tokens: false });
    const encB = rawTokenizer.encode(document, { add_special_tokens: false });
    const rawA = encA.ids;
    const rawB = encB.ids;
    const { keptA, keptB } = truncateLongestFirst(rawA.length, rawB.length, contentBudget);
    const keptAIds = keptA === rawA.length ? rawA : rawA.slice(0, keptA);
    const keptBIds = keptB === rawB.length ? rawB : rawB.slice(0, keptB);
    return {
      rawA,
      rawB,
      keptAIds,
      keptBIds,
      truncated: keptA < rawA.length || keptB < rawB.length,
    };
  }

  function encodePair(query, document) {
    const { rawA, rawB, keptAIds, keptBIds, truncated } = encodeSegments(query, document);
    const totalLen = 3 + keptAIds.length + keptBIds.length;
    const inputIds = new BigInt64Array(totalLen);
    const attentionMask = new BigInt64Array(totalLen);
    let offset = 0;
    inputIds[offset++] = BigInt(clsId);
    for (let i = 0; i < keptAIds.length; i += 1) {
      inputIds[offset++] = BigInt(keptAIds[i]);
    }
    inputIds[offset++] = BigInt(sepId);
    for (let i = 0; i < keptBIds.length; i += 1) {
      inputIds[offset++] = BigInt(keptBIds[i]);
    }
    inputIds[offset] = BigInt(sepId);
    attentionMask.fill(1n);

    return {
      input_ids: { data: inputIds, dims: [1, totalLen] },
      attention_mask: { data: attentionMask, dims: [1, totalLen] },
      tokenCount: totalLen,
      queryTokens: keptAIds.length,
      queryTokensTotal: rawA.length,
      docTokensTotal: rawB.length,
      docTokensKept: keptBIds.length,
      truncated,
    };
  }

  function inspectTruncation(query, document) {
    const { rawB, keptAIds, keptBIds, truncated } = encodeSegments(query, document);
    const survivingDocText = !truncated
      ? document
      : rawTokenizer.decode(keptBIds, {
          skip_special_tokens: false,
          clean_up_tokenization_spaces: false,
        });
    return {
      pairTokens: 3 + keptAIds.length + keptBIds.length,
      queryTokens: keptAIds.length,
      docTokensTotal: rawB.length,
      docTokensKept: keptBIds.length,
      truncated,
      survivingDocText,
    };
  }

  return {
    maxLength,
    clsId,
    sepId,
    encodePair,
    inspectEttinTruncation: inspectTruncation,
  };
}

export function inspectEttinTruncation(pairTokenizer, query, document) {
  if (!pairTokenizer || typeof pairTokenizer.inspectEttinTruncation !== 'function') {
    throw new TypeError('First argument must be a tokenizer created by createEttinPairTokenizer.');
  }
  return pairTokenizer.inspectEttinTruncation(query, document);
}

/**
 * Creates a single-session, batch=1 sequential Ettin-17M cross-encoder scorer.
 */
export async function createEttinScorer({
  modelPath,
  tokenizerPath,
  maxLength = DEFAULT_ETTIN_MAX_LENGTH,
  intraOpNumThreads = DEFAULT_ETTIN_INTRA_OP_THREADS,
} = {}) {
  if (typeof modelPath !== 'string' || modelPath.trim().length === 0) {
    throw new TypeError('modelPath must be a non-empty path to the fused ONNX model.');
  }
  const resolvedModelPath = path.resolve(modelPath);
  const resolvedTokenizerPath = tokenizerPath
    ? path.resolve(tokenizerPath)
    : path.resolve(path.dirname(resolvedModelPath), '..', 'tokenizer.json');

  const pairTokenizer = createEttinPairTokenizer(resolvedTokenizerPath, { maxLength });
  const ort = mcpRequire('onnxruntime-node');
  const session = await ort.InferenceSession.create(resolvedModelPath, {
    executionProviders: ['cpu'],
    intraOpNumThreads,
    interOpNumThreads: 1,
    executionMode: 'sequential',
    graphOptimizationLevel: 'all',
  });

  async function score(query, documents) {
    if (typeof query !== 'string') {
      throw new TypeError('query must be a string.');
    }
    if (!Array.isArray(documents)) {
      throw new TypeError('documents must be an array of strings.');
    }

    let peakRssBytes = Math.max(
      process.memoryUsage().rss,
      process.resourceUsage().maxRSS * 1024,
    );
    const t0 = performance.now();
    const scores = new Array(documents.length);

    for (let i = 0; i < documents.length; i += 1) {
      const encoded = pairTokenizer.encodePair(query, documents[i]);
      const output = await session.run({
        input_ids: new ort.Tensor('int64', encoded.input_ids.data, encoded.input_ids.dims),
        attention_mask: new ort.Tensor('int64', encoded.attention_mask.data, encoded.attention_mask.dims),
      });
      const tensor = output.scores;
      if (
        !tensor
        || tensor.type !== 'float32'
        || !(tensor.data instanceof Float32Array)
        || tensor.data.length < 1
      ) {
        throw new Error('Ettin model returned an incompatible scores tensor.');
      }
      const val = Number(tensor.data[0]);
      if (!Number.isFinite(val)) {
        throw new Error(`Ettin model returned non-finite score at index ${i}: ${val}`);
      }
      scores[i] = val;
      const rssNow = process.memoryUsage().rss;
      if (rssNow > peakRssBytes) peakRssBytes = rssNow;
    }

    const elapsedMs = performance.now() - t0;
    peakRssBytes = Math.max(
      peakRssBytes,
      process.memoryUsage().rss,
      process.resourceUsage().maxRSS * 1024,
    );
    const perDocMs = documents.length > 0 ? elapsedMs / documents.length : 0;
    return { scores, elapsedMs, peakRssBytes, perDocMs };
  }

  async function close() {
    if (typeof session.release === 'function') {
      await session.release();
    }
  }

  return {
    tokenizer: pairTokenizer,
    score,
    close,
  };
}
