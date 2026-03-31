import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';
import { findPotentialContradictions } from '../../../src/queries.js';

describe('Contradiction Detection and Supersedence', () => {
  let ctx: TestGad;

  beforeEach(() => {
    ctx = createTestGad({
      'src/cache.ts': 'export const CACHE_TTL = 60;\n',
    });
  });

  afterEach(() => ctx.cleanup());

  it('finds potential contradictions among chunks sharing a relation target', () => {
    const { gad } = ctx;

    // Snapshot the cache file to get a blob hash
    const snapshot = gad.snapshotFile('src/cache.ts');
    const blobHash = snapshot.contentHash;

    // Create two contradicting facts related to the same blob
    const chunkOld = gad.createChunk({
      content: 'cache TTL is 60 seconds',
      chunkType: 'fact',
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });
    const chunkNew = gad.createChunk({
      content: 'cache TTL is 300 seconds',
      chunkType: 'fact',
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    // Find potential contradictions
    const contradictions = findPotentialContradictions(gad.db);
    expect(contradictions.length).toBeGreaterThanOrEqual(1);

    // The pair should include both chunks
    const pair = contradictions.find(
      (c) =>
        (c.chunkA.contentHash === chunkOld.contentHash &&
          c.chunkB.contentHash === chunkNew.contentHash) ||
        (c.chunkA.contentHash === chunkNew.contentHash &&
          c.chunkB.contentHash === chunkOld.contentHash),
    );
    expect(pair).toBeDefined();
    expect(pair!.sharedTargets.length).toBeGreaterThanOrEqual(1);
    expect(pair!.sharedTargets[0].targetHash).toBe(blobHash);
  });

  it('superseded chunks are excluded from active results', () => {
    const { gad } = ctx;

    const snapshot = gad.snapshotFile('src/cache.ts');
    const blobHash = snapshot.contentHash;

    const chunkOld = gad.createChunk({
      content: 'cache TTL is 60 seconds',
      chunkType: 'fact',
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });
    const chunkNew = gad.createChunk({
      content: 'cache TTL is 300 seconds',
      chunkType: 'fact',
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    // Supersede the old chunk
    gad.supersedeChunk(chunkOld.contentHash, chunkNew.contentHash);

    // Active chunks should only show the new one
    const active = gad.getActiveChunks({ chunkTypes: ['fact'] });
    expect(active.some((c) => c.contentHash === chunkOld.contentHash)).toBe(false);
    expect(active.some((c) => c.contentHash === chunkNew.contentHash)).toBe(true);
  });

  it('superseded chunks no longer appear in contradiction results', () => {
    const { gad } = ctx;

    const snapshot = gad.snapshotFile('src/cache.ts');
    const blobHash = snapshot.contentHash;

    const chunkOld = gad.createChunk({
      content: 'cache TTL is 60 seconds',
      chunkType: 'fact',
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });
    const chunkNew = gad.createChunk({
      content: 'cache TTL is 300 seconds',
      chunkType: 'fact',
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    // Before supersedence: contradiction exists
    const before = findPotentialContradictions(gad.db);
    expect(before.length).toBeGreaterThanOrEqual(1);

    // Supersede the old chunk
    gad.supersedeChunk(chunkOld.contentHash, chunkNew.contentHash);

    // After supersedence: no contradiction (old chunk excluded)
    const after = findPotentialContradictions(gad.db);
    const stillConflicting = after.find(
      (c) =>
        c.chunkA.contentHash === chunkOld.contentHash ||
        c.chunkB.contentHash === chunkOld.contentHash,
    );
    expect(stillConflicting).toBeUndefined();
  });

  it('chunk chain tracks supersedence history', () => {
    const { gad } = ctx;

    const chunk1 = gad.createChunk({
      content: 'Version 1: TTL is 30s',
      chunkType: 'fact',
    });
    const chunk2 = gad.createChunk({
      content: 'Version 2: TTL is 60s',
      chunkType: 'fact',
    });
    const chunk3 = gad.createChunk({
      content: 'Version 3: TTL is 300s',
      chunkType: 'fact',
    });

    gad.supersedeChunk(chunk1.contentHash, chunk2.contentHash);
    gad.supersedeChunk(chunk2.contentHash, chunk3.contentHash);

    // The chain should include all three
    const chain = gad.chunks.getChunkChain(chunk2.contentHash);
    expect(chain.length).toBe(3);
    const chainHashes = chain.map((c) => c.contentHash);
    expect(chainHashes).toContain(chunk1.contentHash);
    expect(chainHashes).toContain(chunk2.contentHash);
    expect(chainHashes).toContain(chunk3.contentHash);

    // Only chunk3 should be active
    const active = gad.getActiveChunks({ chunkTypes: ['fact'] });
    const activeHashes = active.map((c) => c.contentHash);
    expect(activeHashes).not.toContain(chunk1.contentHash);
    expect(activeHashes).not.toContain(chunk2.contentHash);
    expect(activeHashes).toContain(chunk3.contentHash);
  });
});
