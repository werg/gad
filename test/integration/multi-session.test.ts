import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestGad } from '../helpers/test-gad.js';
import type { TestGad } from '../helpers/test-gad.js';

describe('Multi-session integration', () => {
  let t: TestGad;

  afterEach(() => {
    t?.cleanup();
  });

  it('should record tool calls from two sessions on the same file', () => {
    t = createTestGad({
      'shared.txt': 'original content',
    });
    const { gad, repoPath } = t;

    // Session A
    const sessionA = gad.createSession({ id: 'session-a', source: 'agent-a' });
    const v1 = gad.snapshotFile('shared.txt', { sessionId: sessionA.id });

    const handleA = gad.beginToolCall({
      sessionId: sessionA.id,
      toolName: 'Write',
      isMutation: true,
    });
    writeFileSync(join(repoPath, 'shared.txt'), 'modified by session A');
    const vA = gad.snapshotFile('shared.txt', {
      sessionId: sessionA.id,
      toolCallId: handleA.id,
    });
    handleA.recordMutation({
      filePath: 'shared.txt',
      beforeHash: v1.contentHash,
      afterHash: vA.contentHash,
      mutationType: 'edit',
      description: 'Session A edit',
    });
    handleA.complete();

    // Session B
    const sessionB = gad.createSession({ id: 'session-b', source: 'agent-b' });
    const handleB = gad.beginToolCall({
      sessionId: sessionB.id,
      toolName: 'Write',
      isMutation: true,
    });
    writeFileSync(join(repoPath, 'shared.txt'), 'modified by session B');
    const vB = gad.snapshotFile('shared.txt', {
      sessionId: sessionB.id,
      toolCallId: handleB.id,
    });
    handleB.recordMutation({
      filePath: 'shared.txt',
      beforeHash: vA.contentHash,
      afterHash: vB.contentHash,
      mutationType: 'edit',
      description: 'Session B edit',
    });
    handleB.complete();

    // Verify both sessions' tool calls are recorded
    const tcA = gad.toolCalls.getToolCalls(sessionA.id);
    expect(tcA).toHaveLength(1);
    expect(tcA[0].toolName).toBe('Write');

    const tcB = gad.toolCalls.getToolCalls(sessionB.id);
    expect(tcB).toHaveLength(1);
    expect(tcB[0].toolName).toBe('Write');

    // Verify mutations from both
    const mutsA = gad.toolCalls.getMutationsForToolCall(handleA.id);
    expect(mutsA).toHaveLength(1);
    expect(mutsA[0].description).toBe('Session A edit');

    const mutsB = gad.toolCalls.getMutationsForToolCall(handleB.id);
    expect(mutsB).toHaveLength(1);
    expect(mutsB[0].description).toBe('Session B edit');
  });

  it('should track file version history across both sessions', () => {
    t = createTestGad({
      'shared.txt': 'v0',
    });
    const { gad, repoPath } = t;

    const sessionA = gad.createSession({ id: 'sess-hist-a', source: 'a' });
    gad.snapshotFile('shared.txt', { sessionId: sessionA.id });

    writeFileSync(join(repoPath, 'shared.txt'), 'v1 by A');
    gad.snapshotFile('shared.txt', { sessionId: sessionA.id });

    const sessionB = gad.createSession({ id: 'sess-hist-b', source: 'b' });
    writeFileSync(join(repoPath, 'shared.txt'), 'v2 by B');
    gad.snapshotFile('shared.txt', { sessionId: sessionB.id });

    writeFileSync(join(repoPath, 'shared.txt'), 'v3 by B');
    gad.snapshotFile('shared.txt', { sessionId: sessionB.id });

    const history = gad.getFileHistory('shared.txt');
    // 1 baseline + 2 from session A + 2 from session B = 5
    expect(history).toHaveLength(5);

    // First is the baseline (no session), then two from A, then two from B
    expect(history[0].sessionId).toBeNull(); // baseline snapshot
    expect(history[1].sessionId).toBe('sess-hist-a');
    expect(history[2].sessionId).toBe('sess-hist-a');
    expect(history[3].sessionId).toBe('sess-hist-b');
    expect(history[4].sessionId).toBe('sess-hist-b');
  });

  it('should show latest version in tracked_files after both sessions modify', () => {
    t = createTestGad({
      'tracked.txt': 'initial',
    });
    const { gad, repoPath } = t;

    const sessionA = gad.createSession({ id: 'tf-a', source: 'a' });
    gad.snapshotFile('tracked.txt', { sessionId: sessionA.id });

    writeFileSync(join(repoPath, 'tracked.txt'), 'after A');
    const vA = gad.snapshotFile('tracked.txt', { sessionId: sessionA.id });

    const sessionB = gad.createSession({ id: 'tf-b', source: 'b' });
    writeFileSync(join(repoPath, 'tracked.txt'), 'after B');
    const vB = gad.snapshotFile('tracked.txt', { sessionId: sessionB.id });

    // tracked_files should point to the latest version (after B)
    const tracked = gad.getTrackedFile('tracked.txt');
    expect(tracked).not.toBeNull();
    expect(tracked!.currentHash).toBe(vB.contentHash);
    expect(tracked!.isDeleted).toBe(false);

    // Verify the content is correct
    const content = gad.getFileContent(tracked!.currentHash!);
    expect(content).toBe('after B');
  });

  it('should list all sessions from getSessions()', () => {
    t = createTestGad();
    const { gad } = t;

    gad.createSession({ id: 'multi-1', source: 'source-x' });
    gad.createSession({ id: 'multi-2', source: 'source-y' });
    gad.createSession({ id: 'multi-3', source: 'source-x' });

    const all = gad.sessions.getSessions();
    expect(all).toHaveLength(3);

    const bySource = gad.sessions.getSessions({ source: 'source-x' });
    expect(bySource).toHaveLength(2);
  });
});
