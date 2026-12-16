import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  createEttinPairTokenizer,
  createEttinScorer,
  inspectEttinTruncation,
} from './ettin-scorer.mjs';
import { verifyNumericalHealthReceipt, verifyTokenizerReceipt } from './qualify.mjs';

const DEFAULT_MODEL_DIR = '/tmp/satori-phase0/models/ettin-17m';
const ENV_MODEL_DIR = process.env.SATORI_ETTIN_MODEL_DIR?.trim();
const MODEL_DIR = ENV_MODEL_DIR || (fs.existsSync(DEFAULT_MODEL_DIR) ? DEFAULT_MODEL_DIR : null);
const HAS_MODEL = Boolean(
  MODEL_DIR
  && fs.existsSync(path.join(MODEL_DIR, 'onnx/model_quint8_avx2_full_head.onnx'))
  && fs.existsSync(path.join(MODEL_DIR, 'tokenizer.json')),
);

test('createEttinPairTokenizer rejects invalid paths and invalid maxLength', () => {
  assert.throws(() => createEttinPairTokenizer(''), TypeError);
  assert.throws(() => createEttinPairTokenizer('/nonexistent/tokenizer.json', { maxLength: 2 }), RangeError);
});

test(
  'Ettin-17M pair tokenizer achieves 32/32 + boundary (511/512/513) exact token-ID & mask parity',
  { skip: !HAS_MODEL && 'Ettin-17M artifacts absent (set SATORI_ETTIN_MODEL_DIR)' },
  () => {
    const tokRefPath = path.join(MODEL_DIR, 'tokenizer-reference.json');
    assert.equal(fs.existsSync(tokRefPath), true, `Missing ${tokRefPath}`);
    const tokRef = JSON.parse(fs.readFileSync(tokRefPath, 'utf8'));
    const pairTok = createEttinPairTokenizer(path.join(MODEL_DIR, 'tokenizer.json'), { maxLength: 512 });

    const sampleRows = [];
    let realSamples = 0;
    for (const sample of tokRef.samples) {
      const encoded = pairTok.encodePair(sample.query, sample.document);
      assert.ok(encoded.input_ids.data instanceof BigInt64Array);
      assert.ok(encoded.attention_mask.data instanceof BigInt64Array);

      const actualIds = Array.from(encoded.input_ids.data, Number);
      const actualMask = Array.from(encoded.attention_mask.data, Number);
      const sameIds = actualIds.length === sample.inputIds.length
        && actualIds.every((v, idx) => v === sample.inputIds[idx]);
      const sameMask = actualMask.length === sample.attentionMask.length
        && actualMask.every((v, idx) => v === sample.attentionMask[idx]);

      assert.equal(sameIds, true, `Token ID mismatch on ${sample.id}`);
      assert.equal(sameMask, true, `Attention mask mismatch on ${sample.id}`);
      assert.equal(actualIds[0], tokRef.clsId, `${sample.id} must start with [CLS]`);
      assert.equal(actualIds[actualIds.length - 1], tokRef.sepId, `${sample.id} must end with [SEP]`);
      const sepCount = actualIds.filter((id) => id === tokRef.sepId).length;
      assert.equal(sepCount, 2, `${sample.id} must contain exactly 2 [SEP] tokens`);
      assert.ok(actualMask.every((m) => m === 1), `${sample.id} mask must be all ones`);

      const truncInfo = inspectEttinTruncation(pairTok, sample.query, sample.document);
      assert.equal(truncInfo.pairTokens, actualIds.length);
      assert.equal(truncInfo.pairTokens, 3 + truncInfo.queryTokens + truncInfo.docTokensKept);
      assert.equal(typeof truncInfo.survivingDocText, 'string');
      if (sample.id === 'boundary_511') {
        assert.equal(truncInfo.pairTokens, 511);
        assert.equal(truncInfo.truncated, false);
      } else if (sample.id === 'boundary_512') {
        assert.equal(truncInfo.pairTokens, 512);
        assert.equal(truncInfo.truncated, false);
      } else if (sample.id === 'boundary_513') {
        assert.equal(truncInfo.pairTokens, 512);
        assert.equal(truncInfo.truncated, true);
      } else {
        realSamples += 1;
      }

      sampleRows.push({
        sample: sample.index,
        tokens: actualIds.length,
        sameIds,
        sameMask,
        endsWithSep: actualIds[actualIds.length - 1] === tokRef.sepId,
        sepCount,
      });
    }

    assert.equal(realSamples, 32);
    const receiptCheck = verifyTokenizerReceipt({
      tokenizerSha256: tokRef.tokenizerSha256,
      samples: realSamples,
      allIdsExact: true,
      allMasksExact: true,
      terminalSepPreservedOnTruncation: true,
      separatorCountPerPair: 2,
      sampleRows,
    });
    assert.deepEqual(receiptCheck, { passed: true, errors: [] });
  },
);

test(
  'Ettin-17M Node onnxruntime-node scorer matches Python ORT within 1e-5 and passes numerical health',
  { skip: !HAS_MODEL && 'Ettin-17M artifacts absent (set SATORI_ETTIN_MODEL_DIR)' },
  async () => {
    const parityPath = path.join(MODEL_DIR, 'parity-receipt.json');
    const tokRefPath = path.join(MODEL_DIR, 'tokenizer-reference.json');
    assert.equal(fs.existsSync(parityPath), true, `Missing ${parityPath}`);
    assert.equal(fs.existsSync(tokRefPath), true, `Missing ${tokRefPath}`);

    const parity = JSON.parse(fs.readFileSync(parityPath, 'utf8'));
    const tokRef = JSON.parse(fs.readFileSync(tokRefPath, 'utf8'));
    const realPairs = tokRef.samples.slice(0, 32);
    const modelPath = path.join(MODEL_DIR, 'onnx/model_quint8_avx2_full_head.onnx');
    const tokenizerPath = path.join(MODEL_DIR, 'tokenizer.json');

    const scorer = await createEttinScorer({
      modelPath,
      tokenizerPath,
      maxLength: 512,
      intraOpNumThreads: 4,
    });

    try {
      let maxDiff = 0;
      let totalElapsedMs = 0;
      let peakRssBytes = 0;
      const nodeScores = [];

      for (let i = 0; i < realPairs.length; i += 1) {
        const pair = realPairs[i];
        const expectedOnnx = parity.headReceipt.referenceRows[i].onnx;
        const out = await scorer.score(pair.query, [pair.document]);
        assert.equal(out.scores.length, 1);
        assert.ok(Number.isFinite(out.scores[0]));
        assert.ok(out.elapsedMs >= 0 && out.perDocMs >= 0);
        assert.ok(out.peakRssBytes > 0);
        totalElapsedMs += out.elapsedMs;
        if (out.peakRssBytes > peakRssBytes) peakRssBytes = out.peakRssBytes;

        const diff = Math.abs(out.scores[0] - expectedOnnx);
        if (diff > maxDiff) maxDiff = diff;
        assert.ok(diff <= 1e-5, `Node vs Python ORT diff ${diff} > 1e-5 on ${pair.id}`);
        nodeScores.push(out.scores[0]);
      }

      const scoreSpread = Math.max(...nodeScores) - Math.min(...nodeScores);
      assert.ok(scoreSpread >= 0.05, `Degenerate scoreSpread: ${scoreSpread}`);
      const health = verifyNumericalHealthReceipt({
        platform: 'linux-x64-avx2',
        runtimeProvider: 'onnxruntime-node@1.30.0-cpu',
        modelSha256: parity.fusedModel.sha256,
        allOutputsFinite: nodeScores.every(Number.isFinite),
        shapesValid: true,
        scoreSpread,
      });
      assert.deepEqual(health, { passed: true, errors: [] });

      // Exercise batch=1 sequential multi-document call & inspectEttinTruncation
      const multi = await scorer.score(realPairs[0].query, realPairs.slice(0, 4).map((p) => p.document));
      assert.equal(multi.scores.length, 4);
      assert.ok(multi.perDocMs > 0);

      console.log(JSON.stringify({
        nodeVsPythonOrtMaxDiff: maxDiff,
        scoreSpread,
        totalElapsedMs32Pairs: Number(totalElapsedMs.toFixed(2)),
        meanPerPairMs: Number((totalElapsedMs / realPairs.length).toFixed(2)),
        peakRssMiB: Number((peakRssBytes / (1024 * 1024)).toFixed(2)),
      }));
    } finally {
      await scorer.close();
    }
  },
);
