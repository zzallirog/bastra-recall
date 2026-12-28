import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import * as path from "node:path";
import { Vault } from "../src/vault.js";
import { hashEmbedContent, type EmbedCache } from "../src/embed-cache.js";
import { embedProviderId } from "../src/embed-input.js";
import { cosine, EmbeddingIndex, type EmbeddingProvider } from "../src/embeddings.js";
import { VectorJournal } from "../src/vector-journal.js";
import { copyVectors, localVectorDb, type VectorStore } from "../src/vector-store.js";

process.env.BASTRA_VECTOR_SHARE = "1";
process.env.BASTRA_VECTOR_DB = "local";

function memoryMd(id: string, title = id): string {
  return `---
id: ${id}
title: ${title}
type: lesson
summary: s
topic_path: [t]
tags: [t]
scope: t
recall_when: ["w"]
created: 2026-05-01
updated: 2026-05-01
---

body of ${id}
`;
}

/**
 * A text gives nearly the same numbers in every call, as one model does on two devices: close enough to be taken
 * from another machine, and still told from a vector made again. Another `build` gives other numbers.
 */
class CountingProvider implements EmbeddingProvider {
  texts: string[] = [];
  down = false;
  constructor(
    readonly id = "mock-a",
    public build = "",
    readonly dim = 4
  ) {}
  async embed(texts: string[]): Promise<Float32Array[]> {
    if (this.down) throw new Error("model is not there");
    this.texts.push(...texts);
    return texts.map((text) => {
      const bytes = createHash("sha256")
        .update(this.build + text)
        .digest();
      return Float32Array.from(
        { length: this.dim },
        (_, n) => bytes.readInt32LE(4 * n) / 2 ** 31 + Math.random() / 1e4
      );
    });
  }
}

async function waitFor(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (const end = Date.now() + 20_000; !(await cond()); await new Promise((r) => setTimeout(r, 20))) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
  }
}

/** One computer: its own data directory, its own view of the shared folder. */
class Machine {
  readonly provider: CountingProvider;
  readonly data: string;
  vault!: Vault;
  index!: EmbeddingIndex;
  constructor(
    base: string,
    readonly name: string,
    readonly root: string,
    model = "mock-a",
    build = ""
  ) {
    this.data = path.join(base, name);
    this.provider = new CountingProvider(model, build);
  }
  get share() {
    return this.index.runtimeHealth().store!.share!;
  }
  get db(): string {
    process.env.BASTRA_DB_PATH = path.join(this.data, "recall.db");
    return localVectorDb(this.root, path.join(this.root, ".bastra", "embeddings.json"))!;
  }
  async start(): Promise<this> {
    this.vault = new Vault(this.root);
    await this.vault.init();
    process.env.BASTRA_DB_PATH = path.join(this.data, "recall.db");
    this.index = new EmbeddingIndex(this.vault, this.provider, path.join(this.root, ".bastra", "embeddings.json"));
    await this.index.start();
    await this.quiet();
    return this;
  }
  async quiet(): Promise<void> {
    await waitFor(() => this.index.pendingSize() === 0 && this.index.inFlightCount() === 0, `${this.name} idle`);
  }
  /** What a save does here, and what the reconcile does on the other machines. */
  async edit(id: string, title: string): Promise<void> {
    await writeFile(path.join(this.root, `${id}.md`), memoryMd(id, title));
    await this.see(id);
  }
  async see(id: string): Promise<void> {
    await this.vault.reindexFile(path.join(this.root, `${id}.md`));
    await this.quiet();
  }
  vector(id: string): Float32Array | undefined {
    return this.index.snapshot().get(id);
  }
}

/** A private part of an index, to slow it down or to look at it. */
function inside<T>(index: EmbeddingIndex, name: "store" | "journal" | "cache"): T {
  return Reflect.get(index, name) as T;
}

interface Fixture {
  base: string;
  root: string;
  dir: string;
  machine(name: string, model?: string, build?: string): Machine;
  journals(): Promise<string[]>;
  lines(): Promise<number>;
}

async function withShare(count: number, run: (f: Fixture) => Promise<void>): Promise<void> {
  const base = await mkdtemp(path.join(tmpdir(), "bastra-vector-share-"));
  const root = path.join(base, "vault");
  const dir = path.join(root, ".bastra", "vector-journal");
  const machines: Machine[] = [];
  const journals = () => readdir(dir).catch(() => [] as string[]);
  try {
    await mkdir(root);
    for (let n = 0; n < count; n++) await writeFile(path.join(root, `m${n}.md`), memoryMd(`m${n}`));
    await run({
      base,
      root,
      dir,
      machine(name, model, build) {
        const made = new Machine(base, name, root, model, build);
        machines.push(made);
        return made;
      },
      journals,
      async lines() {
        const texts = await Promise.all((await journals()).map((name) => readFile(path.join(dir, name), "utf8")));
        return texts.join("").split("\n").length - 1;
      },
    });
  } finally {
    for (const m of machines) await m.index?.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

const HASHES = Array.from({ length: 400 }, (_, n) => n.toString(16).padStart(64, "0"));
const vectorsOf = (from: number, to: number) =>
  new Map(HASHES.slice(from, to).map((hash, n) => [hash, new Float32Array([from + n, 0.1, -0.2, 1e-30])]));
const MODEL = { id: "mock-a", dim: 4 };
const journalOf = (f: Fixture, name: string, model = MODEL) =>
  new VectorJournal(f.root, path.join(f.base, `${name}.writer`), model);
/** For tests of the files: every machine has the same model. */
const take = (journal: VectorJournal, hashes: ReadonlySet<string>) => journal.take(hashes, async () => 1);

describe("vector-share", { concurrency: true }, () => {
  test("a second machine takes every vector over, byte for byte, and embeds nothing", async () => {
    await withShare(130, async (f) => {
      const a = await f.machine("a").start();
      assert.equal(a.provider.texts.length, 130);
      await waitFor(async () => (await f.lines()) === 130, "journal of the first");
      const b = await f.machine("b").start();
      assert.equal(b.provider.texts.length, 1, "one text, to check the journal of the first");
      for (let n = 0; n < 130; n++) assert.deepEqual(b.vector(`m${n}`), a.vector(`m${n}`));
      await b.index.stop();
      assert.equal((await f.journals()).length, 1, "what was taken over is not written a second time");
      const again = await f.machine("b").start();
      assert.equal(again.provider.texts.length, 0, "and is in the local database");
      assert.equal(again.index.size(), 130);
    });
  });

  test("an edit reaches the other machine in both directions without a restart", async () => {
    await withShare(3, async (f) => {
      const a = await f.machine("a").start();
      await waitFor(async () => (await f.lines()) === 3, "first lines");
      const b = await f.machine("b").start();
      for (const [n, [here, there]] of [
        [a, b], // b has checked the journal of a, a checks the one of b in the next round
        [b, a],
        [a, b],
      ].entries()) {
        const [one, other] = [here.provider.texts.length, there.provider.texts.length];
        await here.edit("m1", `edit ${n}`);
        await waitFor(async () => (await f.lines()) === 4 + n, "line of the edit");
        await there.see("m1");
        assert.equal(here.provider.texts.length, one + 1);
        assert.equal(there.provider.texts.length, other + (n === 1 ? 1 : 0));
        assert.deepEqual(there.vector("m1"), here.vector("m1"));
      }
      assert.equal((await f.journals()).length, 2, "one file per machine");
    });
  });

  test("stop() in the middle of a write still gives the last vectors to the others", async () => {
    await withShare(3, async (f) => {
      const a = await f.machine("a").start();
      await waitFor(async () => (await f.lines()) === 3, "first lines");
      // Held in the store: the journal has not been asked yet when stop() comes.
      const store = inside<VectorStore>(a.index, "store");
      const save = store.save.bind(store);
      let saving = false;
      store.save = async (...args) => {
        saving = true;
        const written = await save(...args);
        await new Promise((r) => setTimeout(r, 200));
        return written;
      };
      await a.edit("m1", "just before the end");
      await waitFor(() => saving, "write under way");
      await a.index.stop();
      assert.equal(await f.lines(), 4);
    });
  });

  test("a change reported again while the journals are read is embedded once, a change back is not lost", async () => {
    await withShare(1, async (f) => {
      const a = await f.machine("a").start();
      const later = <T>(ms: number, value: T) => new Promise<T>((r) => setTimeout(() => r(value), ms));
      let work = 0;
      const embed = a.provider.embed.bind(a.provider);
      a.provider.embed = async (texts) => later(work, await embed(texts));
      const journal = inside<VectorJournal>(a.index, "journal");
      const take = journal.take.bind(journal);
      journal.take = async (...args) => later(100, await take(...args));
      const file = path.join(f.root, "m0.md");
      const report = async (title: string, pause: number) => {
        await writeFile(file, memoryMd("m0", title));
        await a.vault.reindexFile(file);
        await later(pause, undefined);
      };
      // The first call to the model ends while the second report waits for the journals, or after that.
      for (work of [50, 300]) {
        const before = a.provider.texts.length;
        for (let n = 0; n < 2; n++) await report(`once ${work}`, 40);
        await a.quiet();
        assert.equal(a.provider.texts.length, before + 1, `a call of ${work} ms`);
      }
      // Each one is taken up while the one before is with the model.
      for (const [title, pause] of [["two", 40] as const, ["three", 100] as const, ["two", 0] as const]) {
        await report(title, pause);
      }
      await a.quiet();
      const now = hashEmbedContent(a.vault.get("m0")!);
      const kept = inside<EmbedCache>(a.index, "cache").get("m0")?.hash;
      assert.equal(kept, now, "the vector is the one of the text");
    });
  });

  test("the vectors of another model are not taken", async () => {
    await withShare(3, async (f) => {
      await f.machine("a").start();
      await waitFor(async () => (await f.lines()) === 3, "first lines");
      const b = await f.machine("b", "mock-b").start();
      assert.equal(b.provider.texts.length, 3);
      const wide = journalOf(f, "c", { id: "mock-a", dim: 8 });
      assert.equal((await take(wide, new Set(b.vault.list().map(hashEmbedContent)))).size, 0);
    });
  });

  test("machines that send the model another form of the text do not take each other's vectors", async () => {
    await withShare(3, async (f) => {
      const [raw, other] = [embedProviderId("mock-a"), embedProviderId("mock-a", "titled")];
      const a = await f.machine("a", raw).start();
      await waitFor(async () => (await f.lines()) === 3, "first lines");
      const b = await f.machine("b", other).start();
      assert.equal(b.provider.texts.length, 3);
      await waitFor(async () => (await f.lines()) === 6, "lines of both");
      const c = await f.machine("c", raw).start();
      for (const id of ["m0", "m1", "m2"]) assert.deepEqual(c.vector(id), a.vector(id));
    });
  });

  test("health counts the exchange and says in words when a journal is of no use here", async () => {
    await withShare(130, async (f) => {
      const a = await f.machine("a").start();
      await waitFor(async () => (await f.lines()) === 130, "journal of a");
      assert.deepEqual([a.share.taken, a.share.embedded, a.share.others], [0, 130, []]);
      const [file] = await f.journals();

      const b = await f.machine("b").start();
      await waitFor(() => b.share.others[0]?.fits === 130, "count on b");
      assert.deepEqual([b.share.taken, b.share.embedded], [130, 0]);
      const [seen] = b.share.others;
      assert.deepEqual([seen.file, seen.records, seen.error], [file, 130, null]);
      assert.ok(seen.agreement! > 0.99);
      assert.ok(Math.abs(Date.parse(seen.last_write_at) - Date.now()) < 60_000);
      // One old vector is no fault: b is up to date, and its only line is for a text that has changed since.
      await b.edit("m1", "by b");
      await waitFor(async () => (await f.journals()).length === 2, "journal of b");
      await a.edit("m1", "by a");
      await waitFor(() => a.share.others[0]?.fits === 0, "count on a");
      assert.deepEqual([a.share.others[0].records, a.share.others[0].error], [1, null]);

      const c = await f.machine("c", "mock-a:latest").start();
      await waitFor(() => c.share.others.every(({ error }) => error !== null), "reason on c");
      assert.deepEqual([c.share.taken, c.share.embedded], [0, 130]);
      assert.match(
        c.share.others.find((o) => o.file === file)!.error!,
        /none .* mock-a%3Alatest\/4.* is for mock-a\/4$/
      );
      assert.equal(c.share.last_error, null, "the exchange itself works");
    });
  });

  test("a journal with the hashes of another version is named in health", async () => {
    await withShare(3, async (f) => {
      const file = path.join(f.dir, "0000000000000000.1.log");
      await journalOf(f, "old").publish(vectorsOf(0, 3), false);
      await rename(path.join(f.dir, (await f.journals())[0]), file);
      const a = await f.machine("a").start();
      await waitFor(() => a.share.others[0]?.error !== null, "reason");
      assert.match(a.share.others[0].error!, /none of its 3 vectors is for a text the vault has now/);
      assert.deepEqual([a.share.taken, a.share.embedded], [0, 3]);
    });
  });

  test("another build behind the same model name is found out before a vector of it is taken", async () => {
    await withShare(60, async (f) => {
      const a = await f.machine("a").start();
      await waitFor(async () => (await f.lines()) === 60, "journal of a");
      const b = await f.machine("b", "mock-a", "other build").start();
      assert.equal(b.provider.texts.length, 61);
      for (let n = 0; n < 60; n++) assert.ok(cosine(b.vector(`m${n}`)!, a.vector(`m${n}`)!) < 0.99);
      assert.match(b.share.others[0].error!, /another build of mock-a\/4/);
      assert.deepEqual([b.share.taken, b.share.embedded], [0, 60]);
      // What a refused machine has written is missing for the ones like b.
      await waitFor(async () => (await f.lines()) === 120, "journal of b");
      for (const [name, build, like] of [
        ["c", "", a],
        ["d", "other build", b],
      ] as const) {
        const m = await f.machine(name, "mock-a", build).start();
        assert.deepEqual([m.share.taken, m.share.embedded], [60, 0], `${name} takes from the machine like itself`);
        for (let n = 0; n < 60; n++) assert.deepEqual(m.vector(`m${n}`), like.vector(`m${n}`));
        assert.ok(m.provider.texts.length <= 2, "one text for each journal");
      }
    });
  });

  test("while the model does not answer nothing is taken unchecked, afterwards it is", async () => {
    await withShare(3, async (f) => {
      await f.machine("a").start();
      await waitFor(async () => (await f.lines()) === 3, "journal of a");
      const b = f.machine("b");
      b.provider.down = true;
      const quiet = b.quiet.bind(b);
      b.quiet = async () => undefined;
      await b.start();
      await waitFor(() => b.index.runtimeHealth().errorCount >= 2, "failed calls");
      assert.deepEqual([b.index.size(), b.share.others[0].agreement], [0, null]);
      b.provider.down = false;
      await b.see("m0");
      await quiet();
      assert.deepEqual([b.share.taken, b.share.embedded], [3, 0]);
    });
  });

  test("a line on its way waits, a damaged one is skipped, the rest is read", async () => {
    await withShare(0, async (f) => {
      const writer = journalOf(f, "a");
      await writeFile(path.join(f.root, "note.md"), memoryMd("note"));
      assert.equal(await writer.publish(vectorsOf(0, 3), false), true);
      const file = path.join(f.dir, (await f.journals())[0]);
      const whole = await readFile(file);
      const [first, second, third] = whole.toString().split("\n");

      const damaged = second.slice(0, -3) + (second.at(-3) === "A" ? "B" : "A") + second.slice(-2);
      await writeFile(file, [first, damaged, third.slice(0, 90)].join("\n"));
      const reader = journalOf(f, "b");
      const wanted = new Set(HASHES.slice(0, 3));
      assert.deepEqual([...(await take(reader, wanted)).keys()], [HASHES[0]]);
      await appendFile(file, third.slice(90));
      assert.deepEqual([...(await take(reader, wanted)).keys()], [HASHES[0]], "complete only with its line break");
      await appendFile(file, "\n");
      const found = await take(reader, wanted);
      assert.deepEqual([...found.keys()].sort(), [HASHES[0], HASHES[2]]);
      assert.deepEqual(found.get(HASHES[2]), vectorsOf(0, 3).get(HASHES[2]));
      assert.equal(reader.health().last_error, null);
    });
  });

  test("a whole line with a vector of another length or without numbers is not used and not written", async () => {
    await withShare(1, async (f) => {
      const a = journalOf(f, "a");
      const bad = [new Float32Array(3), new Float32Array(5), new Float32Array([1, NaN, 1, 1])];
      await a.publish(new Map(bad.map((vector, n) => [HASHES[n], vector])), false);
      assert.deepEqual(await f.journals(), []);
      const lineOf = (hash: string, vector: Float32Array) => {
        const body = `${hash} mock-a/4 ${Buffer.from(vector.buffer).toString("base64")}`;
        return `${crc32(body).toString(16).padStart(8, "0")} ${body}\n`;
      };
      const lines = [...bad, new Float32Array([1, 2, 3, 4])].map((vector, n) => lineOf(HASHES[n], vector));
      await mkdir(f.dir, { recursive: true });
      await writeFile(path.join(f.dir, "0000000000000000.1.log"), lines.join(""));
      const wanted = new Set(HASHES.slice(0, 4));
      assert.deepEqual([...(await take(a, wanted)).keys()], [HASHES[3]]);
      assert.deepEqual([...(await take(a, wanted)).keys()], [HASHES[3]], "also by its place in the file");
      assert.equal((await journalOf(f, "b").take(wanted, async () => NaN)).size, 0, "nor without a comparison");
      await a.publish(vectorsOf(0, 1), false);
      assert.equal((await f.journals()).length, 2, "and does not keep the good one of the same text out");
    });
  });

  test("an append cut anywhere loses no whole line and does not spoil the next one", async () => {
    await withShare(1, async (f) => {
      await journalOf(f, "a").publish(vectorsOf(0, 4), false);
      const file = path.join(f.dir, (await f.journals())[0]);
      const whole = await readFile(file);
      const starts = [0, 1, 2, 3].map((n) => (n * whole.length) / 4);
      for (let cut = starts[1] + 1; cut < whole.length; cut += 13) {
        await writeFile(file, whole.subarray(0, cut));
        // A new process of the same machine goes on in the same file.
        assert.equal(await journalOf(f, "a").publish(vectorsOf(0, 6), false), true);
        assert.equal((await f.journals()).length, 1);
        assert.deepEqual(await take(journalOf(f, "b"), new Set(HASHES.slice(0, 6))), vectorsOf(0, 6), `cut at ${cut}`);
      }
    });
  });

  test("the writer shortens its own journal only, and readers keep every vector in use", async () => {
    await withShare(1, async (f) => {
      const [a, b] = [journalOf(f, "a"), journalOf(f, "b")];
      await b.publish(vectorsOf(0, 1), false);
      await a.publish(vectorsOf(0, 400), false);
      const before = await f.journals();
      await take(b, new Set(HASHES)); // knows the places in the old file
      const live = vectorsOf(0, 120);
      await a.publish(live, false);
      assert.deepEqual(await f.journals(), before, "not while the vectors in memory are incomplete");
      await a.publish(new Map(), true);
      assert.deepEqual(await f.journals(), before, "and not for an empty vault");
      await a.publish(live, true);
      const after = await f.journals();
      assert.equal(after.length, 2);
      assert.equal(after.filter((name) => before.includes(name)).length, 1, "the other machine's file stays");
      assert.equal(await f.lines(), 120);
      assert.deepEqual(await take(b, new Set(live.keys())), live);
      await a.publish(live, true);
      assert.deepEqual(await f.journals(), after, "once is enough");
    });
  });

  test("a machine that is behind drops a vector still in use: the one who uses it writes it again", async () => {
    await withShare(1, async (f) => {
      const [a, b] = [journalOf(f, "a"), journalOf(f, "b")];
      await a.publish(vectorsOf(0, 300), true);
      assert.deepEqual(await take(b, new Set(HASHES.slice(0, 1))), vectorsOf(0, 1));
      await b.publish(vectorsOf(0, 1), true);
      assert.equal((await f.journals()).length, 1, "not twice while a has it");
      // Back to an old text on b, which a has not seen yet.
      await a.publish(vectorsOf(1, 10), true);
      assert.equal(await f.lines(), 9);
      await b.publish(vectorsOf(0, 1), true);
      assert.deepEqual(await take(journalOf(f, "c"), new Set(HASHES.slice(0, 10))), vectorsOf(0, 10));
    });
  });

  test("a file replaced between the listing and the reading is not an error", async () => {
    await withShare(1, async (f) => {
      const [a, b] = [journalOf(f, "a"), journalOf(f, "b")];
      await a.publish(vectorsOf(0, 300), true);
      await take(b, new Set());
      const refresh = Reflect.get(b, "refresh").bind(b) as () => Promise<unknown>;
      Reflect.set(b, "refresh", async () => {
        const failed = await refresh();
        await a.publish(vectorsOf(0, 10), true);
        return failed;
      });
      assert.equal((await take(b, new Set(HASHES.slice(0, 10)))).size, 0);
      assert.equal(b.health().last_error, null);
      assert.deepEqual(await take(b, new Set(HASHES.slice(0, 10))), vectorsOf(0, 10));
    });
  });

  test("a shortening that stopped halfway is finished by the next run", async () => {
    await withShare(1, async (f) => {
      await journalOf(f, "a").publish(vectorsOf(0, 5), false);
      const [old] = await f.journals();
      const [writer, number] = old.split(".");
      const whole = await readFile(path.join(f.dir, old));
      await writeFile(path.join(f.dir, `${writer}.${Number(number) + 1}.log`), whole.subarray(0, whole.length / 2));
      assert.deepEqual(await take(journalOf(f, "b"), new Set(HASHES.slice(0, 5))), vectorsOf(0, 5));
      await journalOf(f, "a").publish(vectorsOf(0, 5), false);
      assert.deepEqual(await f.journals(), [`${writer}.${Number(number) + 1}.log`]);
      assert.deepEqual(await take(journalOf(f, "b"), new Set(HASHES.slice(0, 5))), vectorsOf(0, 5));
    });
  });

  test("two machines with the same copied name part ways", async () => {
    await withShare(1, async (f) => {
      const a = journalOf(f, "a");
      await a.publish(vectorsOf(0, 2), false);
      await writeFile(path.join(f.base, "clone.writer"), await readFile(path.join(f.base, "a.writer")));
      const clone = journalOf(f, "clone");
      await clone.publish(vectorsOf(0, 3), false);
      await a.publish(vectorsOf(0, 4), false);
      await clone.publish(vectorsOf(0, 5), false);
      await a.publish(vectorsOf(0, 6), false);
      assert.equal((await f.journals()).length, 2);
      assert.notEqual(
        await readFile(path.join(f.base, "a.writer"), "utf8"),
        await readFile(path.join(f.base, "clone.writer"), "utf8")
      );
      assert.deepEqual(await take(journalOf(f, "b"), new Set(HASHES.slice(0, 6))), vectorsOf(0, 6));
    });
  });

  test("a journal that cannot be read is named in health and does not keep the others from it", async () => {
    await withShare(1, async (f) => {
      await journalOf(f, "a").publish(vectorsOf(0, 2), false);
      // A folder in the place of a file: before and after the readable one.
      for (const other of ["0000000000000000.1.log", "ffffffffffffffff.1.log"]) await mkdir(path.join(f.dir, other));
      const b = journalOf(f, "b");
      assert.deepEqual(await take(b, new Set(HASHES.slice(0, 2))), vectorsOf(0, 2));
      assert.ok(b.health().last_error);
      await b.publish(vectorsOf(0, 3), false);
      assert.equal(await f.journals().then((names) => names.length), 4, "and its own is written");
      for (const other of ["0000000000000000.1.log", "ffffffffffffffff.1.log"]) {
        await rm(path.join(f.dir, other), { recursive: true });
      }
      assert.deepEqual(await take(b, new Set(HASHES.slice(0, 3))), vectorsOf(0, 3));
      assert.equal(b.health().last_error, null);
    });
  });

  test("names and lines in the folder say nothing about the machine", async () => {
    await withShare(1, async (f) => {
      await journalOf(f, "a").publish(vectorsOf(0, 1), false);
      const [name] = await f.journals();
      assert.match(name, /^[0-9a-f]{16}\.\d+\.log$/);
      const line = await readFile(path.join(f.dir, name), "utf8");
      assert.match(line, /^[0-9a-f]{8} [0-9a-f]{64} mock-a\/4 [A-Za-z0-9+/]+=*\n$/);
    });
  });

  test("a vault folder that is gone keeps the index, is shown in health, and gets what is missing later", async () => {
    await withShare(3, async (f) => {
      const a = await f.machine("a").start();
      await waitFor(async () => (await f.lines()) === 3, "first lines");
      // Embedded, but the folder goes before the vector is written.
      await writeFile(path.join(f.root, "m1.md"), memoryMd("m1", "late"));
      await a.vault.reindexFile(path.join(f.root, "m1.md"));
      await rename(f.root, `${f.root}.away`);
      const error = () => a.index.runtimeHealth().store?.share?.last_error ?? null;
      for (const place of ["missing", "empty"]) {
        if (place === "empty") await mkdir(f.root);
        const since = new Date().toISOString();
        const health = () => a.index.runtimeHealth().store?.share;
        await waitFor(() => (health()?.last_error_at ?? "") > since, `error for a ${place} folder`);
        assert.match(error() ?? "", /missing or empty/);
        await a.vault.reconcile();
        assert.equal(a.vault.list().length, 3, `memories with a ${place} folder`);
        assert.equal((await a.index.search("anything")).length, 3);
      }
      assert.deepEqual(await readdir(f.root), [], "nothing is written into the empty place");
      assert.equal(a.index.runtimeHealth().store?.last_error, null, "the local database is not concerned");
      await rm(f.root, { recursive: true });
      await rename(`${f.root}.away`, f.root);
      await waitFor(() => error() === null, "the error goes");
      assert.equal(await f.lines(), 4);
      const b = await f.machine("b").start();
      assert.equal(b.provider.texts.length, 1);
      assert.deepEqual(b.vector("m1"), a.vector("m1"));
    });
  });

  test("a start before the folder is there keeps the local rows", async () => {
    await withShare(3, async (f) => {
      await (await f.machine("a").start()).index.stop();
      await rename(f.root, `${f.root}.away`);
      await mkdir(f.root);
      const a = await f.machine("a").start();
      await a.index.stop();
      await rm(f.root, { recursive: true });
      await rename(`${f.root}.away`, f.root);
      await rm(f.dir, { recursive: true });
      const next = await f.machine("a").start();
      assert.equal(next.provider.texts.length, 0);
      await waitFor(async () => (await f.lines()) === 3, "a removed journal is written anew");
    });
  });

  test("a deleted memory goes while the folder is there", async () => {
    await withShare(3, async (f) => {
      const a = await f.machine("a").start();
      await rm(path.join(f.root, "m1.md"));
      await a.vault.reconcile();
      assert.deepEqual([...a.index.snapshot().keys()].sort(), ["m0", "m2"]);
    });
  });

  test("machines started together share the work", async () => {
    await withShare(1500, async (f) => {
      const [a, b] = [f.machine("a"), f.machine("b")];
      for (const m of [a, b]) {
        const embed = m.provider.embed.bind(m.provider);
        m.provider.embed = async (texts) => {
          await new Promise((r) => setTimeout(r, 250));
          return embed(texts);
        };
      }
      const first = a.start();
      await new Promise((r) => setTimeout(r, 50));
      await Promise.all([first, b.start()]);
      const made = a.provider.texts.length + b.provider.texts.length;
      assert.ok(made < 2600, `${made} embedded for 1500 memories`);
      assert.deepEqual([a.index.size(), b.index.size()], [1500, 1500]);
    });
  });
});

describe("vector database on the local disk", { concurrency: false }, () => {
  const rowsOf = (file: string) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare("SELECT id, hash, embedded_at, hex(vector) AS vector FROM vectors ORDER BY id").all();
    } finally {
      db.close();
    }
  };
  /** Runs `work` with other values of the two variables. */
  const withEnv = async (db: string | undefined, share: string | undefined, work: () => Promise<void>) => {
    const old = [process.env.BASTRA_VECTOR_DB, process.env.BASTRA_VECTOR_SHARE];
    const set = (value: string | undefined, name: "BASTRA_VECTOR_DB" | "BASTRA_VECTOR_SHARE") => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    set(db, "BASTRA_VECTOR_DB");
    set(share, "BASTRA_VECTOR_SHARE");
    try {
      await work();
    } finally {
      set(old[0], "BASTRA_VECTOR_DB");
      set(old[1], "BASTRA_VECTOR_SHARE");
    }
  };
  const stopped = async (m: Machine) => {
    await m.start();
    await m.index.stop();
    return m;
  };

  test("no database file in the vault; without the share variable no journal either", async () => {
    await withShare(3, async (f) => {
      await withEnv("local", undefined, async () => {
        const a = await stopped(f.machine("a"));
        assert.equal(rowsOf(a.db).length, 3);
        assert.deepEqual(await readdir(path.join(f.root, ".bastra")).catch(() => []), []);
        assert.equal(a.index.runtimeHealth().store?.share, undefined);
        const copy = path.join(f.base, "copy.json");
        assert.equal(await copyVectors(f.root, copy), true);
        assert.equal(Object.keys(JSON.parse(await readFile(copy, "utf8")).vectors).length, 3);
      });
    });
  });

  for (const from of ["embeddings.json", "vectors.db"]) {
    test(`takes ${from} over byte for byte and leaves the vault as it was`, async () => {
      await withShare(3, async (f) => {
        const old = f.machine("old");
        await withEnv(from === "vectors.db" ? "1" : undefined, undefined, async () => {
          await stopped(old);
          await waitFor(() => existsSync(path.join(f.root, ".bastra", from)), "old file");
          if (from === "embeddings.json") {
            await waitFor(() => existsSync(path.join(f.root, ".bastra", "embed-cache.json")), "old cache");
          }
        });
        const state = async () => {
          const names = (await readdir(path.join(f.root, ".bastra"))).sort();
          return Promise.all(
            names.map(async (n) => [n, (await readFile(path.join(f.root, ".bastra", n))).toString("hex")])
          );
        };
        const before = await state();
        await withEnv("local", undefined, async () => {
          const a = await stopped(f.machine("a"));
          assert.equal(a.provider.texts.length, 0);
          for (const id of ["m0", "m1", "m2"]) assert.deepEqual(a.vector(id), old.vector(id));
        });
        assert.deepEqual(await state(), before);
      });
    });
  }

  test("a script with a file of its own never opens the database in use", async () => {
    await withShare(3, async (f) => {
      const a = await stopped(f.machine("a"));
      const before = rowsOf(a.db);
      const small = path.join(f.base, "small");
      await mkdir(small);
      await writeFile(path.join(small, "m0.md"), memoryMd("m0"));
      for (const [root, file] of [
        [small, path.join(f.root, ".bastra", "embeddings.json")],
        [f.root, path.join(f.base, "tmp", "embeddings.json")],
      ]) {
        const vault = new Vault(root);
        await vault.init();
        const index = new EmbeddingIndex(vault, new CountingProvider(), file);
        assert.equal(index.runtimeHealth().store?.kind, "json");
        assert.equal(index.runtimeHealth().store?.share, undefined);
        assert.equal(localVectorDb(root, file), null);
      }
      assert.deepEqual(rowsOf(a.db), before);
    });
  });

  test("a data directory in a sync folder is refused, and recall goes on in memory", async () => {
    await withShare(3, async (f) => {
      await mkdir(path.join(f.base, "OneDrive"));
      await symlink(path.join(f.base, "OneDrive"), path.join(f.base, "alias"), "junction");
      for (const place of ["OneDrive", "alias"]) {
        const a = await f.machine(path.join(place, "data")).start();
        await waitFor(() => /sync folders/.test(a.index.runtimeHealth().store?.last_error ?? ""), "error in health");
        assert.equal((await a.index.search("anything")).length, 3);
        await a.index.stop();
      }
      assert.deepEqual(await readdir(path.join(f.base, "OneDrive")), []);
    });
  });
});
