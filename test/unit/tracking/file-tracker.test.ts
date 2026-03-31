import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';
import { Database } from '../../../src/db/database.js';
import { MigrationRunner } from '../../../src/db/migrations.js';
import { migration001Initial } from '../../../src/db/migrations/001-initial.js';
import { BlobStore } from '../../../src/cas/blob-store.js';
import { FileTracker } from '../../../src/tracking/file-tracker.js';

describe('FileTracker', () => {
  let tmpDir: string;
  let repoDir: string;
  let db: Database;
  let blobs: BlobStore;
  let tracker: FileTracker;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-tracker-test-'));
    repoDir = join(tmpDir, 'repo');
    mkdirSync(repoDir, { recursive: true });

    // Initialize a git repo
    execSync('git init', { cwd: repoDir, stdio: 'pipe' });
    execSync('git config user.email "test@test.com"', {
      cwd: repoDir,
      stdio: 'pipe',
    });
    execSync('git config user.name "Test"', {
      cwd: repoDir,
      stdio: 'pipe',
    });
    execSync('git commit --allow-empty -m "initial"', {
      cwd: repoDir,
      stdio: 'pipe',
    });

    // Create database and run migrations
    const dbPath = join(tmpDir, 'test.db');
    db = new Database(dbPath);
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    // Create blob store
    blobs = new BlobStore(join(tmpDir, 'blobs'));

    // Create tracker
    tracker = new FileTracker(db, blobs, repoDir);
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('snapshotFile', () => {
    it('should create a blob, file version, and tracked file', () => {
      // Write a test file
      writeFileSync(join(repoDir, 'hello.txt'), 'hello world');

      const version = tracker.snapshotFile('hello.txt');

      // Check the returned FileVersion
      expect(version.id).toBeGreaterThan(0);
      expect(version.path).toBe('hello.txt');
      expect(version.contentHash).toBeTruthy();
      expect(version.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(version.gitBranch).toBeTruthy();
      expect(version.recordedAt).toBeTruthy();

      // Check the blob exists in blob store
      const content = blobs.retrieveString(version.contentHash);
      expect(content).toBe('hello world');

      // Check the blob is registered in the DB
      const blobRows = db.query<{ hash: string; size: number }>(
        'SELECT hash, size FROM blobs WHERE hash = ?',
        [version.contentHash],
      );
      expect(blobRows.length).toBe(1);
      expect(blobRows[0].size).toBe(Buffer.byteLength('hello world', 'utf-8'));

      // Check the tracked file
      const tracked = tracker.getTrackedFile('hello.txt', version.gitBranch);
      expect(tracked).not.toBeNull();
      expect(tracked!.currentHash).toBe(version.contentHash);
      expect(tracked!.isDeleted).toBe(false);
      expect(tracked!.fsMtime).toBeGreaterThan(0);
    });

    it('should accept optional session and tool call IDs', () => {
      writeFileSync(join(repoDir, 'test.ts'), 'const x = 1;');

      // Create a session so FK constraint is satisfied
      db.execute(
        `INSERT INTO sessions (id, source, started_at) VALUES (?, ?, datetime('now'))`,
        ['session-123', 'test'],
      );
      // Create a tool call so FK constraint is satisfied
      db.execute(
        `INSERT INTO tool_calls (id, session_id, tool_name) VALUES (?, ?, ?)`,
        [42, 'session-123', 'test-tool'],
      );

      const version = tracker.snapshotFile('test.ts', {
        sessionId: 'session-123',
        toolCallId: 42,
      });

      expect(version.sessionId).toBe('session-123');
      expect(version.toolCallId).toBe(42);
    });

    it('should accept explicit git branch and commit', () => {
      writeFileSync(join(repoDir, 'test.ts'), 'const x = 1;');

      const version = tracker.snapshotFile('test.ts', {
        gitBranch: 'feature/test',
        gitCommit: 'abc123',
      });

      expect(version.gitBranch).toBe('feature/test');
      expect(version.gitCommit).toBe('abc123');
    });

    it('should create multiple versions for the same file', () => {
      writeFileSync(join(repoDir, 'file.txt'), 'version 1');
      const v1 = tracker.snapshotFile('file.txt');

      writeFileSync(join(repoDir, 'file.txt'), 'version 2');
      const v2 = tracker.snapshotFile('file.txt');

      expect(v1.contentHash).not.toBe(v2.contentHash);
      expect(v2.id).toBeGreaterThan(v1.id);

      // Tracked file should point to latest
      const tracked = tracker.getTrackedFile('file.txt', v1.gitBranch);
      expect(tracked!.currentHash).toBe(v2.contentHash);
    });

    it('should handle files in subdirectories', () => {
      mkdirSync(join(repoDir, 'src', 'lib'), { recursive: true });
      writeFileSync(join(repoDir, 'src', 'lib', 'utils.ts'), 'export {}');

      const version = tracker.snapshotFile('src/lib/utils.ts');
      expect(version.path).toBe('src/lib/utils.ts');
    });
  });

  describe('getTrackedFile', () => {
    it('should return null for an untracked file', () => {
      const result = tracker.getTrackedFile('nonexistent.txt');
      expect(result).toBeNull();
    });

    it('should return the tracked file after snapshot', () => {
      writeFileSync(join(repoDir, 'tracked.txt'), 'content');
      tracker.snapshotFile('tracked.txt');

      const tracked = tracker.getTrackedFile('tracked.txt');
      expect(tracked).not.toBeNull();
      expect(tracked!.path).toBe('tracked.txt');
      expect(tracked!.isDeleted).toBe(false);
    });

    it('should distinguish by branch', () => {
      writeFileSync(join(repoDir, 'shared.txt'), 'content A');
      tracker.snapshotFile('shared.txt', { gitBranch: 'branch-a' });

      writeFileSync(join(repoDir, 'shared.txt'), 'content B');
      tracker.snapshotFile('shared.txt', { gitBranch: 'branch-b' });

      const trackedA = tracker.getTrackedFile('shared.txt', 'branch-a');
      const trackedB = tracker.getTrackedFile('shared.txt', 'branch-b');

      expect(trackedA).not.toBeNull();
      expect(trackedB).not.toBeNull();
      expect(trackedA!.currentHash).not.toBe(trackedB!.currentHash);
    });
  });

  describe('getTrackedFiles', () => {
    it('should return empty array when no files are tracked', () => {
      const files = tracker.getTrackedFiles('some-branch');
      expect(files).toEqual([]);
    });

    it('should return all tracked files for a branch', () => {
      writeFileSync(join(repoDir, 'a.txt'), 'aaa');
      writeFileSync(join(repoDir, 'b.txt'), 'bbb');
      tracker.snapshotFile('a.txt', { gitBranch: 'main' });
      tracker.snapshotFile('b.txt', { gitBranch: 'main' });

      const files = tracker.getTrackedFiles('main');
      expect(files.length).toBe(2);
      const paths = files.map((f) => f.path).sort();
      expect(paths).toEqual(['a.txt', 'b.txt']);
    });
  });

  describe('getFileHistory', () => {
    it('should return versions in chronological order', () => {
      writeFileSync(join(repoDir, 'history.txt'), 'v1');
      tracker.snapshotFile('history.txt', { gitBranch: 'main' });

      writeFileSync(join(repoDir, 'history.txt'), 'v2');
      tracker.snapshotFile('history.txt', { gitBranch: 'main' });

      writeFileSync(join(repoDir, 'history.txt'), 'v3');
      tracker.snapshotFile('history.txt', { gitBranch: 'main' });

      const history = tracker.getFileHistory('history.txt', {
        branch: 'main',
      });

      expect(history.length).toBe(3);
      // IDs should be ascending (chronological)
      expect(history[0].id).toBeLessThan(history[1].id);
      expect(history[1].id).toBeLessThan(history[2].id);
    });

    it('should filter by branch', () => {
      writeFileSync(join(repoDir, 'branch-test.txt'), 'main content');
      tracker.snapshotFile('branch-test.txt', { gitBranch: 'main' });

      writeFileSync(join(repoDir, 'branch-test.txt'), 'feature content');
      tracker.snapshotFile('branch-test.txt', { gitBranch: 'feature' });

      const mainHistory = tracker.getFileHistory('branch-test.txt', {
        branch: 'main',
      });
      expect(mainHistory.length).toBe(1);
      expect(mainHistory[0].gitBranch).toBe('main');
    });

    it('should respect the limit option', () => {
      writeFileSync(join(repoDir, 'limited.txt'), 'v1');
      tracker.snapshotFile('limited.txt', { gitBranch: 'main' });
      writeFileSync(join(repoDir, 'limited.txt'), 'v2');
      tracker.snapshotFile('limited.txt', { gitBranch: 'main' });
      writeFileSync(join(repoDir, 'limited.txt'), 'v3');
      tracker.snapshotFile('limited.txt', { gitBranch: 'main' });

      const history = tracker.getFileHistory('limited.txt', {
        branch: 'main',
        limit: 2,
      });
      expect(history.length).toBe(2);
    });

    it('should return empty array for file with no history', () => {
      const history = tracker.getFileHistory('no-such-file.txt');
      expect(history).toEqual([]);
    });
  });

  describe('diffVersions', () => {
    it('should produce a valid unified diff', () => {
      writeFileSync(join(repoDir, 'diff-test.txt'), 'line1\nline2\nline3\n');
      const v1 = tracker.snapshotFile('diff-test.txt');

      writeFileSync(
        join(repoDir, 'diff-test.txt'),
        'line1\nline2-modified\nline3\nline4\n',
      );
      const v2 = tracker.snapshotFile('diff-test.txt');

      const diff = tracker.diffVersions(v1.contentHash, v2.contentHash);

      expect(diff).toContain('---');
      expect(diff).toContain('+++');
      expect(diff).toContain('-line2');
      expect(diff).toContain('+line2-modified');
      expect(diff).toContain('+line4');
    });

    it('should return empty diff for identical content', () => {
      const hash = blobs.store('same content');
      db.execute('INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)', [
        hash,
        Buffer.byteLength('same content', 'utf-8'),
      ]);

      const diff = tracker.diffVersions(hash, hash);
      // createPatch with identical content produces a header but no hunks
      expect(diff).not.toContain('-same content');
      expect(diff).not.toContain('+same content');
    });

    it('should throw BlobNotFoundError for missing hash', () => {
      const fakeHash = 'f'.repeat(64);
      const realHash = blobs.store('real');

      expect(() => tracker.diffVersions(fakeHash, realHash)).toThrow(
        'Blob not found',
      );
      expect(() => tracker.diffVersions(realHash, fakeHash)).toThrow(
        'Blob not found',
      );
    });
  });

  describe('snapshotAll', () => {
    it('should snapshot multiple files', () => {
      writeFileSync(join(repoDir, 'one.txt'), 'one');
      writeFileSync(join(repoDir, 'two.txt'), 'two');

      const versions = tracker.snapshotAll(
        ['one.txt', 'two.txt'],
        [],
      );

      expect(versions.length).toBe(2);
      const paths = versions.map((v) => v.path).sort();
      expect(paths).toEqual(['one.txt', 'two.txt']);
    });

    it('should skip files that do not match any pattern', () => {
      writeFileSync(join(repoDir, 'exists.txt'), 'yes');

      const versions = tracker.snapshotAll(
        ['exists.txt', 'does-not-exist.txt'],
        [],
      );

      expect(versions.length).toBe(1);
      expect(versions[0].path).toBe('exists.txt');
    });

    it('should match files using glob patterns', () => {
      // Create a nested directory structure
      mkdirSync(join(repoDir, 'src', 'lib'), { recursive: true });
      mkdirSync(join(repoDir, 'src', 'utils'), { recursive: true });
      writeFileSync(join(repoDir, 'src', 'index.ts'), 'export {}');
      writeFileSync(join(repoDir, 'src', 'lib', 'helpers.ts'), 'export const h = 1;');
      writeFileSync(join(repoDir, 'src', 'utils', 'format.ts'), 'export function fmt() {}');
      writeFileSync(join(repoDir, 'src', 'utils', 'format.js'), 'module.exports = {}');
      writeFileSync(join(repoDir, 'README.md'), '# readme');

      const versions = tracker.snapshotAll(['**/*.ts'], []);
      const paths = versions.map((v) => v.path).sort();

      expect(paths).toEqual([
        'src/index.ts',
        'src/lib/helpers.ts',
        'src/utils/format.ts',
      ]);
    });

    it('should respect ignore patterns', () => {
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      mkdirSync(join(repoDir, '.gad'), { recursive: true });
      writeFileSync(join(repoDir, 'src', 'app.ts'), 'const app = 1;');
      writeFileSync(join(repoDir, '.gad', 'internal.ts'), 'const x = 2;');
      writeFileSync(join(repoDir, 'root.ts'), 'const r = 3;');

      const versions = tracker.snapshotAll(['**/*.ts'], ['.gad/**']);
      const paths = versions.map((v) => v.path).sort();

      expect(paths).toEqual(['root.ts', 'src/app.ts']);
      expect(paths).not.toContain('.gad/internal.ts');
    });

    it('should support multiple glob patterns', () => {
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      writeFileSync(join(repoDir, 'src', 'code.ts'), 'const c = 1;');
      writeFileSync(join(repoDir, 'src', 'style.css'), 'body {}');
      writeFileSync(join(repoDir, 'src', 'data.json'), '{}');

      const versions = tracker.snapshotAll(['**/*.ts', '**/*.css'], []);
      const paths = versions.map((v) => v.path).sort();

      expect(paths).toEqual(['src/code.ts', 'src/style.css']);
    });
  });
});
