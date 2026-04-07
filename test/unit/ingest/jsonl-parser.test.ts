import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../../../src/db/database.js';
import { BlobStore } from '../../../src/cas/blob-store.js';
import { MigrationRunner } from '../../../src/db/migrations.js';
import { migration001Initial } from '../../../src/db/migrations/001-initial.js';
import { SessionTracker } from '../../../src/tracking/session-tracker.js';
import { ToolCallTracker } from '../../../src/tracking/tool-call-tracker.js';
import { JsonlParser } from '../../../src/ingest/jsonl-parser.js';

describe('JsonlParser', () => {
  let tmpDir: string;
  let db: Database;
  let blobs: BlobStore;
  let sessionTracker: SessionTracker;
  let toolCallTracker: ToolCallTracker;
  let parser: JsonlParser;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-jsonl-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    blobs = new BlobStore(join(tmpDir, 'blobs'));
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    sessionTracker = new SessionTracker(db);
    toolCallTracker = new ToolCallTracker(db, blobs);
    parser = new JsonlParser(sessionTracker, toolCallTracker, blobs, db);
  });

  afterEach(() => {
    try {
      db.close();
    } catch { /* already closed */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function createJsonlFile(entries: unknown[]): string {
    const filePath = join(tmpDir, 'session.jsonl');
    const content = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    writeFileSync(filePath, content);
    return filePath;
  }

  function makeEntry(overrides: Record<string, unknown> = {}) {
    return {
      uuid: 'uuid-' + Math.random().toString(36).slice(2),
      sessionId: 'session-abc',
      type: 'assistant',
      timestamp: '2025-01-15T10:00:00Z',
      cwd: '/home/user/project',
      gitBranch: 'main',
      message: {
        role: 'assistant',
        content: 'Hello!',
      },
      ...overrides,
    };
  }

  describe('parseFile', () => {
    it('should extract entries from a JSONL file', () => {
      const filePath = createJsonlFile([
        makeEntry({ uuid: 'u1' }),
        makeEntry({ uuid: 'u2' }),
        makeEntry({ uuid: 'u3' }),
      ]);

      const entries = parser.parseFile(filePath);
      expect(entries).toHaveLength(3);
      expect(entries[0].uuid).toBe('u1');
      expect(entries[1].uuid).toBe('u2');
      expect(entries[2].uuid).toBe('u3');
    });

    it('should skip malformed lines', () => {
      const filePath = join(tmpDir, 'malformed.jsonl');
      const content = [
        JSON.stringify(makeEntry({ uuid: 'valid-1' })),
        'this is not valid json {{{',
        JSON.stringify(makeEntry({ uuid: 'valid-2' })),
        '',
        'also broken',
      ].join('\n');
      writeFileSync(filePath, content);

      const entries = parser.parseFile(filePath);
      expect(entries).toHaveLength(2);
      expect(entries[0].uuid).toBe('valid-1');
      expect(entries[1].uuid).toBe('valid-2');
    });

    it('should handle empty file', () => {
      const filePath = join(tmpDir, 'empty.jsonl');
      writeFileSync(filePath, '');
      const entries = parser.parseFile(filePath);
      expect(entries).toHaveLength(0);
    });
  });

  describe('importSession', () => {
    it('should create a session with turns', () => {
      const filePath = createJsonlFile([
        makeEntry({
          uuid: 'u1',
          type: 'user',
          message: { role: 'user', content: 'Help me write a function' },
        }),
        makeEntry({
          uuid: 'u2',
          type: 'assistant',
          message: {
            role: 'assistant',
            content: 'Here is a function for you',
            usage: { output_tokens: 50 },
          },
        }),
      ]);

      const session = parser.importSession(filePath);
      // Session ID is now a generated UUID, not the JSONL sessionId
      expect(session.id).toBeDefined();
      expect(session.id).not.toBe('session-abc');
      expect(session.source).toBe('claude_code');
      expect(session.projectPath).toBe('/home/user/project');
      expect(session.gitBranch).toBe('main');
      expect(session.endedAt).not.toBeNull();

      // Check metadata preserves original Claude Code session ID
      const meta = JSON.parse(session.metadata!);
      expect(meta.importedFrom).toBe(filePath);
      expect(meta.claudeCodeSessionId).toBe('session-abc');

      // Check turns
      const turns = sessionTracker.getTurns(session.id);
      expect(turns).toHaveLength(2);
      expect(turns[0].role).toBe('user');
      expect(turns[0].content).toBe('Help me write a function');
      expect(turns[0].turnIndex).toBe(0);
      expect(turns[1].role).toBe('assistant');
      expect(turns[1].content).toBe('Here is a function for you');
      expect(turns[1].turnIndex).toBe(1);
      expect(turns[1].tokenCount).toBe(50);
    });

    it('should extract tool calls from content blocks', () => {
      const filePath = createJsonlFile([
        makeEntry({
          uuid: 'u1',
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Let me read the file.' },
              {
                type: 'tool_use',
                id: 'toolu_123',
                name: 'Read',
                input: { file_path: '/tmp/foo.ts' },
              },
            ],
          },
        }),
      ]);

      const session = parser.importSession(filePath);

      const toolCalls = toolCallTracker.getToolCalls(session.id);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Read');
      expect(toolCalls[0].completedAt).not.toBeNull();

      const params = JSON.parse(toolCalls[0].parameters!);
      expect(params.file_path).toBe('/tmp/foo.ts');
    });

    it('should throw on empty file', () => {
      const filePath = join(tmpDir, 'empty.jsonl');
      writeFileSync(filePath, '');

      expect(() => parser.importSession(filePath)).toThrow('No valid entries');
    });

    it('should accept parentSessionId option', () => {
      // Create a parent session first
      const parent = sessionTracker.createSession({
        id: 'parent-session',
        source: 'claude_code',
      });

      const filePath = createJsonlFile([
        makeEntry({ uuid: 'u1' }),
      ]);

      const session = parser.importSession(filePath, { parentSessionId: parent.id });
      expect(session.parentSessionId).toBe('parent-session');
    });

    it('should match tool_result to tool_use and preserve result summary', () => {
      const filePath = createJsonlFile([
        makeEntry({
          uuid: 'u1',
          type: 'assistant',
          timestamp: '2025-01-15T10:00:00Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_read1',
                name: 'Read',
                input: { file_path: '/tmp/foo.ts' },
              },
            ],
          },
        }),
        makeEntry({
          uuid: 'u2',
          type: 'user',
          timestamp: '2025-01-15T10:00:01Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_read1',
                content: 'export const x = 1;',
              },
            ],
          },
        }),
      ]);

      const session = parser.importSession(filePath);
      const toolCalls = toolCallTracker.getToolCalls(session.id);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolName).toBe('Read');
      expect(toolCalls[0].resultSummary).toBe('export const x = 1;');
      expect(toolCalls[0].completedAt).not.toBeNull();

      // Tool call should be linked to the assistant turn that emitted it,
      // not the user turn that delivered the tool_result.
      const turns = sessionTracker.getTurns(session.id);
      const assistantTurn = turns.find((t) => t.role === 'assistant');
      expect(assistantTurn).toBeDefined();
      expect(toolCalls[0].turnId).toBe(assistantTurn!.id);
    });

    it('should link multiple tool_use blocks in one assistant message to the same turn', () => {
      const filePath = createJsonlFile([
        makeEntry({
          uuid: 'u1',
          type: 'user',
          message: { role: 'user', content: 'Find and edit foo' },
        }),
        makeEntry({
          uuid: 'u2',
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'toolu_a', name: 'Grep', input: { pattern: 'foo' } },
              { type: 'tool_use', id: 'toolu_b', name: 'Edit', input: { file_path: '/tmp/x.ts', old_string: 'a', new_string: 'b' } },
            ],
          },
        }),
      ]);

      const session = parser.importSession(filePath);
      const toolCalls = toolCallTracker.getToolCalls(session.id);
      expect(toolCalls).toHaveLength(2);

      const turns = sessionTracker.getTurns(session.id);
      const assistantTurn = turns.find((t) => t.role === 'assistant')!;
      expect(toolCalls[0].turnId).toBe(assistantTurn.id);
      expect(toolCalls[1].turnId).toBe(assistantTurn.id);
    });

    it('should preserve timestamps from JSONL entries', () => {
      const filePath = createJsonlFile([
        makeEntry({
          uuid: 'u1',
          type: 'assistant',
          timestamp: '2025-06-15T14:30:00Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_t1',
                name: 'Bash',
                input: { command: 'ls' },
              },
            ],
          },
        }),
        makeEntry({
          uuid: 'u2',
          type: 'user',
          timestamp: '2025-06-15T14:30:05Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_t1',
                content: 'file1.ts\nfile2.ts',
              },
            ],
          },
        }),
      ]);

      const session = parser.importSession(filePath);
      const toolCalls = toolCallTracker.getToolCalls(session.id);
      expect(toolCalls).toHaveLength(1);
      // startedAt should match the JSONL entry timestamp, not wall clock
      expect(toolCalls[0].startedAt).toBe('2025-06-15T14:30:00Z');
      expect(toolCalls[0].completedAt).toBe('2025-06-15T14:30:05Z');
    });

    it('should handle content blocks with mixed types', () => {
      const filePath = createJsonlFile([
        makeEntry({
          uuid: 'u1',
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Let me check.' },
              {
                type: 'tool_use',
                id: 'toolu_a',
                name: 'Grep',
                input: { pattern: 'function' },
              },
              { type: 'text', text: 'Found it.' },
              {
                type: 'tool_use',
                id: 'toolu_b',
                name: 'Edit',
                input: { file_path: '/tmp/bar.ts', old_string: 'a', new_string: 'b' },
              },
            ],
          },
        }),
      ]);

      const session = parser.importSession(filePath);
      const toolCalls = toolCallTracker.getToolCalls(session.id);
      expect(toolCalls).toHaveLength(2);
      expect(toolCalls[0].toolName).toBe('Grep');
      expect(toolCalls[1].toolName).toBe('Edit');
    });
  });
});
