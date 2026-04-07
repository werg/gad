import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Gad } from '../../../src/gad.js';
import { DaemonServer } from '../../../src/daemon/server.js';
import { DaemonClient } from '../../../src/daemon/client.js';
import { createTestRepo } from '../../helpers/test-repo.js';
import type { TestRepo } from '../../helpers/test-repo.js';

describe('Daemon hook integration (stdin → socket → daemon → stdout)', () => {
  let repo: TestRepo;
  let gad: Gad;
  let daemon: DaemonServer;

  beforeEach(() => {
    repo = createTestRepo({
      'test.ts': 'export const x = 1;',
    });

    gad = Gad.init(repo.path, { snapshotBaseline: true });

    const gadDir = join(repo.path, '.gad');
    daemon = new DaemonServer(gadDir);
    const hookInstances = new Map<string, ReturnType<Gad['createClaudeCodeHooks']>>();
    function getHooks(sid: string) {
      if (!hookInstances.has(sid)) {
        hookInstances.set(sid, gad.createClaudeCodeHooks(sid));
      }
      return hookInstances.get(sid)!;
    }
    daemon.setHandler((req) => {
      try {
        if (req.method === 'userPromptSubmit') {
          const { sessionId, prompt, timestamp } = req.params;
          getHooks(sessionId).userPromptSubmit(prompt, timestamp);
          return { ok: true };
        }
        if (req.method === 'preToolUse') {
          const { sessionId, toolName, toolUseId, toolInput } = req.params;
          getHooks(sessionId).preToolUse(toolName, toolInput, toolUseId);
          return { ok: true };
        }
        if (req.method === 'postToolUse') {
          const { sessionId, toolName, toolUseId, toolInput, toolResponse } = req.params;
          getHooks(sessionId).postToolUse(toolName, toolInput, toolResponse, toolUseId);
          return { ok: true };
        }
        return { ok: false, error: 'unknown method' };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    });
  });

  afterEach(() => {
    try { daemon.stop(); } catch { /* ignore */ }
    try { gad.close(); } catch { /* ignore */ }
    repo.cleanup();
  });

  it('should handle a full PreToolUse → PostToolUse cycle via the daemon socket', async () => {
    await daemon.start();

    const sockPath = join(repo.path, '.gad', 'gad.sock');
    expect(existsSync(sockPath)).toBe(true);

    // Send PreToolUse via DaemonClient (simulating what gad-daemon hook does)
    const client = new DaemonClient(sockPath);

    const preResponse = await client.send({
      method: 'preToolUse',
      params: {
        sessionId: 'test-session',
        toolName: 'Read',
        toolUseId: 'tool-1',
        toolInput: { file_path: join(repo.path, 'test.ts') },
        cwd: repo.path,
      },
    });
    expect(preResponse.ok).toBe(true);

    const postResponse = await client.send({
      method: 'postToolUse',
      params: {
        sessionId: 'test-session',
        toolName: 'Read',
        toolUseId: 'tool-1',
        toolInput: { file_path: join(repo.path, 'test.ts') },
        toolResponse: 'export const x = 1;',
        cwd: repo.path,
      },
    });
    expect(postResponse.ok).toBe(true);

    // Verify gad recorded the tool call
    const sessions = gad.sessions.getSessions();
    expect(sessions.length).toBeGreaterThanOrEqual(1);

    const session = sessions.find(s => s.id === 'test-session');
    expect(session).toBeDefined();

    const toolCalls = gad.toolCalls.getToolCalls(session!.id);
    expect(toolCalls.length).toBeGreaterThanOrEqual(1);
    expect(toolCalls[0].toolName).toBe('Read');
  });

  it('should handle Edit PreToolUse → modify file → PostToolUse and track mutation', async () => {
    await daemon.start();

    const client = new DaemonClient(join(repo.path, '.gad', 'gad.sock'));

    // Pre: snapshot before state
    const preResponse = await client.send({
      method: 'preToolUse',
      params: {
        sessionId: 'edit-session',
        toolName: 'Edit',
        toolUseId: 'edit-1',
        toolInput: { file_path: join(repo.path, 'test.ts'), old_string: 'const x = 1', new_string: 'const x = 42' },
        cwd: repo.path,
      },
    });
    expect(preResponse.ok).toBe(true);

    // Simulate the actual edit
    writeFileSync(join(repo.path, 'test.ts'), 'export const x = 42;');

    // Post: record mutation
    const postResponse = await client.send({
      method: 'postToolUse',
      params: {
        sessionId: 'edit-session',
        toolName: 'Edit',
        toolUseId: 'edit-1',
        toolInput: { file_path: join(repo.path, 'test.ts'), old_string: 'const x = 1', new_string: 'const x = 42' },
        toolResponse: 'File edited successfully',
        cwd: repo.path,
      },
    });
    expect(postResponse.ok).toBe(true);

    // Verify mutation recorded
    const toolCalls = gad.toolCalls.getToolCalls('edit-session');
    const editCall = toolCalls.find(tc => tc.toolName === 'Edit');
    expect(editCall).toBeDefined();

    const mutations = gad.toolCalls.getMutationsForToolCall(editCall!.id);
    expect(mutations.length).toBeGreaterThanOrEqual(1);
  });

  it('should handle multiple sessions concurrently via the same daemon', async () => {
    await daemon.start();

    const client = new DaemonClient(join(repo.path, '.gad', 'gad.sock'));

    // Session A reads a file
    await client.send({
      method: 'preToolUse',
      params: {
        sessionId: 'session-a',
        toolName: 'Read',
        toolUseId: 'a-tool-1',
        toolInput: { file_path: join(repo.path, 'test.ts') },
        cwd: repo.path,
      },
    });
    await client.send({
      method: 'postToolUse',
      params: {
        sessionId: 'session-a',
        toolName: 'Read',
        toolUseId: 'a-tool-1',
        toolInput: { file_path: join(repo.path, 'test.ts') },
        toolResponse: 'export const x = 1;',
        cwd: repo.path,
      },
    });

    // Session B reads the same file
    await client.send({
      method: 'preToolUse',
      params: {
        sessionId: 'session-b',
        toolName: 'Read',
        toolUseId: 'b-tool-1',
        toolInput: { file_path: join(repo.path, 'test.ts') },
        cwd: repo.path,
      },
    });
    await client.send({
      method: 'postToolUse',
      params: {
        sessionId: 'session-b',
        toolName: 'Read',
        toolUseId: 'b-tool-1',
        toolInput: { file_path: join(repo.path, 'test.ts') },
        toolResponse: 'export const x = 1;',
        cwd: repo.path,
      },
    });

    // Verify both sessions exist
    const sessions = gad.sessions.getSessions();
    const sessionA = sessions.find(s => s.id === 'session-a');
    const sessionB = sessions.find(s => s.id === 'session-b');
    expect(sessionA).toBeDefined();
    expect(sessionB).toBeDefined();

    // Each session should have its own tool call
    const callsA = gad.toolCalls.getToolCalls('session-a');
    const callsB = gad.toolCalls.getToolCalls('session-b');
    expect(callsA.length).toBeGreaterThanOrEqual(1);
    expect(callsB.length).toBeGreaterThanOrEqual(1);
  });
});
