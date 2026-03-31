import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';

describe('Goal and Assumption Retrieval', () => {
  let ctx: TestGad;

  beforeEach(() => {
    ctx = createTestGad({
      'src/payment.ts': [
        'export function processPayment(amount: number): boolean {',
        '  if (amount <= 0) return false;',
        '  // TODO: integrate with payment gateway',
        '  return true;',
        '}',
      ].join('\n'),
    });
  });

  afterEach(() => ctx.cleanup());

  it('should retrieve goal chunks related to a file blob', () => {
    const { gad } = ctx;

    // Snapshot the file to get its content hash
    const snapshot = gad.snapshotFile('src/payment.ts');
    const blobHash = snapshot.contentHash;

    // Create goal and assumption chunks related to this file
    const goal = gad.createChunk({
      content: 'Integrate Stripe payment gateway for processing payments',
      chunkType: 'goal',
      attribution: 'user',
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    const assumption = gad.createChunk({
      content: 'Payment amounts are always in USD cents',
      chunkType: 'assumption',
      attribution: 'agent',
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    // Verify getChunksFor returns the related chunks
    const relatedChunks = gad.getChunksFor('blob', blobHash);
    expect(relatedChunks.length).toBe(2);
    const types = relatedChunks.map((c) => c.chunkType);
    expect(types).toContain('goal');
    expect(types).toContain('assumption');
  });

  it('should retrieve assumptions via getReadsBefore for a mutation', () => {
    const { gad, repoPath } = ctx;
    const session = gad.createSession({ source: 'agents_sdk' });

    // Read payment.ts
    const readHandle = gad.beginToolCall({ sessionId: session.id, toolName: 'Read' });
    const snapshot = gad.snapshotFile('src/payment.ts');
    const content = gad.getFileContent(snapshot.contentHash)!;
    const readHash = gad.blobs.store(content);
    readHandle.recordRead({
      readType: 'file',
      filePath: 'src/payment.ts',
      contentHash: readHash,
    });
    readHandle.complete();

    // Edit payment.ts
    const newContent = content.replace(
      '// TODO: integrate with payment gateway',
      'return stripe.charge(amount);',
    );
    writeFileSync(join(repoPath, 'src/payment.ts'), newContent);
    const editHandle = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Edit',
      isMutation: true,
    });
    const afterHash = gad.blobs.store(newContent);
    editHandle.recordMutation({
      filePath: 'src/payment.ts',
      beforeHash: readHash,
      afterHash,
      mutationType: 'edit',
    });
    editHandle.complete();

    // Create an assumption chunk related to the read blob
    gad.createChunk({
      content: 'The stripe SDK is already installed and configured',
      chunkType: 'assumption',
      attribution: 'agent',
      relations: [{ targetType: 'blob', targetHash: readHash }],
    });

    // Verify reads exist before the mutation
    const readsBefore = gad.toolCalls.getReadsBefore(session.id, editHandle.id);
    expect(readsBefore.length).toBe(1);
    expect(readsBefore[0].filePath).toBe('src/payment.ts');

    // Verify the assumption can be found via the read's content hash
    const relatedChunks = gad.getChunksFor('blob', readHash);
    expect(relatedChunks.length).toBe(1);
    expect(relatedChunks[0].chunkType).toBe('assumption');
  });

  it('should handle multiple goals for same file across sessions', () => {
    const { gad } = ctx;

    const snapshot = gad.snapshotFile('src/payment.ts');
    const blobHash = snapshot.contentHash;

    // Session 1 creates a goal
    const session1 = gad.createSession({ source: 'agents_sdk' });
    gad.createChunk({
      content: 'Add input validation for payment amounts',
      chunkType: 'goal',
      attribution: 'user',
      sourceSessionId: session1.id,
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    // Session 2 creates a different goal for the same file
    const session2 = gad.createSession({ source: 'agents_sdk' });
    gad.createChunk({
      content: 'Add logging for payment transactions',
      chunkType: 'goal',
      attribution: 'user',
      sourceSessionId: session2.id,
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    const goals = gad.getChunksFor('blob', blobHash, { chunkTypes: ['goal'] });
    expect(goals.length).toBe(2);
  });
});
