// Many vectors through the real EmbeddingIndex, without the note files.
// node scale.mjs <repo> <vault> <count> <a|b|json>
import * as path from "node:path";
const [repo, root, countText, role] = process.argv.slice(2);
const core = await import(path.join(repo, "packages/core/dist/index.js"));
const count = Number(countText);
const DIM = 1024;
const memories = new Map();
for (let n = 0; n < count; n++) {
  const id = `m${n}`;
  memories.set(id, { fm: { id, title: id, tags: [], recall_when: [], summary: "s" }, body: id });
}
const vault = { root, list: () => [...memories.values()], get: (id) => memories.get(id), on: () => () => undefined };
let texts = 0;
const provider = {
  id: "stub", dim: DIM,
  async embed(batch) {
    texts += batch.length;
    return batch.map((text) => {
      let x = Number(text.split("\n")[0].slice(1)) + 1;
      return Float32Array.from({ length: DIM }, () => ((x = (x * 48271) % 2147483647) / 2147483647) - 0.5);
    });
  },
};
const errors = [];
console.error = (...a) => { const t = a.map(String).join(" "); if (/error|journal:/i.test(t)) errors.push(t.slice(0, 200)); };
let peak = 0, late = 0, busy = 0, last = performance.now(), cpu = process.cpuUsage(), faults = 0, waits = 0, usage = process.resourceUsage();
setInterval(() => { const t = performance.now(); const c = process.cpuUsage(cpu), u = process.resourceUsage(); if (t - last - 20 > late) { late = t - last - 20; busy = (c.user + c.system) / 1000; faults = u.majorPageFault - usage.majorPageFault; waits = u.involuntaryContextSwitches - usage.involuntaryContextSwitches; } last = t; cpu = process.cpuUsage(); usage = u; peak = Math.max(peak, process.memoryUsage().rss); }, 20).unref();
const began = performance.now();
const index = new core.EmbeddingIndex(vault, provider, path.join(root, ".bastra", "embeddings.json"));
// The stub is faster than any model; the hash cache, written in full per batch, would hide the vector file.
if (role === "json") index.cache.save = async () => undefined;
await index.start();
const until = async (cond) => { while (!cond()) await new Promise((r) => setTimeout(r, 50)); };
await until(() => index.pendingSize() === 0 && index.inFlightCount() === 0 && index.size() === count);
const ready = performance.now() - began;
await index.stop();
const store = index.runtimeHealth().store;
const probe = index.snapshot().get(`m${count - 1}`);
const same = Buffer.from(probe.buffer, probe.byteOffset, probe.byteLength).equals(Buffer.from((await provider.embed([`m${count - 1}\n`]))[0].buffer));
console.log(JSON.stringify({ role, texts: texts - 1, same, ready_s: +(ready / 1000).toFixed(1), total_s: +((performance.now() - began) / 1000).toFixed(1), peak_mb: Math.round(peak / 1e6), longest_block_ms: Math.round(late), block_cpu_ms: Math.round(busy), block_page_faults: faults, block_preempted: waits, rows: store.rows, error: store.last_error, share: store.share, errors: errors.slice(0, 2) }));
process.exit(0);
