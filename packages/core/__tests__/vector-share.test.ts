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
  /** Work on the index before it starts. */
  prepare: () => void = () => undefined;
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
    this.prepare();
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
      assert.equal(b.provider.texts.length, 2, "two texts, to check the journal of the first");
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
        /for mock-a\/4, this machine needs mock-a%3Alatest\/4: 0 of its 131 vectors/
      );
      assert.equal(c.share.last_error, null, "the exchange itself works");
    });
  });

  test("a journal with the hashes of another version is named in health, a few old lines are not", async () => {
    await withShare(3, async (f) => {
      await journalOf(f, "few").publish(vectorsOf(0, 100), false);
      await journalOf(f, "many").publish(vectorsOf(100, 201), false);
      const a = await f.machine("a").start();
      await waitFor(() => a.share.others.every(({ fits }) => fits === 0), "count");
      const said = new Map(a.share.others.map(({ records, error }) => [records, error]));
      assert.equal(said.get(100), null);
      assert.match(said.get(101)!, /none of its 101 vectors is for a text the vault has now/);
      assert.deepEqual([a.share.taken, a.share.embedded], [0, 3]);
    });
  });

  test("a machine that goes over to another model is named, also while its old vectors still fit", async () => {
    await withShare(3, async (f) => {
      await f.machine("a").start();
      await waitFor(async () => (await f.lines()) === 3, "journal of a");
      const b = await f.machine("b").start();
      assert.equal(b.share.others[0].error, null);
      const [file] = await f.journals();
      await writeFile(path.join(f.base, "a.writer"), file.slice(0, 16));
      await journalOf(f, "a", { id: "mock-b", dim: 4 }).publish(vectorsOf(0, 1), false);
      await b.edit("m1", "looks again");
      await waitFor(() => b.share.others[0].error !== null, "reason");
      assert.match(b.share.others[0].error!, /its last vector is for mock-b\/4, .* mock-a\/4: 3 of its 4 vectors/);
      await journalOf(f, "a").publish(vectorsOf(1, 2), false);
      await b.edit("m1", "and once more");
      await waitFor(() => b.share.others[0].error === null, "back to the model of b");
    });
  });

  for (const [mine, title] of [
    ["", "the old"],
    ["new build", "the new"],
  ]) {
    test(`a model changed under the same name shows on a machine with ${title} one`, async () => {
      // One batch, so in the order of the names: m0 is the first, m9 the last, and both stay as they are.
      await withShare(40, async (f) => {
        const a = await f.machine("a").start();
        await waitFor(async () => (await f.lines()) === 40, "journal of a");
        a.provider.build = "new build";
        for (let n = 10; n < 20; n++) await a.edit(`m${n}`, `later ${n}`);
        await waitFor(async () => (await f.lines()) === 50, "lines of the edits");
        const b = await f.machine("b", "mock-a", mine).start();
        assert.deepEqual([b.share.taken, b.share.embedded], [0, 40]);
        assert.match(b.share.others[0].error!, /another build/);
      });
    });
  }

  test("a shortened journal keeps the order in which the vectors were made", async () => {
    await withShare(1, async (f) => {
      const a = journalOf(f, "a");
      await a.publish(vectorsOf(0, 10), false);
      await a.publish(vectorsOf(100, 300), false);
      await a.publish(vectorsOf(10, 12), false);
      const live = new Map([...vectorsOf(5, 12), ...vectorsOf(0, 5)]);
      const [before] = await f.journals();
      await a.publish(live, true);
      assert.notEqual((await f.journals())[0], before);
      let ends: string[] = [];
      await journalOf(f, "b").take(new Set(live.keys()), async (theirs) => ((ends = [...theirs.keys()]), 1));
      assert.deepEqual(ends, [HASHES[0], HASHES[11]]);
    });
  });

  test("a machine is left out below the limit and taken above it, by what was measured and not by a rounded value", async () => {
    await withShare(1, async (f) => {
      await journalOf(f, "a").publish(vectorsOf(0, 3), false);
      for (const [agreement, size] of [
        [0.9826, 0],
        [0.98996, 0],
        [0.9988, 3],
      ]) {
        const reader = journalOf(f, "b");
        let asked = 0;
        const got = await reader.take(new Set(HASHES.slice(0, 3)), async (theirs) => {
          asked += theirs.size;
          return agreement;
        });
        assert.deepEqual([got.size, asked], [size, 2], `${agreement}`);
      }
    });
  });

  test("a model that fails or gives no numbers here condemns no journal and is asked once", async () => {
    await withShare(3, async (f) => {
      for (let n = 0; n < 5; n++) await journalOf(f, `w${n}`).publish(vectorsOf(n, n + 1), false);
      const b = journalOf(f, "b");
      let asked = 0;
      const none = async () => (asked++, null);
      assert.equal((await b.take(new Set(HASHES.slice(0, 5)), none)).size, 0);
      assert.equal(asked, 1);
      assert.equal((await take(b, new Set(HASHES.slice(0, 5)))).size, 5);
    });
    await withShare(3, async (f) => {
      await f.machine("a").start();
      await waitFor(async () => (await f.lines()) === 3, "journal of a");
      const b = f.machine("b");
      const embed = b.provider.embed.bind(b.provider);
      let calls = 0;
      b.provider.embed = async (texts) =>
        calls++ === 0 ? texts.map(() => new Float32Array(4).fill(NaN)) : embed(texts);
      await b.start();
      assert.deepEqual([b.share.others[0].agreement, b.share.others[0].error], [null, null]);
    });
  });

  test("a text changed on the way is not compared with the vector of the old one, taken vectors are announced", async () => {
    await withShare(3, async (f) => {
      await f.machine("a").start();
      await waitFor(async () => (await f.lines()) === 3, "journal of a");
      const b = f.machine("b");
      b.quiet = async () => undefined;
      const file = path.join(f.root, "m0.md");
      const announced: string[] = [];
      b.prepare = () => {
        b.index.onEmbed((id) => announced.push(id));
        const journal = inside<VectorJournal>(b.index, "journal");
        const take = journal.take.bind(journal);
        journal.take = async (...args) => {
          journal.take = take;
          await writeFile(file, memoryMd("m0", "changed on the way"));
          await b.vault.reindexFile(file);
          return take(...args);
        };
      };
      await b.start();
      await waitFor(() => b.index.size() === 3 && b.index.pendingSize() === 0, "all three");
      await waitFor(() => b.share.embedded === 1, "the changed one");
      assert.deepEqual([b.share.others[0].error, b.share.taken >= 2], [null, true]);
      assert.deepEqual([...new Set(announced)].sort(), ["m0", "m1", "m2"]);
    });
  });

  test("another build behind the same model name is found out before a vector of it is taken", async () => {
    // No more than one batch, so that nothing asks the journals a second time.
    await withShare(40, async (f) => {
      const a = await f.machine("a").start();
      await waitFor(async () => (await f.lines()) === 40, "journal of a");
      const b = await f.machine("b", "mock-a", "other build").start();
      assert.equal(b.provider.texts.length, 42);
      for (let n = 0; n < 40; n++) assert.ok(cosine(b.vector(`m${n}`)!, a.vector(`m${n}`)!) < 0.99);
      assert.match(b.share.others[0].error!, /another build of mock-a\/4/);
      assert.deepEqual([b.share.taken, b.share.embedded], [0, 40]);
      // What a refused machine has written is missing for the ones like b.
      await waitFor(async () => (await f.lines()) === 80, "journal of b");
      for (const [name, build, like] of [
        ["c", "", a],
        ["d", "other build", b],
      ] as const) {
        const m = await f.machine(name, "mock-a", build).start();
        assert.deepEqual([m.share.taken, m.share.embedded], [40, 0], `${name} takes from the machine like itself`);
        for (let n = 0; n < 40; n++) assert.deepEqual(m.vector(`m${n}`), like.vector(`m${n}`));
        assert.ok(m.provider.texts.length <= 4, "two texts for each journal");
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
      const bad = [new Float32Array(3).fill(1), new Float32Array(5).fill(1), new Float32Array([1, NaN, 1, 1])];
      bad.push(new Float32Array(4));
      await a.publish(new Map(bad.map((vector, n) => [HASHES[n], vector])), false);
      assert.deepEqual(await f.journals(), []);
      const lineOf = (hash: string, vector: Float32Array) => {
        const body = `${hash} mock-a/4 ${Buffer.from(vector.buffer).toString("base64")}`;
        return `${crc32(body).toString(16).padStart(8, "0")} ${body}\n`;
      };
      const lines = [...bad, new Float32Array([1, 2, 3, 4])].map((vector, n) => lineOf(HASHES[n], vector));
      await mkdir(f.dir, { recursive: true });
      // A right checksum over something that is no base64 at all.
      const body = `${HASHES[5]} mock-a/4 ${"!".repeat(22)}==`;
      lines.unshift(`${crc32(body).toString(16).padStart(8, "0")} ${body}\n`);
      await writeFile(path.join(f.dir, "0000000000000000.1.log"), lines.join(""));
      const wanted = new Set(HASHES.slice(0, 6));
      assert.deepEqual([...(await take(a, wanted)).keys()], [HASHES[4]]);
      assert.deepEqual([...(await take(a, wanted)).keys()], [HASHES[4]], "also by its place in the file");
      await a.publish(vectorsOf(2, 3), false);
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

  test("a journal that cannot be read is named in health, keeps no other from it, and nothing is written again for it", async () => {
    await withShare(1, async (f) => {
      await journalOf(f, "a").publish(vectorsOf(0, 2), false);
      const b = journalOf(f, "b");
      const readNew = Reflect.get(b, "readNew").bind(b) as (...args: unknown[]) => Promise<void>;
      let broken = true;
      Reflect.set(b, "readNew", async (name: string, ...rest: unknown[]) => {
        if (broken && /^(0{16}|f{16})/.test(name)) throw new Error("EACCES: permission denied");
        return readNew(name, ...rest);
      });
      for (const other of ["0000000000000000.1.log", "ffffffffffffffff.1.log"]) {
        await writeFile(path.join(f.dir, other), "x\n");
      }
      assert.deepEqual(await take(b, new Set(HASHES.slice(0, 2))), vectorsOf(0, 2));
      assert.match(b.health().last_error ?? "", /EACCES/);
      assert.equal(await b.publish(vectorsOf(0, 3), false), true, "written, so no other try");
      assert.match(b.health().last_error ?? "", /EACCES/);
      assert.equal((await f.journals()).length, 4, "and its own is there");
      broken = false;
      assert.deepEqual(await take(b, new Set(HASHES.slice(0, 3))), vectorsOf(0, 3));
      assert.equal(b.health().last_error, null);
    });
  });

  test("a failed write stays in health while the folder can still be read, and goes on in the same file", async () => {
    await withShare(1, async (f) => {
      const a = journalOf(f, "a");
      await a.publish(vectorsOf(0, 1), false);
      const readNew = Reflect.get(a, "readNew").bind(a) as (...args: unknown[]) => Promise<void>;
      let calls = 0;
      // The second one is after the append: the lines are written, and the server is gone before it is known.
      Reflect.set(a, "readNew", async (...args: unknown[]) => {
        if (++calls === 2) throw new Error("EHOSTDOWN: host is down");
        return readNew(...args);
      });
      assert.equal(await a.publish(vectorsOf(0, 2), false), false);
      await take(a, new Set(HASHES.slice(0, 1)));
      assert.match(a.health().last_error ?? "", /EHOSTDOWN/);
      assert.equal(await a.publish(vectorsOf(0, 3), false), true);
      assert.equal(a.health().last_error, null);
      assert.deepEqual([(await f.journals()).length, await f.lines()], [1, 3]);
    });
  });

  test("a link or a folder with the name of a journal is left alone, and a journal that became shorter is read anew", async () => {
    await withShare(1, async (f) => {
      await journalOf(f, "a").publish(vectorsOf(0, 6), false);
      const [name] = await f.journals();
      await mkdir(path.join(f.dir, "0000000000000000.1.log"));
      await symlink("/dev/zero", path.join(f.dir, "1111111111111111.1.log"));
      const b = journalOf(f, "b");
      assert.deepEqual(await take(b, new Set(HASHES.slice(0, 6))), vectorsOf(0, 6));
      assert.equal(b.health().last_error, null);
      const lines = (await readFile(path.join(f.dir, name), "utf8")).split("\n");
      await writeFile(path.join(f.dir, name), [lines[4], lines[5], ""].join("\n"));
      assert.deepEqual([...(await take(b, new Set(HASHES.slice(0, 6)))).keys()], [HASHES[4], HASHES[5]]);
      assert.equal(b.health().others[0].records, 2);
      // Damage without a line break is passed once.
      await appendFile(path.join(f.dir, name), "x".repeat(3 << 20));
      await take(b, new Set());
      const { end } = (Reflect.get(b, "files") as Map<string, { end: number }>).get(name)!;
      assert.ok(end > 2 << 20, `read up to ${end}`);
    });
  });

  test("stop() does not wait for a folder that does not answer", { timeout: 40_000 }, async () => {
    await withShare(3, async (f) => {
      const a = await f.machine("a").start();
      await waitFor(async () => (await f.lines()) === 3, "first lines");
      const journal = inside<VectorJournal>(a.index, "journal");
      let asked = 0;
      journal.publish = () => (asked++, new Promise(() => undefined));
      await a.edit("m1", "never written");
      await waitFor(() => asked > 0, "write under way");
      const began = Date.now();
      await a.index.stop();
      assert.ok(Date.now() - began < 20_000);
      assert.equal(a.index.runtimeHealth().store?.rows, 3);
    });
  });

  test("a note reported gone that is back by then stays", async () => {
    await withShare(2, async (f) => {
      const a = await f.machine("a").start();
      a.vault.startWatching();
      const watcher = Reflect.get(a.vault, "watcher") as { emit(event: string, file: string): boolean };
      const removed: string[] = [];
      a.vault.on((e) => e.kind === "remove" && removed.push(e.id));
      await rm(path.join(f.root, "m1.md"));
      for (const id of ["m0", "m1"]) watcher.emit("unlink", path.join(f.root, `${id}.md`));
      await waitFor(() => removed.length > 0, "removal");
      await new Promise((r) => setTimeout(r, 100));
      await a.vault.stop();
      assert.deepEqual(removed, ["m1"]);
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
      assert.equal(b.provider.texts.length, 2);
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
