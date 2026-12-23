// Finding things in Knowledge: by words and by meaning. A keyword index
// (FTS5, bm25) catches names and identifiers; vectors from a local model
// (core/embed.ts) catch the same idea in other words. The two lists are
// merged by rank (reciprocal rank fusion), and an entry only meaning brought
// in must be close enough to count, so a query nothing answers says so.
//
// The same vectors match a new entry to what is already there (knowledge
// add, done --learned knowledge:) and point the doc pass at near-duplicates.
// With no model on disk, search is keywords alone and matching is off.

import { createHash } from "node:crypto";
import { dot, modelEmbedder, type Embedder } from "./embed";
import { toolsArgv } from "./self";
import type { Seams } from "./seams";
import type { Store } from "./store";
import type { KnowledgeRow } from "./types";
import * as proc from "./proc";

// Cosine floors, set on bge-small over the live store (RIKER-0906): queries
// with no answer top out near 0.50; a real answer is 0.58 and up.
export const SEARCH_MIN = 0.55;
// Two entries this close say much the same thing: shown when one is added,
// and a pair the doc pass is pointed at.
export const MATCH_MIN = 0.85;

const RRF_K = 60;
const CANDIDATES = 30;

export interface KnowledgeHit {
  entry: KnowledgeRow;
  // Cosine to the query, when there is a model.
  similarity: number | null;
  keyword: boolean;
}

export function entryText(
  e: Pick<KnowledgeRow, "topic" | "title" | "body">,
): string {
  return `${e.topic}: ${e.title}\n${e.body}`;
}

const hashOf = (text: string) =>
  createHash("sha1").update(text).digest("hex").slice(0, 16);

function toVec(bytes: Uint8Array): Float32Array {
  return new Float32Array(Uint8Array.from(bytes).buffer);
}

// A same-session restatement this close is the same entry (calibrated on
// the knowledge add + done --learned pairs: restatements 0.92 and up, two
// distinct facts on one subject 0.85-0.90).
export const SAME_MIN = 0.92;

// At most this many vectors made in one search: the first over a fresh
// store would otherwise take ~20s. The engine fills in the rest in the
// background (knowledge index); until then those entries are found by
// keywords.
export const SEARCH_NEW_VECTORS = 5;

// Every live entry's vector, made for those that have none, or one from
// another model or an older text (at most maxNew of them; the rest are left
// out until a later call makes them).
export async function liveVectors(
  store: Store,
  e: Embedder,
  maxNew = Infinity,
): Promise<Map<number, Float32Array>> {
  const stored = new Map(store.knowledgeVectors().map((v) => [v.id, v]));
  const out = new Map<number, Float32Array>();
  let made = 0;
  // Newest first, so a budget goes to what was just written.
  for (const entry of store.listKnowledge().reverse()) {
    const text = entryText(entry);
    const hash = hashOf(text);
    const have = stored.get(entry.id);
    if (have && have.model === e.name && have.hash === hash) {
      out.set(entry.id, toVec(have.vec));
      continue;
    }
    if (made >= maxNew) {
      continue;
    }
    made++;
    const vec = await e.embed(text);
    store.putKnowledgeVector(entry.id, e.name, hash, vec);
    out.set(entry.id, vec);
  }
  return out;
}

// Words to an FTS5 query: each word quoted (so - and : are not operators),
// any of them may match; bm25 ranks entries with more of them higher.
export function ftsQuery(text: string): string | null {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_.-]+/u)
    .map((w) => w.replace(/^[.-]+|[.-]+$/g, ""))
    .filter((w) => w.length > 1);
  return words.length
    ? [...new Set(words)].map((w) => `"${w}"`).join(" OR ")
    : null;
}

// No keyword index (a SQLite without FTS5): entries with more of the words
// first, the way search read before there was one.
function substringHits(
  store: Store,
  text: string,
  limit: number,
): KnowledgeRow[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  return store
    .listKnowledge()
    .map((e) => {
      const hay = entryText(e).toLowerCase();
      return { e, n: words.filter((w) => hay.includes(w)).length };
    })
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n)
    .slice(0, limit)
    .map((x) => x.e);
}

function keywordHits(
  store: Store,
  text: string,
  limit: number,
): KnowledgeRow[] {
  if (!store.knowledgeFts()) {
    return substringHits(store, text, limit);
  }
  const match = ftsQuery(text);
  return match ? store.knowledgeKeywordHits(match, limit) : [];
}

function nearest(
  q: Float32Array,
  vectors: Map<number, Float32Array>,
  limit: number,
  skip: Set<number> = new Set(),
): { id: number; similarity: number }[] {
  return [...vectors]
    .filter(([id]) => !skip.has(id))
    .map(([id, v]) => ({ id, similarity: dot(q, v) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit);
}

export interface SearchResult {
  hits: KnowledgeHit[];
  // false: no model on disk, so this was keywords alone.
  semantic: boolean;
}

export async function searchKnowledge(
  store: Store,
  seams: Pick<Seams, "embedder">,
  query: string,
  opts: { limit?: number; maxNew?: number } = {},
): Promise<SearchResult> {
  const limit = opts.limit ?? 8;
  const e = await seams.embedder({});
  const lexical = keywordHits(store, query, CANDIDATES);
  const score = new Map<number, number>();
  lexical.forEach((entry, rank) => score.set(entry.id, 1 / (RRF_K + rank)));
  const sims = new Map<number, number>();
  if (e) {
    const vectors = await liveVectors(store, e, opts.maxNew);
    const q = await e.embed(e.queryPrefix + query);
    nearest(q, vectors, CANDIDATES).forEach(({ id, similarity }, rank) => {
      sims.set(id, similarity);
      if (similarity >= SEARCH_MIN || score.has(id)) {
        score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + rank));
      }
    });
  }
  const keyword = new Set(lexical.map((l) => l.id));
  const hits = [...score]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id]) => ({
      entry: store.getKnowledge(id)!,
      similarity: sims.get(id) ?? null,
      keyword: keyword.has(id),
    }));
  return { hits, semantic: e !== null };
}

export interface KnowledgeMatch {
  entry: KnowledgeRow;
  similarity: number;
}

// Live entries that say much what `text` says: at or over `min`, closest
// first. Empty with no model.
export async function similarKnowledge(
  store: Store,
  seams: Pick<Seams, "embedder">,
  text: string,
  opts: {
    min?: number;
    limit?: number;
    exclude?: number[];
    maxNew?: number;
  } = {},
): Promise<KnowledgeMatch[]> {
  const e = await seams.embedder({});
  if (!e) {
    return [];
  }
  const vectors = await liveVectors(store, e, opts.maxNew);
  const q = await e.embed(text);
  return nearest(q, vectors, opts.limit ?? 3, new Set(opts.exclude ?? []))
    .filter((n) => n.similarity >= (opts.min ?? MATCH_MIN))
    .map((n) => ({
      entry: store.getKnowledge(n.id)!,
      similarity: n.similarity,
    }));
}

// What else in Knowledge is about what entry `id` is about.
export async function relatedKnowledge(
  store: Store,
  seams: Pick<Seams, "embedder">,
  id: number,
  opts: { limit?: number; maxNew?: number } = {},
): Promise<KnowledgeMatch[]> {
  const entry = store.getKnowledge(id);
  if (!entry) {
    return [];
  }
  return similarKnowledge(store, seams, entryText(entry), {
    min: SEARCH_MIN,
    limit: opts.limit ?? 5,
    maxNew: opts.maxNew,
    exclude: [id],
  });
}

// ── as text, for riker-tools and an agent's tool call ────────────────────

export function knowledgeLine(
  e: KnowledgeRow,
  similarity?: number | null,
): string {
  const close =
    similarity === undefined || similarity === null
      ? ""
      : ` (${similarity.toFixed(2)})`;
  return `#${e.id} [${e.topic}] ${e.title}${close}`;
}

export function searchLines({ hits }: SearchResult): string[] {
  return hits.length
    ? hits.map(
        (h) =>
          `${knowledgeLine(h.entry, h.similarity)}\n  ${h.entry.body.replace(/\n/g, "\n  ")}`,
      )
    : ["nothing in Knowledge matches"];
}

export function relatedLines(related: KnowledgeMatch[]): string[] {
  return related.length
    ? related.map((m) => `  ${knowledgeLine(m.entry, m.similarity)}`)
    : ["  nothing related (or no local model yet)"];
}

// Pairs of live entries at or over `min`, closest first: what the doc pass
// is pointed at. Empty with no model.
// maxNew 0: only entries that already have a vector (the engine's process
// must not stop to embed a whole store; knowledge index does that).
export async function closePairs(
  store: Store,
  seams: Pick<Seams, "embedder">,
  opts: { min?: number; maxNew?: number } = {},
): Promise<{ a: number; b: number; similarity: number }[]> {
  const e = await seams.embedder({});
  if (!e) {
    return [];
  }
  const min = opts.min ?? MATCH_MIN;
  const list = [...(await liveVectors(store, e, opts.maxNew))];
  const pairs: { a: number; b: number; similarity: number }[] = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const similarity = dot(list[i][1], list[j][1]);
      if (similarity >= min) {
        pairs.push({ a: list[i][0], b: list[j][0], similarity });
      }
    }
  }
  return pairs.sort((x, y) => y.similarity - x.similarity);
}

const plain = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();

// The entry among `filed` (this session's own) that a learned line
// restates: its words inside one, or, with a model, one at or over
// SAME_MIN, compared the way entries are. Null when it says something new.
export async function sameAsFiled(
  learned: { topic: string; text: string },
  filed: KnowledgeRow[],
  e: Embedder | null,
): Promise<number | null> {
  const words = plain(learned.text);
  const contains = filed.find((f) =>
    plain(`${f.title} ${f.body}`).includes(words),
  );
  if (contains) {
    return contains.id;
  }
  if (!e || filed.length === 0) {
    return null;
  }
  const q = await e.embed(
    entryText({
      topic: learned.topic,
      title: learned.text,
      body: learned.text,
    }),
  );
  let best: { id: number; similarity: number } | null = null;
  for (const f of filed) {
    const similarity = dot(q, await e.embed(entryText(f)));
    if (similarity >= SAME_MIN && (!best || similarity > best.similarity)) {
      best = { id: f.id, similarity };
    }
  }
  return best?.id ?? null;
}

// Keep every entry's vector made, in a process of its own (knowledge index),
// so the TUI never stops for the model: the first run fetches it and embeds
// the whole store, later ones only what is new. Its own clock: the engine's
// advisor tick.
// A stand-in embedder (a test, the demo) has nothing to index.
export async function indexInBackground(
  seams: Pick<Seams, "embedder">,
): Promise<void> {
  if (seams.embedder !== modelEmbedder) {
    return;
  }
  await proc.checked([...toolsArgv(), "knowledge", "index"]);
}
