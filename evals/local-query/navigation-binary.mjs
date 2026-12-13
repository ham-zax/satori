// Private evaluation layout. Repeated object shapes are stored once in row zero.
// Scalar payloads follow shape order, with length-prefixed UTF-8 strings.
import assert from 'node:assert/strict';
import { tokenizeMetadataField } from '../../packages/mcp/dist/core/search-symbol-metadata-bm25.js';

export function encoder() {
  const shapes = new Map();
  function shape(value) {
    if (value === null) return null;
    if (Array.isArray(value)) return value.map(shape);
    if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,shape(v)]));
    return typeof value;
  }
  function encode(record) {
    const value = JSON.parse(JSON.stringify(record));
    const schema = JSON.stringify(shape(value));
    if (!shapes.has(schema)) shapes.set(schema, shapes.size);
    const chunks = [];
    function emit(v) {
      if (v === null) return;
      if (typeof v === 'object') { for (const field of Object.values(v)) emit(field); return; }
      if (typeof v === 'string') {
        const b = Buffer.allocUnsafe(4 + Buffer.byteLength(v));
        b.writeUInt32LE(b.length - 4);
        b.write(v, 4);
        chunks.push(b);
      } else {
        const b = Buffer.allocUnsafe(8);
        b.writeDoubleLE(Number(v));
        chunks.push(b);
      }
    }
    const header = Buffer.alloc(4);
    header.writeUInt32LE(shapes.get(schema));
    chunks.push(header);
    emit(value);
    return Buffer.concat(chunks);
  }
  return { encode, schemas: () => [...shapes.keys()].map(s => JSON.parse(s)) };
}

export function decoder(schemas) {
  function compile(shape) {
    if (shape === null) return () => null;
    if (shape === 'string') return s => {
      const length = s.data.readUInt32LE(s.pos);
      s.pos += 4;
      return s.data.toString('utf8', s.pos, s.pos += length);
    };
    if (shape === 'number' || shape === 'boolean') return s => {
      const n = s.data.readDoubleLE(s.pos);
      s.pos += 8;
      return shape === 'number' ? n : Boolean(n);
    };
    if (Array.isArray(shape)) {
      const items = shape.map(compile);
      return s => items.map(read => read(s));
    }
    const keys = Object.keys(shape);
    assert(!keys.includes('__proto__'));
    const reads = Object.values(shape).map(compile);
    return s => {
      const obj = {};
      for (let i = 0; i < keys.length; i++) obj[keys[i]] = reads[i](s);
      return obj;
    };
  }
  const readers = schemas.map(compile);
  return (data, count) => {
    const s = { data, pos: 0 };
    const result = [];
    for (let i = 0; i < count; i++) {
      const id = data.readUInt32LE(s.pos);
      s.pos += 4;
      result.push(readers[id](s));
    }
    assert.equal(s.pos, data.length);
    return result;
  };
}

// Persist IDF from JS to preserve Math.log rounding. Tie ordinals follow JS UTF-16 order.
export function addMetadata(symbols, rows, keys) {
  const terms = new Map();
  const ids = symbols.map((_,i) => i).filter(i => symbols[i].kind !== 'file' && symbols[i].name);
  ids.sort((a,b) => {
    const left = symbols[a].symbolInstanceId;
    const right = symbols[b].symbolInstanceId;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  let total = 0;
  for (const [tie,i] of ids.entries()) {
    const symbol = symbols[i];
    const tokens = [symbol.name, symbol.qualifiedName ?? '', symbol.file ?? ''].flatMap(tokenizeMetadataField);
    total += tokens.length;
    const counts = new Map();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    for (const [token, tf] of counts) {
      if (!terms.has(token)) terms.set(token, []);
      terms.get(token).push(i + 1, tie, tf, tokens.length);
    }
  }
  for (const [term, list] of terms) {
    const df = list.length / 4;
    const bytes = Buffer.allocUnsafe(16 + list.length * 4);
    bytes.writeDoubleLE(Math.log(1 + (ids.length - df + 0.5) / (df + 0.5)));
    bytes.writeDoubleLE(total / ids.length, 8);
    list.forEach((v,i) => bytes.writeUInt32LE(v, 16 + 4*i));
    keys.push({ key: Buffer.from('term:' + term), refs: [rows.length], base: 0 });
    rows.push(bytes);
  }
}

export function ranker(db, rows) {
  return (query, limit = 12, accepts = () => true) => {
    if (!Number.isSafeInteger(limit) || limit <= 0) return [];
    const terms = [...new Set(tokenizeMetadataField(query))].map(t => 'term:' + t);
    if (!terms.length) return [];
    const ranked = db.rank(terms);
    const hits = [];
    for (let i = 0; i < ranked.length; i += 64) {
      const batch = ranked.slice(i, i + 64);
      const symbols = rows(Uint32Array.from(batch, r => r.id));
      for (const [j,symbol] of symbols.entries()) {
        if (accepts(symbol)) hits.push({ symbol, score: batch[j].score });
        if (hits.length === limit) return hits;
      }
    }
    return hits;
  };
}
