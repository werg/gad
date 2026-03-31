import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../../../src/db/database.js';
import { BlobStore } from '../../../src/cas/blob-store.js';
import { MigrationRunner } from '../../../src/db/migrations.js';
import { migration001Initial } from '../../../src/db/migrations/001-initial.js';
import { SessionTracker } from '../../../src/tracking/session-tracker.js';
import { ToolCallTracker } from '../../../src/tracking/tool-call-tracker.js';

describe('ToolCallTracker', () => {
  let tmpDir: string;
  let db: Database;
  let blobs: BlobStore;
  let sessionTracker: SessionTracker;
  let tracker: ToolCallTracker;
  let sessionId: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-toolcall-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    blobs = new BlobStore(join(tmpDir, 'blobs'));
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    sessionTracker = new SessionTracker(db);
    tracker = new ToolCallTracker(db, blobs);

    // Create a session for FK requirement
    const session = sessionTracker.createSession({
      source: 'test',
      gitBranch: 'main',
    });
    sessionId = session.id;
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('beginToolCall', () => {
    it('should create a tool call record', () => {
      const handle = tracker.beginToolCall({
        sessionId,
        toolName: 'Read',
        parameters: { file_path: '/tmp/foo.ts' },
      });

      expect(handle.id).toBeGreaterThan(0);

      const tc = tracker.getToolCall(handle.id);
      expect(tc).not.toBeNull();
      expect(tc!.sessionId).toBe(sessionId);
      expect(tc!.toolName).toBe('Read');
      expect(tc!.parameters).toBe(JSON.stringify({ file_path: '/tmp/foo.ts' }));
      expect(tc!.isMutation).toBe(false);
      expect(tc!.startedAt).toBeDefined();
      expect(tc!.completedAt).toBeNull();
      expect(tc!.resultSummary).toBeNull();
    });

    it('should set isMutation flag', () => {
      const handle = tracker.beginToolCall({
        sessionId,
        toolName: 'Edit',
        isMutation: true,
      });

      const tc = tracker.getToolCall(handle.id);
      expect(tc!.isMutation).toBe(true);
    });

    it('should store git branch and commit', () => {
      const handle = tracker.beginToolCall({
        sessionId,
        toolName: 'Bash',
        gitBranch: 'feature/test',
        gitCommit: 'abc123',
      });

      const tc = tracker.getToolCall(handle.id);
      expect(tc!.gitBranch).toBe('feature/test');
      expect(tc!.gitCommit).toBe('abc123');
    });
  });

  describe('ToolCallHandle.recordRead', () => {
    it('should insert a tool_call_reads row', () => {
      const handle = tracker.beginToolCall({
        sessionId,
        toolName: 'Read',
      });

      const contentHash = blobs.store('file content here');

      handle.recordRead({
        readType: 'file',
        filePath: '/tmp/foo.ts',
        contentHash,
        startLine: 1,
        endLine: 10,
      });

      const reads = tracker.getReadsForToolCall(handle.id);
      expect(reads).toHaveLength(1);
      expect(reads[0].toolCallId).toBe(handle.id);
      expect(reads[0].readType).toBe('file');
      expect(reads[0].filePath).toBe('/tmp/foo.ts');
      expect(reads[0].contentHash).toBe(contentHash);
      expect(reads[0].startLine).toBe(1);
      expect(reads[0].endLine).toBe(10);
    });

    it('should ensure content blob exists in blobs table', () => {
      const handle = tracker.beginToolCall({
        sessionId,
        toolName: 'Read',
      });

      // Use a hash that does not have a real blob on disk but should be inserted into DB
      const fakeHash = 'a'.repeat(64);
      handle.recordRead({
        contentHash: fakeHash,
      });

      // Verify the blob row was created
      const rows = db.query<{ hash: string }>(
        'SELECT hash FROM blobs WHERE hash = ?',
        [fakeHash],
      );
      expect(rows).toHaveLength(1);
    });

    it('should store metadata as JSON', () => {
      const handle = tracker.beginToolCall({
        sessionId,
        toolName: 'Read',
      });
      const contentHash = blobs.store('test');

      handle.recordRead({
        contentHash,
        metadata: { language: 'typescript', purpose: 'analysis' },
      });

      const reads = tracker.getReadsForToolCall(handle.id);
      expect(reads).toHaveLength(1);
      const parsed = JSON.parse(reads[0].metadata!);
      expect(parsed.language).toBe('typescript');
    });
  });

  describe('ToolCallHandle.recordMutation', () => {
    it('should insert a mutation record and update tracked_files', () => {
      const beforeContent = 'original content';
      const afterContent = 'modified content';
      const beforeHash = blobs.store(beforeContent);
      const afterHash = blobs.store(afterContent);

      // First, insert a tracked_files entry so the UPDATE has something to modify
      db.execute(
        `INSERT OR IGNORE INTO blobs (hash, size, created_at) VALUES (?, ?, datetime('now'))`,
        [beforeHash, beforeContent.length],
      );
      db.execute(
        `INSERT INTO tracked_files (path, git_branch, current_hash, last_modified)
         VALUES (?, ?, ?, datetime('now'))`,
        ['src/foo.ts', 'main', beforeHash],
      );

      const handle = tracker.beginToolCall({
        sessionId,
        toolName: 'Edit',
        isMutation: true,
        gitBranch: 'main',
      });

      handle.recordMutation({
        filePath: 'src/foo.ts',
        beforeHash,
        afterHash,
        mutationType: 'edit',
        oldString: 'original',
        newString: 'modified',
        description: 'Changed content',
      });

      const mutations = tracker.getMutationsForToolCall(handle.id);
      expect(mutations).toHaveLength(1);
      expect(mutations[0].filePath).toBe('src/foo.ts');
      expect(mutations[0].beforeHash).toBe(beforeHash);
      expect(mutations[0].afterHash).toBe(afterHash);
      expect(mutations[0].mutationType).toBe('edit');
      expect(mutations[0].oldString).toBe('original');
      expect(mutations[0].newString).toBe('modified');
      expect(mutations[0].description).toBe('Changed content');

      // Verify tracked_files was updated
      const tracked = db.query<{ current_hash: string }>(
        'SELECT current_hash FROM tracked_files WHERE path = ? AND git_branch = ?',
        ['src/foo.ts', 'main'],
      );
      expect(tracked).toHaveLength(1);
      expect(tracked[0].current_hash).toBe(afterHash);
    });

    it('should create tracked_files entry when beforeHash is null (new file)', () => {
      const afterContent = 'new file content';
      const afterHash = blobs.store(afterContent);

      const handle = tracker.beginToolCall({
        sessionId,
        toolName: 'Write',
        isMutation: true,
        gitBranch: 'main',
      });

      handle.recordMutation({
        filePath: 'src/new-file.ts',
        beforeHash: null,
        afterHash,
        mutationType: 'create',
      });

      // Should have created a tracked_files entry
      const tracked = db.query<{ current_hash: string; is_deleted: number }>(
        'SELECT current_hash, is_deleted FROM tracked_files WHERE path = ? AND git_branch = ?',
        ['src/new-file.ts', 'main'],
      );
      expect(tracked).toHaveLength(1);
      expect(tracked[0].current_hash).toBe(afterHash);
      expect(tracked[0].is_deleted).toBe(0);

      // Should have created a file_versions entry
      const versions = db.query<{ content_hash: string; session_id: string }>(
        'SELECT content_hash, session_id FROM file_versions WHERE path = ? AND git_branch = ?',
        ['src/new-file.ts', 'main'],
      );
      expect(versions).toHaveLength(1);
      expect(versions[0].content_hash).toBe(afterHash);
      expect(versions[0].session_id).toBe(sessionId);
    });

    it('should handle file deletion (afterHash is null)', () => {
      const beforeContent = 'to be deleted';
      const beforeHash = blobs.store(beforeContent);

      // Set up existing tracked file
      db.execute(
        `INSERT OR IGNORE INTO blobs (hash, size, created_at) VALUES (?, ?, datetime('now'))`,
        [beforeHash, beforeContent.length],
      );
      db.execute(
        `INSERT INTO tracked_files (path, git_branch, current_hash, last_modified)
         VALUES (?, ?, ?, datetime('now'))`,
        ['src/doomed.ts', 'main', beforeHash],
      );

      const handle = tracker.beginToolCall({
        sessionId,
        toolName: 'Bash',
        isMutation: true,
        gitBranch: 'main',
      });

      handle.recordMutation({
        filePath: 'src/doomed.ts',
        beforeHash,
        afterHash: null,
        mutationType: 'delete',
      });

      const tracked = db.query<{ is_deleted: number; current_hash: string | null }>(
        'SELECT is_deleted, current_hash FROM tracked_files WHERE path = ? AND git_branch = ?',
        ['src/doomed.ts', 'main'],
      );
      expect(tracked).toHaveLength(1);
      expect(tracked[0].is_deleted).toBe(1);
      expect(tracked[0].current_hash).toBeNull();
    });
  });

  describe('ToolCallHandle.complete', () => {
    it('should set completed_at timestamp', () => {
      const handle = tracker.beginToolCall({
        sessionId,
        toolName: 'Read',
      });

      expect(tracker.getToolCall(handle.id)!.completedAt).toBeNull();

      handle.complete();

      const tc = tracker.getToolCall(handle.id);
      expect(tc!.completedAt).not.toBeNull();
    });

    it('should set result_summary', () => {
      const handle = tracker.beginToolCall({
        sessionId,
        toolName: 'Bash',
      });

      handle.complete('Command exited with code 0');

      const tc = tracker.getToolCall(handle.id);
      expect(tc!.resultSummary).toBe('Command exited with code 0');
    });
  });

  describe('getToolCalls', () => {
    it('should return tool calls for session', () => {
      tracker.beginToolCall({ sessionId, toolName: 'Read' });
      tracker.beginToolCall({ sessionId, toolName: 'Edit' });
      tracker.beginToolCall({ sessionId, toolName: 'Bash' });

      const calls = tracker.getToolCalls(sessionId);
      expect(calls).toHaveLength(3);
      expect(calls.map((c) => c.toolName)).toEqual(['Read', 'Edit', 'Bash']);
    });

    it('should not return tool calls from other sessions', () => {
      const other = sessionTracker.createSession({ source: 'other' });
      tracker.beginToolCall({ sessionId, toolName: 'Read' });
      tracker.beginToolCall({ sessionId: other.id, toolName: 'Edit' });

      const calls = tracker.getToolCalls(sessionId);
      expect(calls).toHaveLength(1);
      expect(calls[0].toolName).toBe('Read');
    });
  });

  describe('getToolCall', () => {
    it('should return null for nonexistent tool call', () => {
      const tc = tracker.getToolCall(99999);
      expect(tc).toBeNull();
    });
  });

  describe('getReadsBefore', () => {
    it('should return only reads from earlier tool calls in the same session', () => {
      // Create first tool call with a read
      const hash1 = blobs.store('content 1');
      const handle1 = tracker.beginToolCall({
        sessionId,
        toolName: 'Read',
      });
      handle1.recordRead({
        filePath: '/tmp/a.ts',
        contentHash: hash1,
      });
      handle1.complete();

      // Create second tool call with a read
      const hash2 = blobs.store('content 2');
      const handle2 = tracker.beginToolCall({
        sessionId,
        toolName: 'Read',
      });
      handle2.recordRead({
        filePath: '/tmp/b.ts',
        contentHash: hash2,
      });
      handle2.complete();

      // Create third tool call (mutation) - we want reads before this
      const handle3 = tracker.beginToolCall({
        sessionId,
        toolName: 'Edit',
        isMutation: true,
      });

      // getReadsBefore should return reads from handle1 and handle2 but not handle3
      const readsBefore = tracker.getReadsBefore(sessionId, handle3.id);
      expect(readsBefore).toHaveLength(2);
      expect(readsBefore.map((r) => r.filePath)).toEqual(['/tmp/a.ts', '/tmp/b.ts']);
    });

    it('should not return reads from other sessions', () => {
      const otherSession = sessionTracker.createSession({ source: 'other' });

      const hash = blobs.store('other content');
      const otherHandle = tracker.beginToolCall({
        sessionId: otherSession.id,
        toolName: 'Read',
      });
      otherHandle.recordRead({
        filePath: '/tmp/other.ts',
        contentHash: hash,
      });
      otherHandle.complete();

      const handle = tracker.beginToolCall({
        sessionId,
        toolName: 'Edit',
      });

      const readsBefore = tracker.getReadsBefore(sessionId, handle.id);
      expect(readsBefore).toHaveLength(0);
    });
  });
});
