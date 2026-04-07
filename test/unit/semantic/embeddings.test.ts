import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  MockEmbedder,
  HuggingFaceEmbedder,
  createDefaultEmbedder,
  cosineSimilarity,
  l2Normalize,
  topKBySimilarity,
  packVector,
  unpackVector,
} from '../../../src/semantic/embeddings.js';
import { Gad } from '../../../src/gad.js';

describe('embeddings — helpers', () => {
  describe('cosineSimilarity', () => {
    it('returns 1 for identical normalized vectors', () => {
      const v = l2Normalize(new Float32Array([1, 2, 3, 4]));
      expect(cosineSimilarity(v, v)).toBeCloseTo(1, 6);
    });

    it('returns 0 for orthogonal normalized vectors', () => {
      const a = l2Normalize(new Float32Array([1, 0, 0, 0]));
      const b = l2Normalize(new Float32Array([0, 1, 0, 0]));
      expect(cosineSimilarity(a, b)).toBeCloseTo(0, 6);
    });

    it('returns -1 for opposite normalized vectors', () => {
      const a = l2Normalize(new Float32Array([1, 2, 3]));
      const b = new Float32Array(a.length);
      for (let i = 0; i < a.length; i++) b[i] = -a[i];
      expect(cosineSimilarity(a, b)).toBeCloseTo(-1, 6);
    });

    it('throws on dimension mismatch', () => {
      expect(() =>
        cosineSimilarity(new Float32Array([1, 2]), new Float32Array([1, 2, 3])),
      ).toThrow(/dim mismatch/);
    });
  });

  describe('l2Normalize', () => {
    it('produces unit-length vectors', () => {
      const v = l2Normalize(new Float32Array([3, 4]));
      const norm = Math.sqrt(v[0] * v[0] + v[1] * v[1]);
      expect(norm).toBeCloseTo(1, 6);
    });

    it('handles zero vectors without dividing by zero', () => {
      const v = l2Normalize(new Float32Array([0, 0, 0]));
      // Should return the zero vector unchanged (no NaN)
      expect(v[0]).toBe(0);
      expect(v[1]).toBe(0);
      expect(v[2]).toBe(0);
    });
  });

  describe('topKBySimilarity', () => {
    it('returns the K most similar candidates in descending score order', () => {
      const query = l2Normalize(new Float32Array([1, 0, 0]));
      const candidates = [
        { id: 'a', vector: l2Normalize(new Float32Array([0.9, 0.1, 0])) },
        { id: 'b', vector: l2Normalize(new Float32Array([0, 1, 0])) },
        { id: 'c', vector: l2Normalize(new Float32Array([0.99, 0.01, 0])) },
        { id: 'd', vector: l2Normalize(new Float32Array([-1, 0, 0])) },
      ];
      const top2 = topKBySimilarity(query, candidates, 2);
      expect(top2).toHaveLength(2);
      expect(top2[0].id).toBe('c');
      expect(top2[1].id).toBe('a');
      expect(top2[0].score).toBeGreaterThan(top2[1].score);
    });

    it('returns fewer results when k > candidate count', () => {
      const query = new Float32Array([1, 0]);
      const candidates = [{ id: 'only', vector: new Float32Array([1, 0]) }];
      expect(topKBySimilarity(query, candidates, 5)).toHaveLength(1);
    });
  });

  describe('packVector / unpackVector', () => {
    it('round-trips a float32 vector exactly', () => {
      const v = new Float32Array([0.1, -0.2, 3.14, -2.71, 1e-10, 1e10]);
      const buf = packVector(v);
      expect(buf.byteLength).toBe(v.length * 4);
      const back = unpackVector(buf, v.length);
      for (let i = 0; i < v.length; i++) {
        expect(back[i]).toBe(v[i]);
      }
    });

    it('throws on dim/buffer mismatch', () => {
      const buf = packVector(new Float32Array([1, 2, 3]));
      expect(() => unpackVector(buf, 4)).toThrow(/does not match dim/);
    });
  });
});

describe('MockEmbedder', () => {
  it('produces vectors of the configured dimension', async () => {
    const e = new MockEmbedder(8);
    const [v] = await e.embed(['hello']);
    expect(v.length).toBe(8);
    expect(e.dim).toBe(8);
  });

  it('is deterministic — same text produces the same vector', async () => {
    const e = new MockEmbedder(16);
    const [v1] = await e.embed(['the same string']);
    const [v2] = await e.embed(['the same string']);
    for (let i = 0; i < v1.length; i++) {
      expect(v2[i]).toBe(v1[i]);
    }
  });

  it('produces different vectors for different texts', async () => {
    const e = new MockEmbedder(16);
    const [v1] = await e.embed(['cat']);
    const [v2] = await e.embed(['dog']);
    // The vectors should differ in at least some component.
    let differs = false;
    for (let i = 0; i < v1.length; i++) {
      if (v1[i] !== v2[i]) {
        differs = true;
        break;
      }
    }
    expect(differs).toBe(true);
  });

  it('produces L2-normalized vectors', async () => {
    const e = new MockEmbedder(32);
    const [v] = await e.embed(['some text']);
    let norm = 0;
    for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
    expect(Math.sqrt(norm)).toBeCloseTo(1, 5);
  });

  it('cosine similarity of identical texts is 1', async () => {
    const e = new MockEmbedder(16);
    const [v1] = await e.embed(['hello']);
    const [v2] = await e.embed(['hello']);
    expect(cosineSimilarity(v1, v2)).toBeCloseTo(1, 6);
  });

  it('uses a model identifier that includes the dim so different dims do not collide', () => {
    expect(new MockEmbedder(8).model).toBe('mock:8');
    expect(new MockEmbedder(16).model).toBe('mock:16');
    expect(new MockEmbedder(8).model).not.toBe(new MockEmbedder(16).model);
  });

  it('rejects invalid dim values', () => {
    expect(() => new MockEmbedder(0)).toThrow();
    expect(() => new MockEmbedder(-4)).toThrow();
    expect(() => new MockEmbedder(7)).toThrow(); // odd
  });

  it('embed handles a batch of texts', async () => {
    const e = new MockEmbedder(8);
    const out = await e.embed(['a', 'b', 'c']);
    expect(out).toHaveLength(3);
    expect(out[0].length).toBe(8);
  });
});

describe('HuggingFaceEmbedder (no actual load)', () => {
  it('records the model identifier without loading', () => {
    const e = new HuggingFaceEmbedder({ model: 'some/model' });
    expect(e.model).toBe('some/model');
    expect(e.dim).toBe(0); // not loaded yet
  });

  it('throws a helpful error when @huggingface/transformers is missing', async () => {
    // The transformers package is not installed in the test environment, so
    // load() will fail with our wrapped error.
    const e = new HuggingFaceEmbedder({ model: 'fake/model' });
    await expect(e.embed(['hello'])).rejects.toThrow(
      /requires the optional peer dependency '@huggingface\/transformers'/,
    );
  });
});

describe('createDefaultEmbedder', () => {
  it('returns a HuggingFaceEmbedder for SFR-Embedding-Code-400M_R', () => {
    const e = createDefaultEmbedder();
    expect(e.model).toBe('Salesforce/SFR-Embedding-Code-400M_R');
  });
});

describe('Gad facade — embeddings + similarity search', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-embed-test-'));
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('embedAndStoreChunk + findSimilarChunks round-trip', async () => {
    const gad = Gad.init(tmpDir);
    try {
      const embedder = new MockEmbedder(16);

      const c1 = gad.createChunk({ content: 'apple banana cherry' });
      const c2 = gad.createChunk({ content: 'rust compiler errors' });
      const c3 = gad.createChunk({ content: 'apple banana cherry plus extra' });

      await gad.embedAndStoreChunk(embedder, c1.contentHash, c1.content);
      await gad.embedAndStoreChunk(embedder, c2.contentHash, c2.content);
      await gad.embedAndStoreChunk(embedder, c3.contentHash, c3.content);

      // The query exactly matches c1's content; mock embeddings are
      // deterministic, so c1 should rank #1 with score = 1.
      const top = await gad.findSimilarChunks(embedder, 'apple banana cherry', 3);
      expect(top).toHaveLength(3);
      expect(top[0].chunkHash).toBe(c1.contentHash);
      expect(top[0].score).toBeCloseTo(1, 6);
    } finally {
      gad.close();
    }
  });

  it('embedAndStoreTurn + findSimilarTurns round-trip', async () => {
    const gad = Gad.init(tmpDir);
    try {
      const embedder = new MockEmbedder(16);

      // Create a session and three turns
      const session = gad.sessions.createSession({ id: 'sess-emb', source: 'test' });
      const t1 = gad.sessions.recordTurn({
        sessionId: session.id,
        role: 'user',
        content: 'please refactor the auth middleware',
        turnIndex: 0,
      });
      const t2 = gad.sessions.recordTurn({
        sessionId: session.id,
        role: 'user',
        content: 'add a new database migration',
        turnIndex: 1,
      });
      const t3 = gad.sessions.recordTurn({
        sessionId: session.id,
        role: 'user',
        content: 'please refactor the auth middleware now',
        turnIndex: 2,
      });

      await gad.embedAndStoreTurn(embedder, t1.id, t1.content);
      await gad.embedAndStoreTurn(embedder, t2.id, t2.content);
      await gad.embedAndStoreTurn(embedder, t3.id, t3.content);

      const top = await gad.findSimilarTurns(
        embedder,
        'please refactor the auth middleware',
        2,
      );
      expect(top).toHaveLength(2);
      expect(top[0].turnId).toBe(t1.id);
      expect(top[0].score).toBeCloseTo(1, 6);
    } finally {
      gad.close();
    }
  });

  it('similarity search is scoped per model — different embedders do not collide', async () => {
    const gad = Gad.init(tmpDir);
    try {
      const e8 = new MockEmbedder(8);
      const e16 = new MockEmbedder(16);

      const c = gad.createChunk({ content: 'one chunk' });
      await gad.embedAndStoreChunk(e8, c.contentHash, c.content);

      // The 16-dim embedder has no embeddings stored; should return empty.
      const top = await gad.findSimilarChunks(e16, 'one chunk', 5);
      expect(top).toHaveLength(0);

      // But the 8-dim embedder finds it.
      const top8 = await gad.findSimilarChunks(e8, 'one chunk', 5);
      expect(top8).toHaveLength(1);
      expect(top8[0].chunkHash).toBe(c.contentHash);
    } finally {
      gad.close();
    }
  });
});
