// embeddings.json + embed-cache.json against vectors.db, one method for both.
// Linux (reads /proc/self/io). Run from the root of a built repository:
//   npm run build --workspace=@bastra-recall/core
//   node bench.mjs > numbers.json
// Each figure is the median of RUNS runs. "Bytes" is write_bytes of the writing process,
// with a sync after every write; it counts page cache folios, so for the database,
// which rewrites single pages inside them, it can be more than reaches the disk.
// Vectors are random, 1024 numbers each. Work files go to ./.bench-tmp, which has to
// be on a real disk, and are removed. SIZES=1000,6000 and RUNS=1 shorten a run.

import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DIM = 1024;
const SIZES = (process.env.SIZES ?? "1000,3000,6000,12000").split(",").map(Number);
const RUNS = Number(process.env.RUNS ?? 5);
/** A JSON write rewrites everything, so a few are enough; 600 rows span two WAL checkpoints. */
const CHANGES = { json: 5, db: 600 };
const FILES = { json: ["embeddings.json", "embed-cache.json"], db: ["vectors.db", "vectors.db-wal"] };

const files = (root, side) => FILES[side].map((f) => path.join(root, ".bastra", f)).filter(existsSync);
const vector = () => Float32Array.from({ length: DIM }, () => Math.random() - 0.5);
const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const round = (x, digits = 2) => Number(x.toFixed(digits));

// ── one phase, in a process of its own ──────────────────────────

async function open(root) {
  const dist = path.resolve("packages/core/dist/index.js");
  const { Vault, EmbeddingIndex } = await import(pathToFileURL(dist).href);
  const provider = { id: "bench", dim: DIM, embed: async (texts) => texts.map(vector) };
  return new EmbeddingIndex(new Vault(root), provider, path.join(root, ".bastra", "embeddings.json"));
}

/** What the index does after a change: both JSON files, or the changed rows. */
async function write(index, side) {
  if (side === "json") {
    await index.cache.save();
    await index.persist();
    return;
  }
  await index.store.save(index.vectors, index.cache);
  const checkpoint = index.store.checkpoint;
  if (checkpoint) {
    checkpoint.ref();
    await once(checkpoint, "exit");
  }
}

async function load(index, side) {
  if (side === "db") {
    index.vectors = await index.store.load(index.cache);
    return;
  }
  await index.load();
  await index.cache.load();
}

/** Longest stop of the event loop while `work` runs. */
async function longestStop(work) {
  let longest = 0;
  let last = performance.now();
  let running = true;
  const turn = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    if (running) setImmediate(turn);
  };
  setImmediate(turn);
  await new Promise((r) => setTimeout(r, 5));
  longest = 0;
  await work();
  await new Promise((r) => setImmediate(r));
  running = false;
  return longest;
}

const writtenBytes = () => Number(/^write_bytes: (\d+)/m.exec(readFileSync("/proc/self/io", "utf8"))[1]);
/** A page that is still dirty is not counted again, so every write is followed by this. */
const flush = (root, side) => execFileSync("sync", files(root, side));

async function phase(name, side, root) {
  const index = await open(root);
  if (name === "create") {
    for (let i = 0; i < Number(process.env.N); i++) {
      index.vectors.set(`m${i}`, vector());
      index.cache.set(`m${i}`, "0".repeat(64));
    }
    const before = writtenBytes();
    await write(index, side);
    await index.store?.close();
    flush(root, side);
    const bytesFirstWrite = writtenBytes() - before;
    return { bytesFirstWrite, bytesOnDisk: files(root, side).reduce((sum, f) => sum + statSync(f).size, 0) };
  }
  if (name === "start") {
    const t = performance.now();
    await load(index, side);
    const ms = performance.now() - t;
    if (index.vectors.size !== Number(process.env.N)) throw new Error(`read ${index.vectors.size} vectors`);
    await index.store?.close();
    return { ms: round(ms) };
  }
  // As in a daemon after a restart: the files are in the page cache because they were read.
  await load(index, side);
  const n = index.vectors.size;
  const stops = [];
  const before = writtenBytes();
  for (let i = 0; i < CHANGES[side]; i++) {
    const id = `m${(i * 37) % n}`;
    index.vectors.set(id, vector());
    index.cache.set(id, i.toString(16).padStart(64, "f"));
    stops.push(round(await longestStop(() => write(index, side))));
    flush(root, side);
  }
  const bytesPerChange = Math.round((writtenBytes() - before) / CHANGES[side]);
  await index.store?.close();
  return { bytesPerChange, stops };
}

// ── the runs ────────────────────────────────────────────────────

function child(name, side, root, n) {
  const env = {
    ...process.env,
    N: String(n),
    BASTRA_VECTOR_DB: side === "db" ? "1" : "0",
    BASTRA_VAULT_ROOTS_PATH: path.join(root, "roots.json"),
  };
  const args = [fileURLToPath(import.meta.url), "--phase", name, side, root];
  const out = execFileSync(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 });
  return JSON.parse(out.toString().trim().split("\n").at(-1));
}

function main() {
  const work = path.resolve(".bench-tmp");
  mkdirSync(work, { recursive: true });
  const type = statfsSync(work).type;
  if (type === 0x01021994 || type === 0x858458f6) throw new Error(`${work} is in memory, not on a disk`);
  const runs = [];
  try {
    for (const n of SIZES) {
      for (let run = 1; run <= RUNS; run++) {
        for (const side of run % 2 ? ["json", "db"] : ["db", "json"]) {
          const root = path.join(work, `${side}-${n}-${run}`);
          mkdirSync(root);
          const { bytesFirstWrite, bytesOnDisk } = child("create", side, root, n);
          const startWarmMs = child("start", side, root, n).ms;
          for (const f of files(root, side)) execFileSync("dd", [`if=${f}`, "iflag=nocache", "count=0"], { stdio: "ignore" });
          const startColdMs = child("start", side, root, n).ms;
          const { bytesPerChange, stops } = child("change", side, root, n);
          runs.push({
            n, side, run, bytesOnDisk, bytesFirstWrite, bytesPerChange,
            stopMedianMs: round(median(stops)), stopMaxMs: Math.max(...stops),
            startWarmMs, startColdMs, stopsMs: stops,
          });
          console.error(`n=${n} run=${run} ${side}: ${bytesPerChange} B, stop ${round(median(stops))} ms`);
          rmSync(root, { recursive: true, force: true });
        }
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  const summary = [];
  for (const n of SIZES) {
    for (const side of ["json", "db"]) {
      const of = runs.filter((r) => r.n === n && r.side === side);
      const mid = (key) => round(median(of.map((r) => r[key])));
      summary.push({
        n, side,
        bytesPerChange: mid("bytesPerChange"), bytesOnDisk: mid("bytesOnDisk"),
        bytesFirstWrite: mid("bytesFirstWrite"),
        stopMedianMs: mid("stopMedianMs"), stopMaxMs: mid("stopMaxMs"),
        stopWorstOfAllRunsMs: Math.max(...of.map((r) => r.stopMaxMs)),
        startWarmMs: mid("startWarmMs"), startColdMs: mid("startColdMs"),
      });
    }
  }
  new console.Console(process.stderr).table(summary);
  const machine = { node: process.version, platform: `${os.type()} ${os.arch()}`, cpu: os.cpus()[0].model, dim: DIM };
  process.stdout.write(`${JSON.stringify({ machine, runsPerPoint: RUNS, changesPerRun: CHANGES, summary, runs })}\n`);
}

if (process.argv[2] === "--phase") {
  const [name, side, root] = process.argv.slice(3);
  process.stdout.write(`${JSON.stringify(await phase(name, side, root))}\n`);
} else {
  main();
}
