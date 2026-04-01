import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createTestGad } from '../helpers/test-gad.js';
import { Gad } from '../../src/gad.js';
import type { TestGad } from '../helpers/test-gad.js';

describe('Onboarding: Gad.init snapshotBaseline', () => {
  let t: TestGad;

  afterEach(() => {
    t?.cleanup();
  });

  it('should snapshot all tracked files when snapshotBaseline is true (default)', () => {
    t = createTestGad({
      'src/index.ts': 'export const hello = "world";',
      'src/utils.ts': 'export function add(a: number, b: number) { return a + b; }',
      'README.md': '# Test Project',
    });
    const { gad } = t;

    // Files should have been snapshotted during init
    const tracked = gad.getTrackedFiles();
    expect(tracked.length).toBeGreaterThanOrEqual(3);

    // Verify specific files are tracked
    const paths = tracked.map(f => f.path);
    expect(paths).toContain('src/index.ts');
    expect(paths).toContain('src/utils.ts');
    expect(paths).toContain('README.md');

    // Verify content is retrievable
    const indexFile = tracked.find(f => f.path === 'src/index.ts');
    expect(indexFile).toBeDefined();
    expect(indexFile!.currentHash).toBeDefined();
    const content = gad.getFileContent(indexFile!.currentHash!);
    expect(content).toBe('export const hello = "world";');
  });

  it('should not snapshot files when snapshotBaseline is false', () => {
    t = createTestGad(
      {
        'src/index.ts': 'export const hello = "world";',
        'src/utils.ts': 'export function add(a: number, b: number) { return a + b; }',
      },
      { snapshotBaseline: false },
    );
    const { gad } = t;

    // No files should have been snapshotted
    const tracked = gad.getTrackedFiles();
    expect(tracked.length).toBe(0);
  });
});

describe('Onboarding: JSONL import', () => {
  let t: TestGad;
  let tmpDir: string;

  afterEach(() => {
    t?.cleanup();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeJsonlFile(dir: string, filename: string, entries: object[]): string {
    const filePath = join(dir, filename);
    const content = entries.map(e => JSON.stringify(e)).join('\n') + '\n';
    writeFileSync(filePath, content);
    return filePath;
  }

  function makeEntry(overrides: Partial<{
    uuid: string;
    sessionId: string;
    type: string;
    timestamp: string;
    gitBranch: string;
    cwd: string;
    role: string;
    content: unknown;
    model: string;
    usage: { input_tokens?: number; output_tokens?: number };
  }> = {}): object {
    return {
      uuid: overrides.uuid ?? 'entry-1',
      sessionId: overrides.sessionId ?? 'claude-session-abc',
      type: overrides.type ?? 'assistant',
      timestamp: overrides.timestamp ?? '2025-01-15T10:00:00Z',
      gitBranch: overrides.gitBranch ?? 'main',
      cwd: overrides.cwd ?? '/tmp/project',
      message: {
        role: overrides.role ?? 'assistant',
        content: overrides.content ?? 'Hello, world!',
        model: overrides.model ?? 'claude-sonnet-4-20250514',
        usage: overrides.usage,
      },
    };
  }

  it('should generate unique session IDs (no collision)', () => {
    t = createTestGad({}, { snapshotBaseline: false });
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-jsonl-test-'));

    // Write two JSONL files with the same sessionId
    const file1 = writeJsonlFile(tmpDir, 'session1.jsonl', [
      makeEntry({ sessionId: 'shared-session-id', uuid: 'e1' }),
    ]);
    const file2 = writeJsonlFile(tmpDir, 'session2.jsonl', [
      makeEntry({ sessionId: 'shared-session-id', uuid: 'e2' }),
    ]);

    // Import both — they share the same Claude Code sessionId
    const s1 = t.gad.importSessionFromLog(file1);
    const s2 = t.gad.importSessionFromLog(file2);

    // gad session IDs must be distinct
    expect(s1.id).not.toBe(s2.id);

    // Both should store the original Claude Code session ID in metadata
    const meta1 = JSON.parse(s1.metadata!);
    const meta2 = JSON.parse(s2.metadata!);
    expect(meta1.claudeCodeSessionId).toBe('shared-session-id');
    expect(meta2.claudeCodeSessionId).toBe('shared-session-id');
  });

  it('should preserve token usage from entries', () => {
    t = createTestGad({}, { snapshotBaseline: false });
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-jsonl-test-'));

    const file = writeJsonlFile(tmpDir, 'session.jsonl', [
      makeEntry({
        role: 'user',
        content: 'Hi',
        type: 'user',
      }),
      makeEntry({
        role: 'assistant',
        content: 'Hello!',
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
    ]);

    const session = t.gad.importSessionFromLog(file);
    const turns = t.gad.sessions.getTurns(session.id);

    // The assistant turn should have token count
    const assistantTurn = turns.find(t => t.role === 'assistant');
    expect(assistantTurn).toBeDefined();
    expect(assistantTurn!.tokenCount).toBe(150); // 100 + 50
  });

  it('should match tool_result to tool_use via tool_use_id', () => {
    t = createTestGad({}, { snapshotBaseline: false });
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-jsonl-test-'));

    const file = writeJsonlFile(tmpDir, 'session.jsonl', [
      makeEntry({
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_123',
            name: 'Read',
            input: { file_path: '/tmp/foo.ts' },
          },
        ],
      }),
      makeEntry({
        role: 'user',
        type: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_123',
            content: 'file contents here',
          },
        ],
      }),
    ]);

    const session = t.gad.importSessionFromLog(file);

    // The tool call should have been completed with the result
    const toolCalls = t.gad.toolCalls.getToolCalls(session.id);
    expect(toolCalls.length).toBe(1);
    expect(toolCalls[0].toolName).toBe('Read');
    expect(toolCalls[0].completedAt).not.toBeNull();
    expect(toolCalls[0].resultSummary).toBe('file contents here');
  });

  it('should handle project directory layout with top-level JSONL files', () => {
    t = createTestGad({}, { snapshotBaseline: false });
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-project-'));

    // Create top-level JSONL files (newer format)
    writeJsonlFile(tmpDir, 'session-aaa.jsonl', [
      makeEntry({ sessionId: 'aaa', content: 'First session' }),
    ]);
    writeJsonlFile(tmpDir, 'session-bbb.jsonl', [
      makeEntry({ sessionId: 'bbb', content: 'Second session' }),
    ]);

    const sessions = t.gad.importProjectSessions(tmpDir);
    expect(sessions.length).toBe(2);

    // Each session should have a unique gad ID
    const ids = new Set(sessions.map(s => s.id));
    expect(ids.size).toBe(2);
  });

  it('should handle project directory layout with subagents', () => {
    t = createTestGad({}, { snapshotBaseline: false });
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-project-'));

    // Create top-level JSONL file for a session
    writeJsonlFile(tmpDir, 'parent-uuid.jsonl', [
      makeEntry({ sessionId: 'parent-uuid', content: 'Parent session' }),
    ]);

    // Create subagent JSONL in older directory format
    const subagentsDir = join(tmpDir, 'parent-uuid', 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    writeJsonlFile(subagentsDir, 'agent-001.jsonl', [
      makeEntry({ sessionId: 'agent-001', content: 'Subagent work' }),
    ]);

    const sessions = t.gad.importProjectSessions(tmpDir);
    expect(sessions.length).toBe(2);

    // Find the subagent session
    const parentSession = sessions.find(s => {
      const meta = JSON.parse(s.metadata!);
      return meta.claudeCodeSessionId === 'parent-uuid';
    });
    const childSession = sessions.find(s => {
      const meta = JSON.parse(s.metadata!);
      return meta.claudeCodeSessionId === 'agent-001';
    });

    expect(parentSession).toBeDefined();
    expect(childSession).toBeDefined();
    expect(childSession!.parentSessionId).toBe(parentSession!.id);
  });
});

describe('Onboarding: Git history replay', () => {
  let tmpDir: string;
  let gad: Gad;

  afterEach(() => {
    gad?.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  function setupGitRepo(): string {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-git-test-'));
    execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
    execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
    execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });
    return tmpDir;
  }

  it('should backfill file versions from git history', async () => {
    const repoPath = setupGitRepo();

    // Create initial commit with a file
    writeFileSync(join(repoPath, 'hello.ts'), 'export const v = 1;');
    execSync('git add -A && git commit -m "v1"', { cwd: repoPath, stdio: 'pipe' });

    // Create second commit modifying the file
    writeFileSync(join(repoPath, 'hello.ts'), 'export const v = 2;');
    execSync('git add -A && git commit -m "v2"', { cwd: repoPath, stdio: 'pipe' });

    // Init gad without baseline snapshot (we want to test replay only)
    gad = Gad.init(repoPath, { snapshotBaseline: false });

    // No file versions yet
    const before = gad.getFileHistory('hello.ts');
    expect(before.length).toBe(0);

    // Replay git history
    const count = await gad.replayGitHistory();
    expect(count).toBeGreaterThanOrEqual(2);

    // Now we should have file versions
    const after = gad.getFileHistory('hello.ts');
    expect(after.length).toBeGreaterThanOrEqual(2);

    // Content should be retrievable
    const hashes = after.map(v => v.contentHash);
    const contents = hashes.map(h => gad.getFileContent(h));
    expect(contents).toContain('export const v = 1;');
    expect(contents).toContain('export const v = 2;');
  });

  it('should respect limit option', async () => {
    const repoPath = setupGitRepo();

    // Create 3 commits
    writeFileSync(join(repoPath, 'a.ts'), 'v1');
    execSync('git add -A && git commit -m "c1"', { cwd: repoPath, stdio: 'pipe' });
    writeFileSync(join(repoPath, 'a.ts'), 'v2');
    execSync('git add -A && git commit -m "c2"', { cwd: repoPath, stdio: 'pipe' });
    writeFileSync(join(repoPath, 'a.ts'), 'v3');
    execSync('git add -A && git commit -m "c3"', { cwd: repoPath, stdio: 'pipe' });

    gad = Gad.init(repoPath, { snapshotBaseline: false });
    const count = await gad.replayGitHistory({ limit: 1 });

    // Only the most recent commit should be replayed
    expect(count).toBe(1);
  });
});

describe('Onboarding: Full flow', () => {
  let tmpDir: string;
  let gad: Gad;

  afterEach(() => {
    gad?.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should complete full onboarding: init -> snapshot -> import -> git replay', async () => {
    // 1. Set up a git repo with history
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-full-'));
    execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
    execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
    execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });

    // First commit
    mkdirSync(join(tmpDir, 'src'), { recursive: true });
    writeFileSync(join(tmpDir, 'src/app.ts'), 'const app = "v1";');
    execSync('git add -A && git commit -m "initial"', { cwd: tmpDir, stdio: 'pipe' });

    // Second commit
    writeFileSync(join(tmpDir, 'src/app.ts'), 'const app = "v2";');
    execSync('git add -A && git commit -m "update app"', { cwd: tmpDir, stdio: 'pipe' });

    // 2. Init gad with baseline snapshot
    gad = Gad.init(tmpDir, {
      trackPatterns: ['src/**/*.ts'],
      ignorePatterns: ['.git/**', '.gad/**', 'node_modules/**'],
    });

    // 3. Verify baseline snapshot happened
    const tracked = gad.getTrackedFiles();
    expect(tracked.length).toBeGreaterThanOrEqual(1);
    const appFile = tracked.find(f => f.path === 'src/app.ts');
    expect(appFile).toBeDefined();
    expect(gad.getFileContent(appFile!.currentHash!)).toBe('const app = "v2";');

    // 4. Import a JSONL session
    const jsonlDir = mkdtempSync(join(tmpdir(), 'gad-jsonl-'));
    const jsonlFile = join(jsonlDir, 'session.jsonl');
    const jsonlContent = [
      JSON.stringify({
        uuid: 'u1',
        sessionId: 'cc-session-1',
        type: 'user',
        timestamp: '2025-01-15T10:00:00Z',
        gitBranch: 'main',
        cwd: tmpDir,
        message: { role: 'user', content: 'Update the app' },
      }),
      JSON.stringify({
        uuid: 'u2',
        sessionId: 'cc-session-1',
        type: 'assistant',
        timestamp: '2025-01-15T10:00:05Z',
        gitBranch: 'main',
        cwd: tmpDir,
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'I will update the app.' },
            { type: 'tool_use', id: 'toolu_1', name: 'Write', input: { path: 'src/app.ts' } },
          ],
          usage: { input_tokens: 200, output_tokens: 100 },
        },
      }),
    ].join('\n') + '\n';
    writeFileSync(jsonlFile, jsonlContent);

    const importedSession = gad.importSessionFromLog(jsonlFile);
    expect(importedSession.id).toBeDefined();
    expect(importedSession.source).toBe('claude_code');

    const meta = JSON.parse(importedSession.metadata!);
    expect(meta.claudeCodeSessionId).toBe('cc-session-1');

    // 5. Replay git history
    const replayCount = await gad.replayGitHistory();
    expect(replayCount).toBeGreaterThanOrEqual(1);

    // 6. Check we have history for the app file from git
    const history = gad.getFileHistory('src/app.ts');
    // Should have at least the baseline snapshot + git history versions
    expect(history.length).toBeGreaterThanOrEqual(2);

    // Cleanup jsonl dir
    rmSync(jsonlDir, { recursive: true, force: true });
  });
});
