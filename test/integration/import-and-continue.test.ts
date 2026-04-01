import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTestGad } from '../helpers/test-gad.js';
import type { TestGad } from '../helpers/test-gad.js';

function createJsonlFixture(dir: string, sessionId: string): string {
  const lines = [
    JSON.stringify({
      uuid: 'msg-001',
      sessionId,
      type: 'user',
      timestamp: '2025-01-01T00:00:00Z',
      cwd: '/tmp/project',
      gitBranch: 'main',
      message: {
        role: 'user',
        content: 'Please read the config file.',
      },
    }),
    JSON.stringify({
      uuid: 'msg-002',
      parentUuid: 'msg-001',
      sessionId,
      type: 'assistant',
      timestamp: '2025-01-01T00:00:01Z',
      cwd: '/tmp/project',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will read the config file.' },
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'Read',
            input: { file_path: 'config.json' },
          },
        ],
        model: 'claude-3-opus',
        usage: { input_tokens: 100, output_tokens: 50 },
      },
    }),
    JSON.stringify({
      uuid: 'msg-003',
      parentUuid: 'msg-002',
      sessionId,
      type: 'user',
      timestamp: '2025-01-01T00:00:02Z',
      cwd: '/tmp/project',
      message: {
        role: 'user',
        content: 'Now update the version.',
      },
    }),
    JSON.stringify({
      uuid: 'msg-004',
      parentUuid: 'msg-003',
      sessionId,
      type: 'assistant',
      timestamp: '2025-01-01T00:00:03Z',
      cwd: '/tmp/project',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will update the version field.' },
          {
            type: 'tool_use',
            id: 'tool-2',
            name: 'Edit',
            input: { file_path: 'config.json', old_string: '"1.0"', new_string: '"2.0"' },
          },
        ],
        model: 'claude-3-opus',
      },
    }),
  ];

  const filePath = join(dir, 'session.jsonl');
  writeFileSync(filePath, lines.join('\n') + '\n');
  return filePath;
}

describe('Import and continue integration', () => {
  let t: TestGad;
  let fixtureTmpDir: string;

  afterEach(() => {
    t?.cleanup();
    if (fixtureTmpDir) {
      rmSync(fixtureTmpDir, { recursive: true, force: true });
    }
  });

  it('should import a JSONL session and then continue with live tracking', () => {
    t = createTestGad({
      'config.json': '{"version": "1.0"}',
    });
    const { gad, repoPath } = t;

    fixtureTmpDir = mkdtempSync(join(tmpdir(), 'gad-jsonl-'));
    const importedSessionId = 'imported-session-001';
    const jsonlPath = createJsonlFixture(fixtureTmpDir, importedSessionId);

    // Import the JSONL session
    const importedSession = gad.importSessionFromLog(jsonlPath);
    // Session ID is now a generated UUID, not the JSONL sessionId
    expect(importedSession.id).toBeDefined();
    expect(importedSession.source).toBe('claude_code');
    expect(importedSession.endedAt).not.toBeNull(); // importSession calls endSession

    // Metadata should store the original Claude Code session ID
    const meta = JSON.parse(importedSession.metadata!);
    expect(meta.claudeCodeSessionId).toBe(importedSessionId);

    // Verify imported turns
    const importedTurns = gad.sessions.getTurns(importedSession.id);
    expect(importedTurns).toHaveLength(4);

    // Verify imported tool calls (2 tool_use blocks)
    const importedToolCalls = gad.toolCalls.getToolCalls(importedSession.id);
    expect(importedToolCalls).toHaveLength(2);
    expect(importedToolCalls[0].toolName).toBe('Read');
    expect(importedToolCalls[1].toolName).toBe('Edit');

    // Now start a live session
    const liveSession = gad.createSession({ source: 'live-agent' });
    gad.recordTurn({
      sessionId: liveSession.id,
      role: 'user',
      content: 'Now add a description field.',
      turnIndex: 0,
    });

    // Live tool call
    const liveHandle = gad.beginToolCall({
      sessionId: liveSession.id,
      toolName: 'Edit',
      isMutation: true,
    });
    writeFileSync(join(repoPath, 'config.json'), '{"version": "2.0", "description": "test"}');
    const snapshot = gad.snapshotFile('config.json', {
      sessionId: liveSession.id,
      toolCallId: liveHandle.id,
    });
    liveHandle.complete('Updated config.json');

    // Verify both sessions are visible
    const allSessions = gad.sessions.getSessions();
    expect(allSessions).toHaveLength(2);
    const sessionIds = allSessions.map((s) => s.id);
    expect(sessionIds).toContain(importedSession.id);
    expect(sessionIds).toContain(liveSession.id);
  });

  it('should allow file history to span imported and live sessions', () => {
    t = createTestGad({
      'config.json': '{"version": "1.0"}',
    });
    const { gad, repoPath } = t;

    fixtureTmpDir = mkdtempSync(join(tmpdir(), 'gad-jsonl-'));
    const jsonlPath = createJsonlFixture(fixtureTmpDir, 'import-span-001');

    // Import
    gad.importSessionFromLog(jsonlPath);

    // Live: snapshot config.json
    const liveSession = gad.createSession({ source: 'live' });
    gad.snapshotFile('config.json', { sessionId: liveSession.id });

    // Modify and snapshot again
    writeFileSync(join(repoPath, 'config.json'), '{"version": "3.0"}');
    gad.snapshotFile('config.json', { sessionId: liveSession.id });

    // File history should contain versions from the live session
    const history = gad.getFileHistory('config.json');
    expect(history.length).toBeGreaterThanOrEqual(2);

    // At least one version should be from the live session
    // (the first snapshot is deduplicated since content is unchanged from baseline)
    const liveVersions = history.filter((v) => v.sessionId === liveSession.id);
    expect(liveVersions.length).toBeGreaterThanOrEqual(1);
  });

  it('should handle importing with a parentSessionId', () => {
    t = createTestGad();
    const { gad } = t;

    // Create a parent session first
    const parent = gad.createSession({ id: 'parent-session', source: 'orchestrator' });

    fixtureTmpDir = mkdtempSync(join(tmpdir(), 'gad-jsonl-'));
    const jsonlPath = createJsonlFixture(fixtureTmpDir, 'child-import-001');

    // Import with parent
    const imported = gad.importSessionFromLog(jsonlPath, {
      parentSessionId: parent.id,
    });
    expect(imported.parentSessionId).toBe('parent-session');
  });
});
