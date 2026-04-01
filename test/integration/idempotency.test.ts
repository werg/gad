import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createTestGad } from '../helpers/test-gad.js';
import { Gad } from '../../src/gad.js';
import type { TestGad } from '../helpers/test-gad.js';

describe('Idempotency', () => {
  describe('Gad.init()', () => {
    let tmpDir: string;
    let gad: Gad | undefined;

    afterEach(() => {
      gad?.close();
      if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    });

    it('should return a working Gad instance when called twice on the same directory', () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'gad-idem-init-'));
      execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
      execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
      execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });

      mkdirSync(join(tmpDir, 'src'), { recursive: true });
      writeFileSync(join(tmpDir, 'src/index.ts'), 'export const x = 1;');
      execSync('git add -A && git commit -m "initial"', { cwd: tmpDir, stdio: 'pipe' });

      // First init
      const gad1 = Gad.init(tmpDir);
      const tracked1 = gad1.getTrackedFiles();
      expect(tracked1.length).toBeGreaterThanOrEqual(1);

      // Create a session to verify DB works
      const session1 = gad1.createSession({ id: 'first-init-session', source: 'test' });
      gad1.close();

      // Second init — should open, not re-create
      gad = Gad.init(tmpDir);
      const tracked2 = gad.getTrackedFiles();

      // Same tracked files, no duplicates from re-snapshotting
      expect(tracked2.length).toBe(tracked1.length);

      // Session from first init should still be visible
      const sessions = gad.sessions.getSessions();
      const found = sessions.find(s => s.id === 'first-init-session');
      expect(found).toBeDefined();
      expect(found!.source).toBe('test');
    });

    it('should not create duplicate file versions when init is called twice', () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'gad-idem-init2-'));
      execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
      execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
      execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });

      writeFileSync(join(tmpDir, 'hello.ts'), 'export const hello = "world";');
      execSync('git add -A && git commit -m "initial"', { cwd: tmpDir, stdio: 'pipe' });

      const gad1 = Gad.init(tmpDir);
      const historyAfterFirst = gad1.getFileHistory('hello.ts');
      gad1.close();

      gad = Gad.init(tmpDir);
      const historyAfterSecond = gad.getFileHistory('hello.ts');

      // No duplicate versions created by second init
      expect(historyAfterSecond.length).toBe(historyAfterFirst.length);
    });
  });

  describe('snapshotFile()', () => {
    let t: TestGad;

    afterEach(() => {
      t?.cleanup();
    });

    it('should not create a duplicate version when file content is unchanged', () => {
      t = createTestGad({
        'stable.txt': 'unchanged content',
      });
      const { gad } = t;

      // Baseline was created during init
      const historyBefore = gad.getFileHistory('stable.txt');
      expect(historyBefore.length).toBe(1);

      // Snapshot the same file again — content unchanged
      const v = gad.snapshotFile('stable.txt');
      const historyAfter = gad.getFileHistory('stable.txt');

      // Should still be 1 version — no duplicate
      expect(historyAfter.length).toBe(1);
      expect(v.id).toBe(historyBefore[0].id);
      expect(v.contentHash).toBe(historyBefore[0].contentHash);
    });

    it('should create a new version when file content has changed', () => {
      t = createTestGad({
        'changing.txt': 'version 1',
      });
      const { gad, repoPath } = t;

      // Baseline exists
      const historyBefore = gad.getFileHistory('changing.txt');
      expect(historyBefore.length).toBe(1);

      // Modify the file
      writeFileSync(join(repoPath, 'changing.txt'), 'version 2');
      const v = gad.snapshotFile('changing.txt');

      const historyAfter = gad.getFileHistory('changing.txt');
      expect(historyAfter.length).toBe(2);
      expect(v.contentHash).not.toBe(historyBefore[0].contentHash);
    });

    it('should deduplicate across multiple rapid snapshots of unchanged file', () => {
      t = createTestGad({
        'rapid.txt': 'same content every time',
      });
      const { gad } = t;

      // Snapshot 10 times without changing the file
      for (let i = 0; i < 10; i++) {
        gad.snapshotFile('rapid.txt');
      }

      const history = gad.getFileHistory('rapid.txt');
      // Only 1 version: the baseline. All 10 re-snapshots were deduplicated.
      expect(history.length).toBe(1);
    });
  });

  describe('JSONL import', () => {
    let t: TestGad;
    let jsonlDir: string;

    afterEach(() => {
      t?.cleanup();
      if (jsonlDir) rmSync(jsonlDir, { recursive: true, force: true });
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
        },
      };
    }

    it('should return existing session when importing the same JSONL file twice', () => {
      t = createTestGad({}, { snapshotBaseline: false });
      jsonlDir = mkdtempSync(join(tmpdir(), 'gad-idem-jsonl-'));

      const filePath = writeJsonlFile(jsonlDir, 'session.jsonl', [
        makeEntry({ uuid: 'e1', content: 'First message' }),
        makeEntry({ uuid: 'e2', content: 'Second message' }),
      ]);

      // First import
      const session1 = t.gad.importSessionFromLog(filePath);
      expect(session1.id).toBeDefined();

      // Second import — should return the same session
      const session2 = t.gad.importSessionFromLog(filePath);
      expect(session2.id).toBe(session1.id);

      // Only one session should exist
      const allSessions = t.gad.sessions.getSessions();
      const importedSessions = allSessions.filter(s => {
        try {
          const meta = s.metadata ? JSON.parse(s.metadata) : {};
          return meta.importedFrom === filePath;
        } catch { return false; }
      });
      expect(importedSessions.length).toBe(1);
    });

    it('should import different JSONL files as separate sessions', () => {
      t = createTestGad({}, { snapshotBaseline: false });
      jsonlDir = mkdtempSync(join(tmpdir(), 'gad-idem-jsonl2-'));

      const file1 = writeJsonlFile(jsonlDir, 'session1.jsonl', [
        makeEntry({ uuid: 'e1', content: 'Session 1' }),
      ]);
      const file2 = writeJsonlFile(jsonlDir, 'session2.jsonl', [
        makeEntry({ uuid: 'e2', content: 'Session 2' }),
      ]);

      const s1 = t.gad.importSessionFromLog(file1);
      const s2 = t.gad.importSessionFromLog(file2);

      expect(s1.id).not.toBe(s2.id);
    });

    it('should deduplicate when importProjectSessions is called twice', () => {
      t = createTestGad({}, { snapshotBaseline: false });
      jsonlDir = mkdtempSync(join(tmpdir(), 'gad-idem-project-'));

      writeJsonlFile(jsonlDir, 'aaa.jsonl', [
        makeEntry({ sessionId: 'aaa', content: 'Session A' }),
      ]);
      writeJsonlFile(jsonlDir, 'bbb.jsonl', [
        makeEntry({ sessionId: 'bbb', content: 'Session B' }),
      ]);

      // First import
      const sessions1 = t.gad.importProjectSessions(jsonlDir);
      expect(sessions1.length).toBe(2);

      // Second import — should return existing sessions, not create duplicates
      const sessions2 = t.gad.importProjectSessions(jsonlDir);
      expect(sessions2.length).toBe(2);

      // Total sessions should still be 2
      const allSessions = t.gad.sessions.getSessions();
      expect(allSessions.length).toBe(2);
    });
  });

  describe('Git history replay', () => {
    let tmpDir: string;
    let gad: Gad;

    afterEach(() => {
      gad?.close();
      if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    });

    function setupGitRepo(): string {
      tmpDir = mkdtempSync(join(tmpdir(), 'gad-idem-git-'));
      execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
      execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
      execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });
      return tmpDir;
    }

    it('should not create duplicate versions when replayed twice', async () => {
      const repoPath = setupGitRepo();

      writeFileSync(join(repoPath, 'app.ts'), 'const v = 1;');
      execSync('git add -A && git commit -m "v1"', { cwd: repoPath, stdio: 'pipe' });

      writeFileSync(join(repoPath, 'app.ts'), 'const v = 2;');
      execSync('git add -A && git commit -m "v2"', { cwd: repoPath, stdio: 'pipe' });

      gad = Gad.init(repoPath, { snapshotBaseline: false });

      // First replay
      const count1 = await gad.replayGitHistory();
      expect(count1).toBeGreaterThanOrEqual(2);

      const historyAfterFirst = gad.getFileHistory('app.ts');

      // Second replay — should skip existing versions
      const count2 = await gad.replayGitHistory();
      expect(count2).toBe(0);

      const historyAfterSecond = gad.getFileHistory('app.ts');
      expect(historyAfterSecond.length).toBe(historyAfterFirst.length);
    });
  });

  describe('Full onboard()', () => {
    let tmpDir: string;
    let gad: Gad;

    afterEach(() => {
      gad?.close();
      if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    });

    it('should produce stable counts when called twice', async () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'gad-idem-onboard-'));
      execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
      execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
      execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });

      mkdirSync(join(tmpDir, 'src'), { recursive: true });
      writeFileSync(join(tmpDir, 'src/main.ts'), 'const x = 1;');
      execSync('git add -A && git commit -m "initial"', { cwd: tmpDir, stdio: 'pipe' });

      writeFileSync(join(tmpDir, 'src/main.ts'), 'const x = 2;');
      execSync('git add -A && git commit -m "update"', { cwd: tmpDir, stdio: 'pipe' });

      gad = Gad.init(tmpDir);

      // First onboard
      const result1 = await gad.onboard({
        importSessions: false, // no Claude Code sessions in test environment
        bootstrap: false,
      });
      expect(result1.filesTracked).toBeGreaterThanOrEqual(1);
      expect(result1.gitVersionsBackfilled).toBeGreaterThanOrEqual(1);

      // Second onboard — counts should be stable (no new versions backfilled)
      const result2 = await gad.onboard({
        importSessions: false,
        bootstrap: false,
      });
      expect(result2.filesTracked).toBe(result1.filesTracked);
      expect(result2.gitVersionsBackfilled).toBe(0);
    });
  });
});
