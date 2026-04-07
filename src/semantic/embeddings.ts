/**
 * Embeddings — pluggable similarity-search hop primitive for gad.
 *
 * The `Embedder` interface lets you swap embedding models with one config
 * change. Models are stored per-row in `chunk_embeddings` / `turn_embeddings`
 * (the `model` and `dim` columns), so different embedders can coexist in the
 * same database. The walking agent uses cosine similarity over float32
 * vectors loaded from those tables.
 *
 * ## Default model: Salesforce/SFR-Embedding-Code-400M_R
 *
 * - License: cc-by-nc-4.0 (free for non-commercial local use)
 * - Size on disk: ~220 MB at int8 ONNX
 * - Embedding dim: 1024
 * - Max sequence: 8192 tokens
 * - **Verified CoIR avg 61.89 — best small code embedder on the official
 *   Code Information Retrieval leaderboard (https://archersama.github.io/coir/)
 *   in the <2B parameter class as of April 2026.**
 *
 * Use `createDefaultEmbedder()` to get this configuration. Requires the
 * optional peer dependency `@huggingface/transformers` (v3+).
 *
 * ## Alternative models
 *
 * Swap by passing a different `model` to `HuggingFaceEmbedder`:
 *
 *   - **`jinaai/jina-embeddings-v2-base-code`** (Apache 2.0, ~85 MB int8,
 *     CoIR 58.4, 768 dim, 8k context). Picks up the easiest license and the
 *     smallest disk footprint at the cost of ~6% on CoIR. Use this if license
 *     restrictions on cc-by-nc are a concern, or if 220 MB is too big.
 *
 *   - **`onnx-community/embeddinggemma-300m-ONNX`** (Gemma license, ~200 MB
 *     int8, MTEB-Code v1 68.76, MTEB-Eng v2 69.67, 768 dim, **2k context**).
 *     Strongest general prose retrieval in the small class but the 2k max
 *     sequence is limiting for long code regions. Pick this if you mostly
 *     embed short conversation turns and care more about prose recall.
 *
 *   - **`onnx-community/Qwen3-Embedding-0.6B-ONNX`** (Apache 2.0, ~570 MB
 *     int8, MTEB-Code v1 75.41, 1024 dim, MRL-truncatable). Bigger than the
 *     budget but verified well on MTEB-Code. Worth a look if you can spare
 *     the disk.
 *
 *   - **`Xenova/all-MiniLM-L6-v2`** (Apache 2.0, ~25 MB int8, 384 dim, 512
 *     context, NOT code-trained). Use only if disk size is paramount and
 *     prose-only retrieval is acceptable.
 *
 * The `dim` per row makes mixing models in one DB safe but you should
 * generally pick one and stick with it — similarity scores are not
 * comparable across models.
 *
 * ## Testing
 *
 * `MockEmbedder` produces deterministic hash-derived vectors with no model
 * download. Use it in tests to keep the suite fast and offline.
 */

import { createHash } from 'node:crypto';

export interface Embedder {
  /** Identifier persisted to the embedding rows (e.g., HF repo id or 'mock'). */
  readonly model: string;
  /** Vector dimension. May be 0 until the first embed() call for lazy loaders. */
  readonly dim: number;
  /** Embed a batch of texts; the returned vectors should be cosine-normalized. */
  embed(texts: string[]): Promise<Float32Array[]>;
}

// ── Helpers ──────────────────────────────────────────────────────────

/** Cosine similarity between two equal-length vectors. Assumes both are
 * already L2-normalized — in which case cosine = dot product. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new Error(`vector dim mismatch: ${a.length} vs ${b.length}`);
  }
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

/** L2-normalize a vector in place. Returns the same vector for chaining. */
export function l2Normalize(v: Float32Array): Float32Array {
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  if (norm === 0) return v;
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

/** Find the top-K candidates by cosine similarity to the query. */
export function topKBySimilarity<T>(
  query: Float32Array,
  candidates: Array<{ id: T; vector: Float32Array }>,
  k: number,
): Array<{ id: T; score: number }> {
  const scored = candidates.map((c) => ({
    id: c.id,
    score: cosineSimilarity(query, c.vector),
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k);
}

/** Pack a Float32Array into a Buffer (little-endian) for SQLite BLOB storage. */
export function packVector(v: Float32Array): Buffer {
  // Buffer.from on a typed array shares the underlying buffer, so we copy.
  const buf = Buffer.alloc(v.byteLength);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < v.length; i++) {
    view.setFloat32(i * 4, v[i], true);
  }
  return buf;
}

/** Unpack a SQLite BLOB into a Float32Array (little-endian). */
export function unpackVector(buf: Buffer, dim: number): Float32Array {
  if (buf.byteLength !== dim * 4) {
    throw new Error(
      `unpackVector: buffer size ${buf.byteLength} does not match dim ${dim} (${dim * 4} expected)`,
    );
  }
  const v = new Float32Array(dim);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < dim; i++) {
    v[i] = view.getFloat32(i * 4, true);
  }
  return v;
}

// ── MockEmbedder (for tests) ─────────────────────────────────────────

/**
 * Deterministic hash-derived embedder. Same text → same vector. Useful for
 * unit tests so you don't need to download a real model. Vectors are
 * L2-normalized so cosine similarity is well-defined, but they have no
 * semantic meaning — `cat` and `dog` are random orthogonal vectors.
 */
export class MockEmbedder implements Embedder {
  readonly model: string;
  readonly dim: number;

  constructor(dim = 16) {
    if (dim < 1 || dim % 2 !== 0) {
      throw new Error(`MockEmbedder dim must be a positive even number, got ${dim}`);
    }
    this.dim = dim;
    // Include dim in the model id so two MockEmbedders with different dims
    // don't collide on the same (chunk_hash, model) PK.
    this.model = `mock:${dim}`;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedOne(text));
  }

  private embedOne(text: string): Float32Array {
    // Hash to enough bytes to fill `dim` floats. We need 4 bytes per float;
    // sha256 gives 32 bytes, so for dim > 8 we hash multiple times with a
    // counter prefix.
    const v = new Float32Array(this.dim);
    let written = 0;
    let counter = 0;
    while (written < this.dim) {
      const h = createHash('sha256').update(`${counter}|${text}`).digest();
      const floats = Math.min(8, this.dim - written);
      for (let i = 0; i < floats; i++) {
        // Read a uint32 and map to roughly [-1, 1]
        const raw = h.readUInt32LE(i * 4);
        v[written + i] = (raw / 0xFFFFFFFF) * 2 - 1;
      }
      written += floats;
      counter += 1;
    }
    return l2Normalize(v);
  }
}

// ── HuggingFaceEmbedder (production) ─────────────────────────────────

export interface HuggingFaceEmbedderOptions {
  /** Hugging Face repo id, e.g. 'Salesforce/SFR-Embedding-Code-400M_R'. */
  model: string;
  /** ONNX precision. 'q8' is the default and the fastest small option. */
  dtype?: 'fp32' | 'fp16' | 'q8' | 'q4' | 'q4f16';
  /** Pooling strategy. Most modern encoders use 'mean'. */
  pooling?: 'mean' | 'cls';
}

/**
 * Embedder backed by `@huggingface/transformers` (v3+, ONNX runtime).
 *
 * The model is loaded lazily on the first `embed()` call. The transformers
 * package is dynamically imported so it stays an optional peer dependency —
 * if it's not installed, the error message tells the user how to install it.
 *
 * Model weights are downloaded to `~/.cache/huggingface` on first use and
 * cached thereafter (no network on subsequent calls).
 */
export class HuggingFaceEmbedder implements Embedder {
  readonly model: string;
  private _dim = 0;
  private extractor: unknown = null;
  private readonly dtype: HuggingFaceEmbedderOptions['dtype'];
  private readonly pooling: HuggingFaceEmbedderOptions['pooling'];

  constructor(opts: HuggingFaceEmbedderOptions) {
    this.model = opts.model;
    this.dtype = opts.dtype ?? 'q8';
    this.pooling = opts.pooling ?? 'mean';
  }

  get dim(): number {
    return this._dim;
  }

  private async load(): Promise<void> {
    if (this.extractor) return;
    let pipeline: unknown;
    try {
      const mod = (await import(
        /* @vite-ignore */ '@huggingface/transformers' as string
      )) as { pipeline: unknown };
      pipeline = mod.pipeline;
    } catch (err) {
      throw new Error(
        `HuggingFaceEmbedder requires the optional peer dependency ` +
          `'@huggingface/transformers' (v3+). Install it with:\n\n` +
          `    npm install @huggingface/transformers\n\n` +
          `Original error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.extractor = await (pipeline as any)('feature-extraction', this.model, {
      dtype: this.dtype,
    });
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    await this.load();
    const out: Float32Array[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const extract = this.extractor as any;
    for (const text of texts) {
      const result = await extract(text, { pooling: this.pooling, normalize: true });
      // result.data is a Float32Array view
      const v = new Float32Array(result.data);
      if (this._dim === 0) this._dim = v.length;
      out.push(v);
    }
    return out;
  }
}

/**
 * Convenience: the recommended default embedder for gad.
 *
 * - Model: `Salesforce/SFR-Embedding-Code-400M_R`
 * - dtype: `q8` (int8 ONNX, ~220 MB on disk)
 * - 1024 dim, 8192 max context, code-trained, top of CoIR <2B class.
 *
 * Requires `@huggingface/transformers` (optional peer dep).
 */
export function createDefaultEmbedder(): HuggingFaceEmbedder {
  return new HuggingFaceEmbedder({
    model: 'Salesforce/SFR-Embedding-Code-400M_R',
    dtype: 'q8',
    pooling: 'mean',
  });
}
