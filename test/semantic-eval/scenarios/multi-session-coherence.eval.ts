import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

describe('Multi-Session File Tracking Coherence', () => {
  let ctx: TestGad;

  beforeEach(() => {
    ctx = createTestGad({
      'src/utils.ts': 'export function greet(name: string): string { return `Hello ${name}`; }\n',
    });
  });

  afterEach(() => ctx.cleanup());

  it('tracks changes across multiple sessions to the same file', () => {
    const { gad, repoPath } = ctx;

    // Snapshot baseline
    const baseline = gad.snapshotFile('src/utils.ts');
    const baseContent = gad.getFileContent(baseline.contentHash)!;

    // -- Session 1: add function A --
    const session1 = gad.createSession({ source: 'claude_code' });
    const readHandle1 = gad.beginToolCall({ sessionId: session1.id, toolName: 'Read' });
    const baseHash = gad.blobs.store(baseContent);
    readHandle1.recordRead({
      readType: 'file',
      filePath: 'src/utils.ts',
      contentHash: baseHash,
    });
    readHandle1.complete();

    const contentV1 = baseContent + 'export function farewell(name: string): string { return `Goodbye ${name}`; }\n';
    writeFileSync(join(repoPath, 'src/utils.ts'), contentV1);

    const editHandle1 = gad.beginToolCall({
      sessionId: session1.id,
      toolName: 'Edit',
      isMutation: true,
    });
    const hashV1 = gad.blobs.store(contentV1);
    editHandle1.recordMutation({
      filePath: 'src/utils.ts',
      beforeHash: baseHash,
      afterHash: hashV1,
      mutationType: 'edit',
    });
    editHandle1.complete();
    gad.endSession(session1.id);

    // -- Session 2: add function B --
    const session2 = gad.createSession({ source: 'agents_sdk' });
    const readHandle2 = gad.beginToolCall({ sessionId: session2.id, toolName: 'Read' });
    readHandle2.recordRead({
      readType: 'file',
      filePath: 'src/utils.ts',
      contentHash: hashV1,
    });
    readHandle2.complete();

    const contentV2 = contentV1 + 'export function shout(msg: string): string { return msg.toUpperCase(); }\n';
    writeFileSync(join(repoPath, 'src/utils.ts'), contentV2);

    const editHandle2 = gad.beginToolCall({
      sessionId: session2.id,
      toolName: 'Edit',
      isMutation: true,
    });
    const hashV2 = gad.blobs.store(contentV2);
    editHandle2.recordMutation({
      filePath: 'src/utils.ts',
      beforeHash: hashV1,
      afterHash: hashV2,
      mutationType: 'edit',
    });
    editHandle2.complete();
    gad.endSession(session2.id);

    // Verify: both sessions are recorded
    const s1 = gad.sessions.getSession(session1.id);
    const s2 = gad.sessions.getSession(session2.id);
    expect(s1).not.toBeNull();
    expect(s2).not.toBeNull();
    expect(s1!.endedAt).not.toBeNull();
    expect(s2!.endedAt).not.toBeNull();

    // Verify: file history has versions from both sessions
    const history = gad.getFileHistory('src/utils.ts');
    // baseline + session1 edit + session2 edit = at least 3 versions
    expect(history.length).toBeGreaterThanOrEqual(3);

    const sessionIds = history.map((v) => v.sessionId).filter(Boolean);
    expect(sessionIds).toContain(session1.id);
    expect(sessionIds).toContain(session2.id);
  });

  it('content hash chain has unique hashes for each version', () => {
    const { gad, repoPath } = ctx;

    const baseline = gad.snapshotFile('src/utils.ts');
    const baseContent = gad.getFileContent(baseline.contentHash)!;

    const session = gad.createSession({ source: 'claude_code' });

    // Edit #1
    const contentA = baseContent + '// edit 1\n';
    writeFileSync(join(repoPath, 'src/utils.ts'), contentA);
    const handleA = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Edit',
      isMutation: true,
    });
    const hashA = gad.blobs.store(contentA);
    handleA.recordMutation({
      filePath: 'src/utils.ts',
      beforeHash: baseline.contentHash,
      afterHash: hashA,
      mutationType: 'edit',
    });
    handleA.complete();

    // Edit #2
    const contentB = contentA + '// edit 2\n';
    writeFileSync(join(repoPath, 'src/utils.ts'), contentB);
    const handleB = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Edit',
      isMutation: true,
    });
    const hashB = gad.blobs.store(contentB);
    handleB.recordMutation({
      filePath: 'src/utils.ts',
      beforeHash: hashA,
      afterHash: hashB,
      mutationType: 'edit',
    });
    handleB.complete();

    // Verify: all hashes in the chain are unique
    const hashes = [baseline.contentHash, hashA, hashB];
    const uniqueHashes = new Set(hashes);
    expect(uniqueHashes.size).toBe(hashes.length);

    // Verify: each blob is retrievable
    for (const h of hashes) {
      expect(gad.blobs.exists(h)).toBe(true);
    }
  });

  it('tool calls from different sessions are isolated', () => {
    const { gad } = ctx;

    const session1 = gad.createSession({ source: 'claude_code' });
    const session2 = gad.createSession({ source: 'agents_sdk' });

    // Create tool calls in each session
    const h1 = gad.beginToolCall({ sessionId: session1.id, toolName: 'Read' });
    h1.complete();
    const h2 = gad.beginToolCall({ sessionId: session1.id, toolName: 'Edit' });
    h2.complete();

    const h3 = gad.beginToolCall({ sessionId: session2.id, toolName: 'Read' });
    h3.complete();

    // Verify isolation: getToolCalls returns only calls for the given session
    const calls1 = gad.toolCalls.getToolCalls(session1.id);
    expect(calls1.length).toBe(2);
    expect(calls1.every((tc) => tc.sessionId === session1.id)).toBe(true);

    const calls2 = gad.toolCalls.getToolCalls(session2.id);
    expect(calls2.length).toBe(1);
    expect(calls2.every((tc) => tc.sessionId === session2.id)).toBe(true);
  });
});
