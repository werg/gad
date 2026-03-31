import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

describe('Read-Before-Write Invariant', () => {
  let ctx: TestGad;

  beforeEach(() => {
    ctx = createTestGad({
      'src/calculator.ts': [
        'export function add(a: number, b: number): number { return a + b; }',
        'export function subtract(a: number, b: number): number { return a - b; }',
        'export function multiply(a: number, b: number): number { return a * b; }',
      ].join('\n'),
    });
  });

  afterEach(() => ctx.cleanup());

  it('reads exist before mutations in the same session', () => {
    const { gad, repoPath } = ctx;
    const session = gad.createSession({ source: 'agents_sdk' });

    // Simulate: agent reads calculator.ts
    const readHandle = gad.beginToolCall({ sessionId: session.id, toolName: 'Read' });
    const snapshot = gad.snapshotFile('src/calculator.ts');
    const content = gad.getFileContent(snapshot.contentHash)!;
    const readHash = gad.blobs.store(content);
    readHandle.recordRead({
      readType: 'file',
      filePath: 'src/calculator.ts',
      contentHash: readHash,
    });
    readHandle.complete();

    // Simulate: agent edits calculator.ts (adds divide function)
    const newContent =
      content +
      '\nexport function divide(a: number, b: number): number { if (b === 0) throw new Error("Division by zero"); return a / b; }';
    writeFileSync(join(repoPath, 'src/calculator.ts'), newContent);
    const editHandle = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Edit',
      isMutation: true,
    });
    const afterHash = gad.blobs.store(newContent);
    editHandle.recordMutation({
      filePath: 'src/calculator.ts',
      beforeHash: readHash,
      afterHash,
      mutationType: 'edit',
    });
    editHandle.complete();

    // Verify: reads exist before mutation
    const readsBefore = gad.toolCalls.getReadsBefore(session.id, editHandle.id);
    expect(readsBefore.length).toBeGreaterThan(0);
    expect(readsBefore[0].filePath).toBe('src/calculator.ts');
    expect(readsBefore[0].contentHash).toBe(readHash);
  });

  it('content hashes are valid and blobs exist for all reads and mutations', () => {
    const { gad, repoPath } = ctx;
    const session = gad.createSession({ source: 'agents_sdk' });

    // Read
    const readHandle = gad.beginToolCall({ sessionId: session.id, toolName: 'Read' });
    const snapshot = gad.snapshotFile('src/calculator.ts');
    const content = gad.getFileContent(snapshot.contentHash)!;
    const readHash = gad.blobs.store(content);
    readHandle.recordRead({
      readType: 'file',
      filePath: 'src/calculator.ts',
      contentHash: readHash,
    });
    readHandle.complete();

    // Edit
    const newContent = content + '\n// updated';
    writeFileSync(join(repoPath, 'src/calculator.ts'), newContent);
    const editHandle = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Edit',
      isMutation: true,
    });
    const afterHash = gad.blobs.store(newContent);
    editHandle.recordMutation({
      filePath: 'src/calculator.ts',
      beforeHash: readHash,
      afterHash,
      mutationType: 'edit',
    });
    editHandle.complete();

    // Verify all content hashes point to existing blobs
    const reads = gad.toolCalls.getReadsForToolCall(readHandle.id);
    for (const read of reads) {
      expect(gad.blobs.exists(read.contentHash)).toBe(true);
      expect(gad.getFileContent(read.contentHash)).not.toBeNull();
    }

    const mutations = gad.toolCalls.getMutationsForToolCall(editHandle.id);
    for (const mut of mutations) {
      if (mut.beforeHash) {
        expect(gad.blobs.exists(mut.beforeHash)).toBe(true);
      }
      if (mut.afterHash) {
        expect(gad.blobs.exists(mut.afterHash)).toBe(true);
      }
    }
  });

  it('no orphan mutations (every mutation has a valid tool call)', () => {
    const { gad, repoPath } = ctx;
    const session = gad.createSession({ source: 'agents_sdk' });

    // Record a read then a mutation
    const readHandle = gad.beginToolCall({ sessionId: session.id, toolName: 'Read' });
    const snapshot = gad.snapshotFile('src/calculator.ts');
    const content = gad.getFileContent(snapshot.contentHash)!;
    const readHash = gad.blobs.store(content);
    readHandle.recordRead({
      readType: 'file',
      filePath: 'src/calculator.ts',
      contentHash: readHash,
    });
    readHandle.complete();

    const editHandle = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Edit',
      isMutation: true,
    });
    const newContent = content + '\n// appended';
    writeFileSync(join(repoPath, 'src/calculator.ts'), newContent);
    const afterHash = gad.blobs.store(newContent);
    editHandle.recordMutation({
      filePath: 'src/calculator.ts',
      beforeHash: readHash,
      afterHash,
      mutationType: 'edit',
    });
    editHandle.complete();

    // Verify: every mutation row has a valid tool_call_id that exists
    const allMutations = gad.query<{ tool_call_id: number }>(
      'SELECT tool_call_id FROM tool_call_mutations',
    );
    expect(allMutations.length).toBeGreaterThan(0);

    for (const mut of allMutations) {
      const tc = gad.toolCalls.getToolCall(mut.tool_call_id);
      expect(tc).not.toBeNull();
      expect(tc!.sessionId).toBe(session.id);
    }
  });
});
