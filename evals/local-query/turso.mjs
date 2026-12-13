import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";

const DIM = 256;
const VEC_BYTES = DIM * 4;
const TOP_K = 50;
const NUM_PASSES = 4;

function loadTurso() {
  const modulesDir = process.env.TURSO_MODULES;
  if (!modulesDir) throw new Error("Set TURSO_MODULES to the external node_modules directory");
  const require = createRequire(path.resolve(modulesDir, "..", "package.json"));
  return require("@tursodatabase/database");
}

function parseLines(filePath) {
  let text = fs.readFileSync(filePath, "utf8");
  if (text.endsWith("\n")) {
    text = text.slice(0, -1);
  }
  if (text.endsWith("\r")) {
    text = text.slice(0, -1);
  }
  if (text.length === 0) {
    return [];
  }
  return text.split("\n");
}

function loadVectors(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.byteLength % VEC_BYTES !== 0) {
    throw new Error(
      `Invalid float32 vector file ${filePath}: byteLength ${buf.byteLength} is not a multiple of ${VEC_BYTES}`
    );
  }
  const count = buf.byteLength / VEC_BYTES;
  const rows = new Array(count);
  for (let i = 0; i < count; i++) {
    rows[i] = buf.subarray(i * VEC_BYTES, (i + 1) * VEC_BYTES);
  }
  return rows;
}

function fnv1a32(buf) {
  let h = 0x811c9dc5;
  for (let i = 0; i < buf.length; i++) {
    h ^= buf[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function readMemoryKiB() {
  const status = fs.readFileSync("/proc/self/status", "utf8");
  const smaps = fs.readFileSync("/proc/self/smaps_rollup", "utf8");
  return {
    peakKiB: Number(status.match(/^VmHWM:\s+(\d+)\s+kB/m)[1]),
    pssKiB: Number(smaps.match(/^Pss:\s+(\d+)\s+kB/m)[1]),
  };
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function cmdBuild(dir, dbPath) {
  const { connect } = loadTurso();

  for (const suffix of ["", "-wal", "-shm"]) {
    if (fs.existsSync(dbPath + suffix)) throw new Error("Build requires a new database");
  }
  const vectors = loadVectors(path.join(dir, "vectors.f32"));
  const terms = parseLines(path.join(dir, "terms.txt"));
  if (terms.length !== vectors.length) {
    throw new Error(
      `Document count mismatch: vectors=${vectors.length}, terms=${terms.length}`
    );
  }
  const navLines = parseLines(path.join(dir, "nav.tsv"));

  const db = await connect(dbPath, {
    experimental: ["index_method"],
  });

  try {
    // Keep the full vector scan independent of large lexical bodies.
    await db.exec("CREATE TABLE vectors (id INTEGER PRIMARY KEY, vec BLOB NOT NULL)");
    await db.exec(
      "CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT NOT NULL)"
    );
    await db.exec(
      "CREATE TABLE nav (k TEXT PRIMARY KEY, payload TEXT NOT NULL)"
    );

    const insertAll = db.transactionAsync(async (txn) => {
      const insDoc = await txn.prepare(
        "INSERT INTO docs (id, body) VALUES (?1, ?2)"
      );
      const insVec = await txn.prepare("INSERT INTO vectors VALUES (?1, ?2)");
      for (let i = 0; i < vectors.length; i++) {
        await insDoc.run(i, terms[i]);
        await insVec.run(i, vectors[i]);
      }

      const insNav = await txn.prepare(
        "INSERT INTO nav (k, payload) VALUES (?1, ?2)"
      );
      for (let i = 0; i < navLines.length; i++) {
        const line = navLines[i];
        if (line.length === 0) continue;
        const tab = line.indexOf("\t");
        if (tab === -1) {
          throw new Error(`Malformed nav.tsv line ${i}: missing tab`);
        }
        await insNav.run(line.slice(0, tab), line.slice(tab + 1));
      }
    });
    await insertAll();

    await db.exec("CREATE INDEX idx_fts ON docs USING fts (body)");
    await db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    await db.close();
  }
}

async function cmdRun(dir, dbPath) {
  const { connect } = loadTurso();

  const denseQueries = loadVectors(path.join(dir, "queries.f32"));
  const lexQueries = parseLines(path.join(dir, "queries.txt"));
  const navKeys = parseLines(path.join(dir, "keys.txt"));

  const openStart = performance.now();
  const db = await connect(dbPath, {
    readonly: true,
    fileMustExist: true,
    experimental: ["index_method"],
  });
  const denseStmt = await db.prepare(
    `SELECT id, vector_distance_cos(vec, ?1) AS d FROM vectors ORDER BY d ASC, id ASC LIMIT ${TOP_K}`
  );
  denseStmt.raw(true);

  // A secondary SQL sort key disables native FTS scoring in Turso 0.8.4.
  // Expand across cutoff ties before sorting by ordinal in the caller.
  const lexStatement = async limit => {
    const stmt = await db.prepare(
      `SELECT id, fts_score(body, ?1) AS s FROM docs WHERE fts_match(body, ?1) ORDER BY s DESC LIMIT ${limit}`
    );
    stmt.raw(true);
    return stmt;
  };
  const lexStmt = await lexStatement(TOP_K + 1);

  const navStmt = await db.prepare("SELECT payload FROM nav WHERE k = ?1");
  navStmt.pluck(true);
  const openMs = performance.now() - openStart;
  emit({ op: "open", ms: openMs });

  try {
    for (let pass = 0; pass < NUM_PASSES; pass++) {
      for (let i = 0; i < denseQueries.length; i++) {
        const t0 = performance.now();
        const rows = await denseStmt.all(denseQueries[i]);
        const hits = new Array(rows.length);
        for (let r = 0; r < rows.length; r++) {
          hits[r] = [rows[r][0], 1 - rows[r][1]];
        }
        hits.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
        const ms = performance.now() - t0;
        emit({ op: "dense", i, pass, ms, hits });
      }

      for (let i = 0; i < lexQueries.length; i++) {
        const t0 = performance.now();
        let limit = TOP_K + 1;
        let rows = await lexStmt.all(lexQueries[i]);
        while (rows.length === limit && rows[TOP_K - 1][1] === rows.at(-1)[1]) {
          limit *= 2;
          rows = await (await lexStatement(limit)).all(lexQueries[i]);
        }
        const hits = new Array(rows.length);
        for (let r = 0; r < rows.length; r++) {
          hits[r] = [rows[r][0], rows[r][1]];
        }
        hits.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
        const ms = performance.now() - t0;
        emit({ op: "lex", i, pass, ms, hits: hits.slice(0, TOP_K) });
      }

      for (let i = 0; i < navKeys.length; i++) {
        const t0 = performance.now();
        const payload = await navStmt.get(navKeys[i]);
        let bytes = 0;
        let hash = 0;
        if (payload !== undefined && payload !== null) {
          const buf = Buffer.from(payload, "utf8");
          bytes = buf.length;
          hash = fnv1a32(buf);
        }
        const ms = performance.now() - t0;
        emit({ op: "nav", i, pass, ms, bytes, hash });
      }
    }

    const mem = readMemoryKiB();
    emit({ op: "memory", peakKiB: mem.peakKiB, pssKiB: mem.pssKiB });
  } finally {
    await db.close();
  }
}

async function main() {
  const [, , cmd, dir, dbPath] = process.argv;
  if (!cmd || !dir || !dbPath || (cmd !== "build" && cmd !== "run")) {
    process.stderr.write("Usage: node turso.mjs <build|run> DIR DB\n");
    process.exitCode = 2;
    return;
  }
  if (cmd === "build") {
    await cmdBuild(dir, dbPath);
  } else {
    await cmdRun(dir, dbPath);
  }
}

main().catch((err) => {
  process.stderr.write((err && err.stack ? err.stack : String(err)) + "\n");
  process.exitCode = 1;
});
