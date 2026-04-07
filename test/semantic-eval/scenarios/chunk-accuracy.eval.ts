import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';

describe('Topical Signpost Accuracy', () => {
  let ctx: TestGad;

  beforeEach(() => {
    ctx = createTestGad({
      'src/config.ts': 'export const MAX_RETRIES = 3;\nexport const TIMEOUT = 5000;\n',
    });
  });

  afterEach(() => ctx.cleanup());

  it('signposts are created with topic label and content', () => {
    const { gad } = ctx;

    const sp1 = gad.createChunk({
      content: 'Retry policy and timeout configuration for outbound requests',
      topicLabel: 'retry-policy',
      attribution: 'user',
    });

    expect(sp1.topicLabel).toBe('retry-policy');
    expect(sp1.content).toBe(
      'Retry policy and timeout configuration for outbound requests',
    );
    // Content is stored in the CAS
    expect(gad.blobs.exists(sp1.contentHash)).toBe(true);
  });

  it('signposts without a topic label default to null', () => {
    const { gad } = ctx;
    const sp = gad.createChunk({ content: 'Unlabeled signpost' });
    expect(sp.topicLabel).toBeNull();
  });

  it('listChunks returns every signpost without filtering by any taxonomy', () => {
    const { gad } = ctx;

    gad.createChunk({ content: 'One', topicLabel: 'topic-a' });
    gad.createChunk({ content: 'Two', topicLabel: 'topic-a' });
    gad.createChunk({ content: 'Three', topicLabel: 'topic-b' });
    gad.createChunk({ content: 'Four' });

    const all = gad.listChunks();
    expect(all).toHaveLength(4);
    // Topic labels are preserved but not used for filtering.
    const labels = all.map((c) => c.topicLabel).sort();
    expect(labels).toEqual([null, 'topic-a', 'topic-a', 'topic-b']);
  });

  it('relations link signposts to file blob hashes', () => {
    const { gad } = ctx;

    // Snapshot the config file to get its content hash
    const snapshot = gad.snapshotFile('src/config.ts');
    const blobHash = snapshot.contentHash;

    // Create a signpost related to the file blob
    const sp = gad.createChunk({
      content: 'Config file defines retry and timeout constants',
      topicLabel: 'config-constants',
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    // Verify the relation exists
    const relations = gad.semantic.getRelationsFor(sp.contentHash);
    expect(relations).toHaveLength(1);
    expect(relations[0].targetType).toBe('blob');
    expect(relations[0].targetHash).toBe(blobHash);

    // Verify we can find the signpost via the relation target
    const found = gad.semantic.getChunksFor('blob', blobHash);
    expect(found).toHaveLength(1);
    expect(found[0].contentHash).toBe(sp.contentHash);
  });

  it('signposts with same content dedupe by hash but preserve multiple mentions', () => {
    const { gad } = ctx;

    const sp1 = gad.createChunk({
      content: 'Identical signpost content',
      topicLabel: 'dup',
      attribution: 'session-1',
    });
    const sp2 = gad.createChunk({
      content: 'Identical signpost content',
      topicLabel: 'dup',
      attribution: 'session-2',
    });

    // Same content = same hash (content-addressed)
    expect(sp1.contentHash).toBe(sp2.contentHash);

    // But two mentions should exist
    const mentions = gad.chunks.getChunkMentions(sp1.contentHash);
    expect(mentions).toHaveLength(2);
    const attrs = mentions.map((m) => m.attribution).sort();
    expect(attrs).toEqual(['session-1', 'session-2']);
  });
});
