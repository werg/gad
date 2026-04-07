import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';

/**
 * Topical signpost retrieval for code files. Under the new model these tests
 * exercise the "what signposts point at this file?" and "what did the agent
 * read before mutating this file?" hops — the bread-and-butter traversal
 * primitives the gad-review skill relies on.
 */
describe('Topical Signpost Retrieval', () => {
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

  it('retrieves all signposts related to a file blob', () => {
    const { gad } = ctx;

    // Snapshot the file to get its content hash
    const snapshot = gad.snapshotFile('src/payment.ts');
    const blobHash = snapshot.contentHash;

    // Create two signposts pointing at the same file
    const sp1 = gad.createChunk({
      content: 'Payment processing entry point',
      topicLabel: 'payment-entry',
      attribution: 'user',
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    const sp2 = gad.createChunk({
      content: 'Stripe gateway integration is stubbed with a TODO',
      topicLabel: 'stripe-integration',
      attribution: 'agent',
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    // Verify both come back regardless of topic label
    const related = gad.getChunksFor('blob', blobHash);
    expect(related).toHaveLength(2);
    const hashes = related.map((c) => c.contentHash).sort();
    expect(hashes).toEqual([sp1.contentHash, sp2.contentHash].sort());

    // And the topic labels are preserved
    const labels = related.map((c) => c.topicLabel).sort();
    expect(labels).toEqual(['payment-entry', 'stripe-integration']);
  });

  it('retrieves reads that preceded a mutation (the assumption set)', () => {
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

    // Create a signpost pointing at the read blob (a topical note about
    // the content the agent had in view when it made the change).
    gad.createChunk({
      content: 'Stripe SDK is assumed available; integration stub is in this file',
      topicLabel: 'stripe-integration',
      attribution: 'agent',
      relations: [{ targetType: 'blob', targetHash: readHash }],
    });

    // The agent can retrieve the reads that happened before the mutation
    const readsBefore = gad.toolCalls.getReadsBefore(session.id, editHandle.id);
    expect(readsBefore).toHaveLength(1);
    expect(readsBefore[0].filePath).toBe('src/payment.ts');

    // And the topical signpost that points at the read content is findable
    const relatedSignposts = gad.getChunksFor('blob', readHash);
    expect(relatedSignposts).toHaveLength(1);
    expect(relatedSignposts[0].topicLabel).toBe('stripe-integration');
  });

  it('handles multiple signposts for the same file across sessions', () => {
    const { gad } = ctx;

    const snapshot = gad.snapshotFile('src/payment.ts');
    const blobHash = snapshot.contentHash;

    // Session 1 creates a signpost
    const session1 = gad.createSession({ source: 'agents_sdk' });
    gad.createChunk({
      content: 'Payment input validation is missing',
      topicLabel: 'payment-validation',
      attribution: 'user',
      sourceSessionId: session1.id,
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    // Session 2 creates a different signpost for the same file
    const session2 = gad.createSession({ source: 'agents_sdk' });
    gad.createChunk({
      content: 'Payment transactions need logging for audit',
      topicLabel: 'payment-logging',
      attribution: 'user',
      sourceSessionId: session2.id,
      relations: [{ targetType: 'blob', targetHash: blobHash }],
    });

    // Both signposts come back — no "active" filter in the new model
    const signposts = gad.getChunksFor('blob', blobHash);
    expect(signposts).toHaveLength(2);
    const labels = signposts.map((c) => c.topicLabel).sort();
    expect(labels).toEqual(['payment-logging', 'payment-validation']);
  });
});
