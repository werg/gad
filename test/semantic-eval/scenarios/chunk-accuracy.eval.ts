import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';

describe('Semantic Chunk Accuracy', () => {
  let ctx: TestGad;

  beforeEach(() => {
    ctx = createTestGad({
      'src/config.ts': 'export const MAX_RETRIES = 3;\nexport const TIMEOUT = 5000;\n',
    });
  });

  afterEach(() => ctx.cleanup());

  it('chunks are created with correct type and content', () => {
    const { gad } = ctx;

    const goal = gad.createChunk({
      content: 'Implement retry logic with exponential backoff',
      chunkType: 'goal',
      attribution: 'user',
    });
    const constraint = gad.createChunk({
      content: 'Maximum 3 retries with 1s base delay',
      chunkType: 'constraint',
      attribution: 'user',
    });
    const fact = gad.createChunk({
      content: 'Current timeout is 5000ms',
      chunkType: 'fact',
      attribution: 'system',
    });

    expect(goal.chunkType).toBe('goal');
    expect(constraint.chunkType).toBe('constraint');
    expect(fact.chunkType).toBe('fact');

    // Content should be stored and retrievable
    expect(goal.content).toBe('Implement retry logic with exponential backoff');
    expect(gad.blobs.exists(goal.contentHash)).toBe(true);
  });

  it('chunks can be retrieved by type', () => {
    const { gad } = ctx;

    gad.createChunk({ content: 'Goal A', chunkType: 'goal' });
    gad.createChunk({ content: 'Goal B', chunkType: 'goal' });
    gad.createChunk({ content: 'Constraint A', chunkType: 'constraint' });
    gad.createChunk({ content: 'Fact A', chunkType: 'fact' });

    const goals = gad.getActiveChunks({ chunkTypes: ['goal'] });
    expect(goals.length).toBe(2);
    expect(goals.every((c) => c.chunkType === 'goal')).toBe(true);

    const constraints = gad.getActiveChunks({ chunkTypes: ['constraint'] });
    expect(constraints.length).toBe(1);

    const facts = gad.getActiveChunks({ chunkTypes: ['fact'] });
    expect(facts.length).toBe(1);
  });

  it('relations link chunks to correct blob hashes', () => {
    const { gad } = ctx;

    // Snapshot the config file to get its content hash
    const snapshot = gad.snapshotFile('src/config.ts');
    const blobHash = snapshot.contentHash;

    // Create a chunk related to the file blob
    const chunk = gad.createChunk({
      content: 'Config file has retry and timeout constants',
      chunkType: 'fact',
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    // Verify the relation exists
    const relations = gad.semantic.getRelationsFor(chunk.contentHash);
    expect(relations.length).toBe(1);
    expect(relations[0].targetType).toBe('blob');
    expect(relations[0].targetHash).toBe(blobHash);

    // Verify we can find the chunk via the relation target
    const found = gad.semantic.getChunksFor('blob', blobHash);
    expect(found.length).toBe(1);
    expect(found[0].contentHash).toBe(chunk.contentHash);
  });

  it('chunks with same content produce same hash (deduplication)', () => {
    const { gad } = ctx;

    const chunk1 = gad.createChunk({
      content: 'Identical content',
      chunkType: 'fact',
      attribution: 'session-1',
    });
    const chunk2 = gad.createChunk({
      content: 'Identical content',
      chunkType: 'fact',
      attribution: 'session-2',
    });

    // Same content = same hash
    expect(chunk1.contentHash).toBe(chunk2.contentHash);

    // But two mentions should exist
    const mentions = gad.chunks.getChunkMentions(chunk1.contentHash);
    expect(mentions.length).toBe(2);
    expect(mentions.map((m) => m.attribution)).toContain('session-1');
    expect(mentions.map((m) => m.attribution)).toContain('session-2');
  });
});
