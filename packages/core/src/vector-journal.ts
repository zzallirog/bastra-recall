/**
 * Vectors shared by the machines that open one vault in a shared folder
 * (BASTRA_VECTOR_SHARE). SQLite in WAL mode needs all its processes on one
 * computer, so the database stays local and the folder carries journals:
 * `<vault>/.bastra/vector-journal/<writer>.<number>.log`.
 *
 * One file has one writer, and the writer only appends. A line is
 * `<crc32> <content hash> <model>/<dim> <base64 vector>`. A last line without
 * its line break is still on its way and is read again next time; a line whose
 * checksum is wrong is skipped. So nothing here needs a lock or a clock.
 *
 * A vector is found by the hash of the text it was made of. A lost line costs
 * one embedding, never a memory.
 *
 * The model name in a line is a claim: another build of the model can stand
 * behind it. So one vector of each machine is compared with one made here before
 * the others are taken, and a machine whose vector differs is left out.
 *
 * Whoever can read the folder reads all of it. This is not access control.
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { crc32 } from "node:zlib";
import { ensureVaultDir } from "./vault-root-guard.js";

type Vectors = Map<string, Float32Array>;

interface Journal {
  /** Where the last complete line ends. */
  end: number;
  /** All lines, also the ones without use for this index. */
  lines: number;
  records: Map<string, { at: number; length: number }>;
  /** When the file was last written, by the clock of the file server. */
  writtenAt: number;
  /** The model of the last line that is not for ours. */
  otherModel: string | null;
  /** How many records are for a text the vault has now; null = not counted yet. */
  fits: number | null;
}

/** How close vectors of another machine are to those made here, as a cosine; null = cannot be told now. */
export type Compare = (theirs: ReadonlyMap<string, Float32Array>) => Promise<number | null>;

const NAME = /^([0-9a-f]{16})\.(\d+)\.log$/;
const HASH = /^[0-9a-f]{64}$/;
const MODEL = /^[\w.%!~*'()-]{1,200}\/\d+$/;
/** Where the hash and the model begin in a line. */
const HASH_AT = 9;
const MODEL_AT = HASH_AT + 64;
const CHUNK = 1 << 20;
const LINE_MAX = 1 << 20;
/** The writer starts a new file when more than half of the lines, and this many, are out of use. */
const SLACK_LINES = 100;
/** Measured with bge-m3: a processor and a graphics card agree to 0.9998, 8-bit weights to 0.998, 4-bit ones to 0.98 at most. */
const AGREE = 0.99;

function writerOf(name: string): string {
  return name.slice(0, 16);
}

function isWhole(line: Buffer): boolean {
  return parseInt(line.toString("latin1", 0, 8), 16) === crc32(line.subarray(HASH_AT));
}

/** The model a line was written for, as it stands there. */
function modelOf(line: Buffer): string | null {
  const name = line.toString("latin1", MODEL_AT + 1, line.indexOf(" ", MODEL_AT + 1));
  return MODEL.test(name) && isWhole(line) ? name : null;
}

export class VectorJournal {
  private readonly dir: string;
  /** The model as it stands in a line. */
  private readonly label: Buffer;
  private readonly lineLength: number;
  private readonly files = new Map<string, Journal>();
  private writer: string | null = null;
  /** The end of our file after our last append; null when that is not known. */
  private ownEnd: number | null = null;
  private failure: { message: string; at: string } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** What the comparison gave, by writer. */
  private readonly agreement = new Map<string, number>();
  /** Texts the vault had at the last count. */
  private needed = 0;

  constructor(
    private readonly vaultRoot: string,
    /** A local file with the random name of this installation as a writer. */
    private readonly writerFile: string,
    private readonly model: { id: string; dim: number }
  ) {
    this.dir = path.join(vaultRoot, ".bastra", "vector-journal");
    this.label = Buffer.from(` ${encodeURIComponent(model.id)}/${model.dim} `);
    this.lineLength = MODEL_AT + this.label.length + 4 * Math.ceil((4 * model.dim) / 3);
  }

  /** The vectors any machine has written for these content hashes, except machines whose vectors are not like ours. */
  async take(hashes: ReadonlySet<string>, compare: Compare): Promise<Vectors> {
    const good: Vectors = new Map();
    for (;;) {
      const found = await this.look(new Set([...hashes].filter((hash) => !good.has(hash))));
      let refused = false;
      for (const [writer, vectors] of found) {
        if (writer !== this.writer && !this.agreement.has(writer)) {
          const agreement = await compare(vectors);
          if (agreement === null) continue;
          this.agreement.set(writer, Number(agreement.toFixed(4)));
        }
        if (this.isRefused(writer)) refused = true;
        else for (const [hash, vector] of vectors) good.set(hash, vector);
      }
      // What a refused machine had can be in the journal of another one.
      if (!refused) return good;
    }
  }

  /** The vectors for `hashes` by writer, each hash once. */
  private look(hashes: ReadonlySet<string>): Promise<Map<string, Vectors>> {
    return this.inTurn(async () => {
      const found = new Map<string, Vectors>();
      const left = new Set(hashes);
      const accept = (name: string, hash: string, vector: Float32Array) => {
        if (this.isRefused(writerOf(name)) || !this.usable(vector) || !left.delete(hash)) return;
        const vectors = found.get(writerOf(name)) ?? new Map<string, Float32Array>();
        found.set(writerOf(name), vectors.set(hash, vector));
      };
      await this.guarded(async () => {
        let failed = await this.refresh((name, hash, vector) => left.has(hash) && accept(name, hash, vector()));
        for (const [name, journal] of this.files) {
          const here = this.isRefused(writerOf(name)) ? [] : [...left].filter((hash) => journal.records.has(hash));
          if (here.length === 0) continue;
          await this.readRecords(name, journal, here, accept).catch((err: NodeJS.ErrnoException) => {
            if (err.code === "ENOENT") this.files.delete(name);
            else failed = err;
          });
        }
        if (failed) throw failed;
      });
      return found;
    });
  }

  /**
   * Appends the vectors that no journal has. `complete`: `live` is all this vault needs, so what is not in it
   * may go. False = not written, try again.
   */
  publish(live: Vectors, complete: boolean): Promise<boolean> {
    return this.inTurn(() =>
      this.guarded(async () => {
        const failed = await this.refresh();
        const newest = await this.ownNumber();
        const number = complete && this.wasteful(newest, live) ? Math.max(newest + 1, Date.now()) : newest;
        const own = `${this.writer}.${number || Date.now()}.log`;
        const held = this.count(live, own, complete);
        const missing = [...live].filter(([hash, vector]) => !held.has(hash) && this.usable(vector));
        if (missing.length > 0) await this.append(own, missing);
        // Only now: until here a reader finds every record in the old file.
        for (const name of [...this.files.keys()]) {
          if (name === own || writerOf(name) !== this.writer) continue;
          await unlink(path.join(this.dir, name));
          this.files.delete(name);
        }
        if (failed) throw failed;
      })
    );
  }

  health() {
    return {
      journals: this.files.size,
      others: [...this.files].flatMap(([name, journal]) => {
        const writer = writerOf(name);
        if (writer === this.writer) return [];
        return {
          file: name,
          records: journal.records.size,
          fits: journal.fits,
          last_write_at: new Date(journal.writtenAt).toISOString(),
          agreement: this.agreement.get(writer) ?? null,
          error: this.useless(writer, journal),
        };
      }),
      last_error: this.failure?.message ?? null,
      last_error_at: this.failure?.at ?? null,
    };
  }

  /** Why nothing is taken from a journal that is there and can be read. */
  private useless(writer: string, { records, lines, otherModel, fits }: Journal): string | null {
    const ours = this.label.toString("latin1").trim();
    if (this.isRefused(writer)) {
      return `its vectors are not taken: for the same text, its vector and the one made here agree only to ${this.agreement.get(writer)!.toFixed(3)}, so another build of ${ours} made them`;
    }
    if (records.size === 0 && otherModel) {
      return `none of its ${lines} vectors is for ${ours}, the model of this machine; the last one is for ${otherModel}`;
    }
    // A working machine drops what it no longer uses, so it does not keep this many old ones.
    if (fits === 0 && records.size >= Math.min(SLACK_LINES, this.needed)) {
      return `none of its ${records.size} vectors is for a text the vault has now: its machine has another version of Bastra, or is no longer in use`;
    }
    return null;
  }

  private isRefused(writer: string): boolean {
    // Not `<`: NaN, from a model that gives no numbers here, is no agreement either.
    return !((this.agreement.get(writer) ?? 1) >= AGREE);
  }

  /** The hashes in `live` that need no line in `own`. On the way, how much of each journal is of use. */
  private count(live: Vectors, own: string, complete: boolean): Set<string> {
    const held = new Set<string>();
    if (complete) this.needed = live.size;
    for (const [name, journal] of this.files) {
      const here = [...live.keys()].filter((hash) => journal.records.has(hash));
      if (complete) journal.fits = here.length;
      const writer = writerOf(name);
      if (name !== own && (writer === this.writer || this.isRefused(writer))) continue;
      for (const hash of here) held.add(hash);
    }
    return held;
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Runs `work`; a failure is kept for /health and logged once, not on every try. */
  private async guarded(work: () => Promise<void>): Promise<boolean> {
    try {
      await work();
      this.failure = null;
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== this.failure?.message) console.error("[bastra.embeddings] vector journal:", message);
      this.failure = { message, at: new Date().toISOString() };
      return false;
    }
  }

  /**
   * Reads what was added to the folder. One file that cannot be read does not keep the others from it: its error
   * is returned.
   */
  private async refresh(
    onRecord?: (name: string, hash: string, vector: () => Float32Array) => void
  ): Promise<Error | null> {
    this.writer ??= await readFile(this.writerFile, "utf8").then(
      (text) => (/^[0-9a-f]{16}$/.test(text) ? text : null),
      () => null
    );
    const listed = await readdir(this.dir).catch(async (err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      // The place of a share that is not mounted can be an empty folder. Nothing is to be written there.
      const around = await readdir(this.vaultRoot).catch(() => []);
      if (around.length === 0) throw new Error(`the vault folder ${this.vaultRoot} is missing or empty`);
      return [];
    });
    let failed: Error | null = null;
    const names = listed.filter((name) => NAME.test(name));
    for (const name of [...this.files.keys()]) if (!names.includes(name)) this.files.delete(name);
    for (const name of names) {
      await this.readNew(name, (hash, vector) => onRecord?.(name, hash, vector)).catch((err: NodeJS.ErrnoException) => {
        // ENOENT: its writer has just replaced it.
        if (err.code === "ENOENT") this.files.delete(name);
        else failed = err;
      });
    }
    return failed;
  }

  private async readNew(name: string, onRecord?: (hash: string, vector: () => Float32Array) => void): Promise<void> {
    const handle = await open(path.join(this.dir, name), "r");
    try {
      let journal = this.files.get(name);
      const { size, mtimeMs } = await handle.stat();
      if (!journal || size < journal.end) {
        journal = { end: 0, lines: 0, records: new Map(), writtenAt: 0, otherModel: null, fits: null };
        this.files.set(name, journal);
      }
      journal.writtenAt = mtimeMs;
      let rest = Buffer.alloc(0);
      for (;;) {
        const chunk = Buffer.allocUnsafe(CHUNK);
        const { bytesRead } = await handle.read(chunk, 0, CHUNK, journal.end + rest.length);
        if (bytesRead === 0) return;
        const data = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
        let from = 0;
        for (let to = data.indexOf(10); to !== -1; to = data.indexOf(10, from)) {
          const line = data.subarray(from, to);
          const hash = this.hashOf(line);
          journal.lines++;
          if (hash) {
            journal.records.set(hash, { at: journal.end + from, length: line.length });
            onRecord?.(hash, () => this.vectorOf(line));
          } else journal.otherModel = modelOf(line) ?? journal.otherModel;
          from = to + 1;
        }
        // No line is this long: damage without a line break, not to be read again and again.
        if (data.length - from > LINE_MAX) from = data.length;
        journal.end += from;
        rest = data.subarray(from);
      }
    } finally {
      await handle.close();
    }
  }

  private async readRecords(
    name: string,
    journal: Journal,
    hashes: string[],
    accept: (name: string, hash: string, vector: Float32Array) => void
  ): Promise<void> {
    const handle = await open(path.join(this.dir, name), "r");
    try {
      for (const hash of hashes) {
        const { at, length } = journal.records.get(hash)!;
        const line = Buffer.alloc(length);
        await handle.read(line, 0, length, at);
        if (this.hashOf(line) === hash) accept(name, hash, this.vectorOf(line));
      }
    } finally {
      await handle.close();
    }
  }

  /** The content hash of an undamaged line of our model. */
  private hashOf(line: Buffer): string | null {
    if (line.length !== this.lineLength) return null;
    if (!isWhole(line)) return null;
    const hash = line.toString("latin1", HASH_AT, MODEL_AT);
    return HASH.test(hash) && line.subarray(MODEL_AT, MODEL_AT + this.label.length).equals(this.label) ? hash : null;
  }

  /** A line can be whole and its vector still of no use: NaN from another machine would spoil the ranking here. */
  private usable(vector: Float32Array): boolean {
    // One NaN or Infinity makes the sum one too; far faster than asking for each number.
    let sum = 0;
    for (const value of vector) sum += value;
    return vector.length === this.model.dim && Number.isFinite(sum);
  }

  private vectorOf(line: Buffer): Float32Array {
    const bytes = Buffer.from(line.toString("latin1", MODEL_AT + this.label.length), "base64");
    return new Float32Array(new Uint8Array(bytes).buffer);
  }

  /** The number of our newest file, 0 without one. */
  private async ownNumber(): Promise<number> {
    const number = this.newestOf(this.writer);
    const journal = this.files.get(`${this.writer}.${number}.log`);
    // Lines in our file that we did not write: a copied disk image has made two machines the same writer.
    const taken = this.ownEnd !== null && journal !== undefined && journal.end !== this.ownEnd;
    if (this.writer && !taken) return number;
    this.writer = randomBytes(8).toString("hex");
    this.ownEnd = null;
    await mkdir(path.dirname(this.writerFile), { recursive: true, mode: 0o700 });
    await writeFile(this.writerFile, this.writer, { mode: 0o600 });
    return 0;
  }

  private newestOf(writer: string | null): number {
    const own = [...this.files.keys()].filter((name) => writerOf(name) === writer);
    return Math.max(0, ...own.map((name) => Number(name.split(".")[1])));
  }

  private wasteful(number: number, live: Vectors): boolean {
    const journal = this.files.get(`${this.writer}.${number}.log`);
    if (!journal || live.size === 0) return false;
    const used = [...journal.records.keys()].filter((hash) => live.has(hash)).length;
    return journal.lines > 2 * used + SLACK_LINES;
  }

  private async append(name: string, entries: [string, Float32Array][]): Promise<void> {
    await ensureVaultDir(this.vaultRoot, this.dir);
    this.ownEnd = null;
    const handle = await open(path.join(this.dir, name), "a");
    try {
      // What a killed append left gets its line break, so that it does not spoil the next line.
      let text = (await handle.stat()).size > (this.files.get(name)?.end ?? 0) ? "\n" : "";
      for (const [hash, vector] of entries) {
        const bytes = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
        const body = `${hash}${this.label.toString("latin1")}${bytes.toString("base64")}`;
        text += `${crc32(body).toString(16).padStart(8, "0")} ${body}\n`;
        if (text.length < CHUNK) continue;
        await handle.appendFile(text);
        text = "";
      }
      await handle.appendFile(text);
      // Also how a full or vanished share reports the failure here instead of at some later write.
      await handle.sync();
    } finally {
      await handle.close();
    }
    await this.readNew(name);
    this.ownEnd = this.files.get(name)!.end;
  }
}
