import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Gad } from '../../../src/gad.js';
import { DaemonServer } from '../../../src/daemon/server.js';
import { DaemonClient } from '../../../src/daemon/client.js';
import { createClaudeCodeHooks } from '../../../src/hooks/claude-code.js';

describe('Daemon CLI integration', () => {
  let tmpDir: string;
  let repoPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-cli-test-'));
    repoPath = join(tmpDir, 'repo');
    mkdirSync(repoPath, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('daemon server with hook handler', () => {
    it('should handle preToolUse and postToolUse via daemon', async () => {
      // Initialize gad in the repo
      const gad = Gad.init(repoPath);
      const gadDir = join(repoPath, '.gad');

      // Create a test file
      mkdirSync(join(repoPath, 'src'), { recursive: true });
      writeFileSync(join(repoPath, 'src', 'test.ts'), 'const x = 1;');

      const daemon = new DaemonServer(gadDir);
      const hookInstances = new Map<string, ReturnType<typeof createClaudeCodeHooks>>();

      function getHooks(sessionId: string) {
        if (!hookInstances.has(sessionId)) {
          hookInstances.set(sessionId, gad.createClaudeCodeHooks(sessionId));
        }
        return hookInstances.get(sessionId)!;
      }

      daemon.setHandler((req) => {
        try {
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
          return { ok: false, error: `Unknown method: ${(req as { method: string }).method}` };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      });

      await daemon.start();
      try {
        const client = new DaemonClient(join(gadDir, 'gad.sock'));

        // Send preToolUse
        const preResp = await client.send({
          method: 'preToolUse',
          params: {
            sessionId: 'test-session',
            toolName: 'Read',
            toolUseId: 'tu-1',
            toolInput: { file_path: join(repoPath, 'src', 'test.ts') },
            cwd: repoPath,
          },
        });
        expect(preResp.ok).toBe(true);

        // Send postToolUse
        const postResp = await client.send({
          method: 'postToolUse',
          params: {
            sessionId: 'test-session',
            toolName: 'Read',
            toolUseId: 'tu-1',
            toolInput: { file_path: join(repoPath, 'src', 'test.ts') },
            toolResponse: 'const x = 1;',
            cwd: repoPath,
          },
        });
        expect(postResp.ok).toBe(true);

        // Verify the tool call was recorded
        const toolCalls = gad.toolCalls.getToolCalls('test-session');
        expect(toolCalls).toHaveLength(1);
        expect(toolCalls[0].toolName).toBe('Read');
      } finally {
        daemon.stop();
        gad.close();
      }
    });

    it('should handle unknown methods gracefully', async () => {
      const gad = Gad.init(repoPath);
      const gadDir = join(repoPath, '.gad');
      const daemon = new DaemonServer(gadDir);

      daemon.setHandler((req) => {
        if (req.method === 'preToolUse' || req.method === 'postToolUse') {
          return { ok: true };
        }
        return { ok: false, error: `Unknown method: ${req.method}` };
      });

      await daemon.start();
      try {
        const client = new DaemonClient(join(gadDir, 'gad.sock'));

        // Ping still works (handled by server directly)
        const pingResp = await client.ping();
        expect(pingResp).toBe(true);
      } finally {
        daemon.stop();
        gad.close();
      }
    });

    it('should handle userPromptSubmit and link subsequent tool calls to the user turn', async () => {
      const gad = Gad.init(repoPath);
      const gadDir = join(repoPath, '.gad');

      mkdirSync(join(repoPath, 'src'), { recursive: true });
      writeFileSync(join(repoPath, 'src', 'test.ts'), 'const x = 1;');

      const daemon = new DaemonServer(gadDir);
      const hookInstances = new Map<string, ReturnType<typeof createClaudeCodeHooks>>();

      function getHooks(sessionId: string) {
        if (!hookInstances.has(sessionId)) {
          hookInstances.set(sessionId, gad.createClaudeCodeHooks(sessionId));
        }
        return hookInstances.get(sessionId)!;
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
          return { ok: false, error: 'unknown' };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      });

      await daemon.start();
      try {
        const client = new DaemonClient(join(gadDir, 'gad.sock'));

        // 1) User submits a prompt
        const promptResp = await client.send({
          method: 'userPromptSubmit',
          params: {
            sessionId: 'turn-link-session',
            prompt: 'read the test file',
            cwd: repoPath,
          },
        });
        expect(promptResp.ok).toBe(true);

        // 2) A tool call follows
        await client.send({
          method: 'preToolUse',
          params: {
            sessionId: 'turn-link-session',
            toolName: 'Read',
            toolUseId: 'tu-r',
            toolInput: { file_path: join(repoPath, 'src', 'test.ts') },
            cwd: repoPath,
          },
        });
        await client.send({
          method: 'postToolUse',
          params: {
            sessionId: 'turn-link-session',
            toolName: 'Read',
            toolUseId: 'tu-r',
            toolInput: { file_path: join(repoPath, 'src', 'test.ts') },
            toolResponse: 'const x = 1;',
            cwd: repoPath,
          },
        });

        // 3) Verify the turn was created and the tool call links to it
        const turns = gad.sessions.getTurns('turn-link-session');
        expect(turns).toHaveLength(1);
        expect(turns[0].role).toBe('user');
        expect(turns[0].content).toBe('read the test file');

        const toolCalls = gad.toolCalls.getToolCalls('turn-link-session');
        expect(toolCalls).toHaveLength(1);
        expect(toolCalls[0].turnId).toBe(turns[0].id);
      } finally {
        daemon.stop();
        gad.close();
      }
    });

    it('should manage multiple sessions via hookInstances map', async () => {
      const gad = Gad.init(repoPath);
      const gadDir = join(repoPath, '.gad');

      mkdirSync(join(repoPath, 'src'), { recursive: true });
      writeFileSync(join(repoPath, 'src', 'a.ts'), 'const a = 1;');
      writeFileSync(join(repoPath, 'src', 'b.ts'), 'const b = 2;');

      const daemon = new DaemonServer(gadDir);
      const hookInstances = new Map<string, ReturnType<typeof createClaudeCodeHooks>>();

      function getHooks(sessionId: string) {
        if (!hookInstances.has(sessionId)) {
          hookInstances.set(sessionId, gad.createClaudeCodeHooks(sessionId));
        }
        return hookInstances.get(sessionId)!;
      }

      daemon.setHandler((req) => {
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
        return { ok: false, error: 'unknown' };
      });

      await daemon.start();
      try {
        const client = new DaemonClient(join(gadDir, 'gad.sock'));

        // Session A reads file a.ts
        await client.send({
          method: 'preToolUse',
          params: { sessionId: 'session-a', toolName: 'Read', toolUseId: 'tu-a1', toolInput: { file_path: join(repoPath, 'src', 'a.ts') }, cwd: repoPath },
        });
        await client.send({
          method: 'postToolUse',
          params: { sessionId: 'session-a', toolName: 'Read', toolUseId: 'tu-a1', toolInput: { file_path: join(repoPath, 'src', 'a.ts') }, toolResponse: 'const a = 1;', cwd: repoPath },
        });

        // Session B reads file b.ts
        await client.send({
          method: 'preToolUse',
          params: { sessionId: 'session-b', toolName: 'Read', toolUseId: 'tu-b1', toolInput: { file_path: join(repoPath, 'src', 'b.ts') }, cwd: repoPath },
        });
        await client.send({
          method: 'postToolUse',
          params: { sessionId: 'session-b', toolName: 'Read', toolUseId: 'tu-b1', toolInput: { file_path: join(repoPath, 'src', 'b.ts') }, toolResponse: 'const b = 2;', cwd: repoPath },
        });

        // Each session should have its own tool calls
        const toolCallsA = gad.toolCalls.getToolCalls('session-a');
        const toolCallsB = gad.toolCalls.getToolCalls('session-b');
        expect(toolCallsA).toHaveLength(1);
        expect(toolCallsB).toHaveLength(1);
        expect(toolCallsA[0].toolName).toBe('Read');
        expect(toolCallsB[0].toolName).toBe('Read');
      } finally {
        daemon.stop();
        gad.close();
      }
    });
  });
});
