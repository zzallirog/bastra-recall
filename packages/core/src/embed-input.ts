/**
 * What the embedding model receives, and the name of that layout.
 *
 * A stored vector is only comparable with a query that was embedded the same
 * way. The provider id is what every vector store checks when it loads, so the
 * layout is part of the id: change the text without changing the format and old
 * vectors pass as current. `embed-input.test.ts` pins the exact text per format.
 */
import { embedBody } from "./embed-cache.js";
import type { Memory } from "./schema.js";

/** Layout of the text sent today: "raw", no instructions, title first. Give every other layout a new name. */
export const EMBED_INPUT_FORMAT: string = "raw";

/** Provider id for a model and an input format. Raw text adds nothing, so vectors stored before the marker stay valid. */
export function embedProviderId(base: string, format: string = EMBED_INPUT_FORMAT): string {
  return format === "raw" ? base : `${base}+${format}`;
}

/** True when `id` names this Ollama model, in whatever input format. */
export function isOllamaProviderFor(id: string, model: string): boolean {
  return id === `ollama-${model}` || id.startsWith(`ollama-${model}+`);
}

/** Baut den Text der ein Memory vector-mäßig repräsentiert. Title +
 *  Tags + recall_when + Summary + Body-Anfang ohne Auto-Related-Section
 *  (#631, siehe `embedBody`), auf 4000 chars limitiert (Token-Budget). */
export function buildEmbedText(m: Memory): string {
  const fm = m.fm;
  const parts = [fm.title, fm.tags.join(" "), fm.recall_when.join(" "), fm.summary, embedBody(m)];
  return parts.filter((p) => p && p.length > 0).join("\n");
}
