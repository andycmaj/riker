// Text to vectors, on this machine: a small open embedding model
// (bge-small-en-v1.5, quantized, 34 MB) run by onnxruntime-web's WASM build,
// so the compiled binary needs no native library. Knowledge search and
// matching (core/knowledge-search.ts) read these vectors; no text ever
// leaves the machine. The model's files are fetched once, pinned to a
// revision and checked, into ~/.riker/models.
//
// Tests swap the model for a fake with setEmbedder (no download, no WASM);
// the engine's layer holds the loader as its Embedder service.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { paths } from "./paths";
// onnxruntime-web's WASM and its JS glue, as files: a path here, embedded in
// a compiled binary. Not in the package's exports, so by path (the install
// is hoisted: bunfig.toml).
// @ts-expect-error: a file import (a path), not a module with types
import ortGlueFile from "../../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs" with { type: "file" };
// @ts-expect-error: a file import (a path), not a module with types
import ortWasmFile from "../../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm" with { type: "file" };

export interface EmbedModel {
  // What a stored vector was made with: a different one is made again.
  name: string;
  dim: number;
  // bge reads a query better with this in front (not the passages).
  queryPrefix: string;
}

export interface Embedder extends EmbedModel {
  embed(text: string): Promise<Float32Array>;
}

const REPO = "Xenova/bge-small-en-v1.5";
const REVISION = "ea104dacec62c0de699686887e3f920caeb4f3e3";
const FILES: { path: string; sha256: string }[] = [
  {
    path: "tokenizer.json",
    sha256: "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
  },
  {
    path: "tokenizer_config.json",
    sha256: "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
  },
  {
    path: "onnx/model_quantized.onnx",
    sha256: "6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4",
  },
];

export const BGE_SMALL: EmbedModel = {
  name: `bge-small-en-v1.5@${REVISION.slice(0, 7)}`,
  dim: 384,
  queryPrefix: "Represent this sentence for searching relevant passages: ",
};

// The longest input the model reads, in tokens; the rest is cut.
const MAX_TOKENS = 512;

function modelDir(): string {
  return join(paths.home(), "models", REPO, REVISION);
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export function modelPresent(): boolean {
  return FILES.every((f) => existsSync(join(modelDir(), f.path)));
}

// Fetch what is missing, checked against its pinned hash. Only the model
// comes down; nothing goes up.
export async function fetchModel(
  log: (line: string) => void = () => {},
): Promise<void> {
  for (const f of FILES) {
    const to = join(modelDir(), f.path);
    if (existsSync(to)) {
      continue;
    }
    const url = `https://huggingface.co/${REPO}/resolve/${REVISION}/${f.path}`;
    log(`fetching ${REPO} ${f.path}`);
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`${url}: HTTP ${res.status}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (sha256(bytes) !== f.sha256) {
      throw new Error(`${url}: checksum mismatch`);
    }
    mkdirSync(dirname(to), { recursive: true });
    await Bun.write(to, bytes);
  }
}

// onnxruntime-web finds its JS glue by path at runtime, and a compiled
// binary cannot import from its own $bunfs: the glue is copied out once.
async function loadOrt() {
  const ort = await import("onnxruntime-web/wasm");
  const glue = join(paths.home(), "models", "ort", ORT_GLUE);
  if (!existsSync(glue)) {
    mkdirSync(dirname(glue), { recursive: true });
    await Bun.write(glue, Bun.file(ortGlueFile as string));
  }
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmBinary = await Bun.file(ortWasmFile as string).arrayBuffer();
  ort.env.wasm.wasmPaths = { mjs: new URL(`file://${glue}`) };
  return ort;
}

// The glue's name carries the runtime's version: a new one is copied anew.
const ORT_GLUE = "ort-wasm-simd-threaded-1.22.0.mjs";

async function bgeSmall(): Promise<Embedder> {
  const [ort, { Tokenizer }] = await Promise.all([
    loadOrt(),
    import("@huggingface/tokenizers"),
  ]);
  const dir = modelDir();
  const json = (p: string) =>
    JSON.parse(readFileSync(join(dir, p), "utf8")) as object;
  const tokenizer = new Tokenizer(
    json("tokenizer.json"),
    json("tokenizer_config.json"),
  );
  const session = await ort.InferenceSession.create(
    new Uint8Array(readFileSync(join(dir, "onnx/model_quantized.onnx"))),
  );
  const tensor = (values: number[]) =>
    new ort.Tensor("int64", BigInt64Array.from(values, BigInt), [
      1,
      values.length,
    ]);
  return {
    ...BGE_SMALL,
    async embed(text) {
      const ids = tokenizer.encode(text).ids.slice(0, MAX_TOKENS);
      const n = ids.length;
      const feeds: Record<string, InstanceType<typeof ort.Tensor>> = {
        input_ids: tensor(ids),
        attention_mask: tensor(Array.from({ length: n }, () => 1)),
      };
      if (session.inputNames.includes("token_type_ids")) {
        feeds.token_type_ids = tensor(Array.from({ length: n }, () => 0));
      }
      const out = (await session.run(feeds))[session.outputNames[0]];
      const dim = out.dims[2];
      const hidden = out.data as Float32Array;
      // Mean over the tokens, then unit length: cosine is a dot product.
      const v = new Float32Array(dim);
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < dim; j++) {
          v[j] += hidden[i * dim + j] / n;
        }
      }
      return normalize(v);
    },
  };
}

export function normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (const x of v) {
    sum += x * x;
  }
  const norm = Math.sqrt(sum) || 1;
  for (let j = 0; j < v.length; j++) {
    v[j] /= norm;
  }
  return v;
}

export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) {
    s += a[i] * b[i];
  }
  return s;
}

// What hands out the embedder; null from it means no model on disk.
export type LoadEmbedder = (opts: {
  fetch?: boolean;
}) => Promise<Embedder | null>;

let current: Promise<Embedder | null> | null = null;

// The model, loaded once per process; null when it is not on disk (keyword
// search still works). fetch: get the model first if missing.
export const modelEmbedder: LoadEmbedder = (opts) => {
  if (!current || (opts.fetch && !modelPresent())) {
    current = (async () => {
      if (!modelPresent()) {
        if (!opts.fetch) {
          return null;
        }
        await fetchModel();
      }
      return bgeSmall();
    })().catch((err: unknown) => {
      current = null;
      throw err;
    });
  }
  return current;
};

let load: LoadEmbedder = modelEmbedder;

// A loader that always hands out e: a stand-in, or null for none (keyword
// search only).
export function fixedEmbedder(e: Embedder | null): LoadEmbedder {
  return () => Promise.resolve(e);
}

export function currentEmbedderLoad(): LoadEmbedder {
  return load;
}

// A stand-in loader; undefined puts the real one back.
export function setEmbedderLoad(next: LoadEmbedder | undefined): void {
  load = next ?? modelEmbedder;
  current = null;
}

// For tests: a stand-in embedder, or null for none (keyword search only).
// undefined puts the real one back.
export function setEmbedder(e: Embedder | null | undefined): void {
  setEmbedderLoad(e === undefined ? undefined : fixedEmbedder(e));
}

// True when a stand-in is in place: nothing spawns or fetches.
export function embedderSwapped(): boolean {
  return load !== modelEmbedder;
}

export function embedder(
  opts: { fetch?: boolean } = {},
): Promise<Embedder | null> {
  return load(opts);
}
