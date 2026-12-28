/**
 * The exact text the embedding model receives, pinned per input format.
 *
 * Stored vectors carry only the provider id. If the text changes and the id
 * does not, old vectors pass as current and are compared with queries that were
 * embedded differently; nothing reports it. So the text below may change only
 * together with a new format name.
 *
 * Revert-check: change `buildEmbedText` (order, separator, a prefix) or the
 * query path without a new format and the first test fails; let
 * `embedProviderId` ignore the format and the second one does.
 *
 * Run: npx tsx --test packages/core/__tests__/embed-input.test.ts
 */
import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { EmbeddingIndex, OllamaEmbeddingProvider, SearchIndex, Vault } from "../src/index.js";
import { EMBED_INPUT_FORMAT, embedProviderId, isOllamaProviderFor } from "../src/embed-input.js";

/** format → what goes over the wire. Never edit an entry: a different text is a new format with its own entry. */
const SENT: Record<string, { document: string; query: string }> = {
  raw: {
    document:
      "Printer queue stalls\nprinting office\nprinter hangs job stuck\nRestart the spooler first\nThe queue stops after a paper jam.",
    query: "why does the printer hang",
  },
};

const NOTE = `---
id: printer-queue
title: Printer queue stalls
type: lesson
summary: Restart the spooler first
topic_path: [office]
tags: [printing, office]
scope: office
recall_when: ["printer hangs", "job stuck"]
created: 2026-01-01
updated: 2026-01-01
---
The queue stops after a paper jam.
`;

/** One note and one query through the production path; returns every text the Ollama stub was sent. */
async function textsSent(t: TestContext, make: (baseURL: string) => OllamaEmbeddingProvider): Promise<string[]> {
  const sent: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { input } = JSON.parse(body) as { input: string[] };
      sent.push(...input);
      res.end(JSON.stringify({ embeddings: input.map(() => [1, 0, 0]) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = await mkdtemp(path.join(tmpdir(), "bastra-embed-input-"));
  await writeFile(path.join(root, "printer-queue.md"), NOTE);
  const vault = new Vault(root);
  await vault.init();
  const search = new SearchIndex(vault);
  search.start();
  const provider = make(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const index = new EmbeddingIndex(vault, provider, path.join(root, ".bastra", "embeddings.json"));
  t.after(async () => {
    await index.stop();
    search.stop();
    await vault.stop();
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await index.start();
  while (index.size() < 1) await new Promise((r) => setTimeout(r, 5));
  search.useEmbeddings(index);
  await search.recallHybrid("why does the printer hang", { k: 1 });
  return sent;
}

test("the text for a note and a query is the one its format promises", { timeout: 10_000 }, async (t) => {
  const [document, query] = await textsSent(t, (baseURL) => new OllamaEmbeddingProvider({ baseURL, dim: 3 }));
  assert.deepEqual({ document, query }, SENT[EMBED_INPUT_FORMAT]);
});

test("raw text keeps the id existing vaults were stored under, every other format gets its own", () => {
  assert.equal(new OllamaEmbeddingProvider({}).id, "ollama-embeddinggemma");
  assert.equal(embedProviderId("ollama-embeddinggemma", "other"), "ollama-embeddinggemma+other");
  assert.ok(isOllamaProviderFor("ollama-embeddinggemma+other", "embeddinggemma"));
  assert.ok(!isOllamaProviderFor("ollama-embeddinggemma-2", "embeddinggemma"));
});
