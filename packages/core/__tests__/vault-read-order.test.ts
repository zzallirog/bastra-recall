import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";

const note = (title: string) =>
  `---\nid: m0\ntitle: ${title}\ntype: lesson\nsummary: s\ntopic_path: [t]\ntags: [t]\nscope: t\nrecall_when: ["w"]\ncreated: 2026-05-01\nupdated: 2026-05-01\n---\n\nbody\n`;

test("an edit that lands while the file is being read is found by the next reconcile", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bastra-vault-read-order-"));
  const file = path.join(dir, "m0.md");
  const readFile = fs.readFile;
  const stat = fs.stat;
  // The worst timing: the text is read, the edit lands, and a stat asked for beside the read answers last.
  let edit: (() => Promise<void>) | null = null;
  let landed: Promise<void> | null = null;
  fs.readFile = (async (...args: Parameters<typeof readFile>) => {
    if (args[0] !== file || !edit) return readFile(...args);
    const run = edit;
    edit = null;
    const text = readFile(...args);
    landed = text.then(run);
    await landed;
    return text;
  }) as typeof readFile;
  fs.stat = (async (...args: Parameters<typeof stat>) => {
    if (args[0] === file) await landed;
    return stat(...args);
  }) as typeof stat;
  syncBuiltinESMExports();
  try {
    const { Vault } = await import("../src/vault.js");
    await writeFile(file, note("one"));
    const vault = new Vault(dir);
    await vault.init();
    await writeFile(file, note("two"));
    await utimes(file, 1_800_000_000, 1_800_000_000);
    edit = async () => {
      await writeFile(file, note("six"));
      await utimes(file, 1_800_000_100, 1_800_000_100);
    };
    await vault.reindexFile(file);
    await vault.reconcile();
    assert.equal(vault.get("m0")?.fm.title, "six");
  } finally {
    fs.readFile = readFile;
    fs.stat = stat;
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});
