import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../../../src/db/database.js';
import { MigrationRunner } from '../../../src/db/migrations.js';
import { migration001Initial } from '../../../src/db/migrations/001-initial.js';
import { SessionTracker } from '../../../src/tracking/session-tracker.js';

describe('SessionTracker', () => {
  let tmpDir: string;
  let db: Database;
  let tracker: SessionTracker;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-session-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();
    tracker = new SessionTracker(db);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('createSession', () => {
    it('should create a session with auto-generated ID', () => {
      const session = tracker.createSession({ source: 'claude-code' });
      expect(session.id).toBeDefined();
      expect(session.id.length).toBeGreaterThan(0);
      expect(session.source).toBe('claude-code');
      expect(session.startedAt).toBeDefined();
      expect(session.endedAt).toBeNull();
      expect(session.parentSessionId).toBeNull();
      expect(session.projectPath).toBeNull();
      expect(session.gitBranch).toBeNull();
      expect(session.metadata).toBeNull();
    });

    it('should create a session with explicit ID', () => {
      const session = tracker.createSession({
        id: 'my-custom-id',
        source: 'test',
      });
      expect(session.id).toBe('my-custom-id');
      expect(session.source).toBe('test');
    });

    it('should create a session with parentSessionId', () => {
      const parent = tracker.createSession({ source: 'parent' });
      const child = tracker.createSession({
        source: 'child',
        parentSessionId: parent.id,
      });
      expect(child.parentSessionId).toBe(parent.id);
    });

    it('should store metadata as JSON', () => {
      const session = tracker.createSession({
        source: 'test',
        metadata: { model: 'opus', temperature: 0.7 },
      });
      expect(session.metadata).toBeDefined();
      const parsed = JSON.parse(session.metadata!);
      expect(parsed.model).toBe('opus');
      expect(parsed.temperature).toBe(0.7);
    });

    it('should store projectPath and gitBranch', () => {
      const session = tracker.createSession({
        source: 'test',
        projectPath: '/home/user/project',
        gitBranch: 'feature/tracking',
      });
      expect(session.projectPath).toBe('/home/user/project');
      expect(session.gitBranch).toBe('feature/tracking');
    });
  });

  describe('recordTurn', () => {
    it('should create a turn with correct fields', () => {
      const session = tracker.createSession({ source: 'test' });
      const turn = tracker.recordTurn({
        sessionId: session.id,
        role: 'user',
        content: 'Hello, world!',
        turnIndex: 0,
      });
      expect(turn.id).toBeDefined();
      expect(turn.sessionId).toBe(session.id);
      expect(turn.role).toBe('user');
      expect(turn.content).toBe('Hello, world!');
      expect(turn.contentFormat).toBe('text');
      expect(turn.turnIndex).toBe(0);
      expect(turn.tokenCount).toBeNull();
      expect(turn.timestamp).toBeDefined();
    });

    it('should store optional fields', () => {
      const session = tracker.createSession({ source: 'test' });
      const turn = tracker.recordTurn({
        sessionId: session.id,
        role: 'assistant',
        content: '{"text": "hi"}',
        contentFormat: 'json',
        turnIndex: 1,
        tokenCount: 42,
      });
      expect(turn.contentFormat).toBe('json');
      expect(turn.tokenCount).toBe(42);
    });
  });

  describe('getTurns', () => {
    it('should return turns in order by turn_index', () => {
      const session = tracker.createSession({ source: 'test' });
      // Insert out of order
      tracker.recordTurn({
        sessionId: session.id,
        role: 'assistant',
        content: 'Response',
        turnIndex: 1,
      });
      tracker.recordTurn({
        sessionId: session.id,
        role: 'user',
        content: 'Question',
        turnIndex: 0,
      });
      tracker.recordTurn({
        sessionId: session.id,
        role: 'user',
        content: 'Follow-up',
        turnIndex: 2,
      });

      const turns = tracker.getTurns(session.id);
      expect(turns).toHaveLength(3);
      expect(turns[0].turnIndex).toBe(0);
      expect(turns[0].content).toBe('Question');
      expect(turns[1].turnIndex).toBe(1);
      expect(turns[1].content).toBe('Response');
      expect(turns[2].turnIndex).toBe(2);
      expect(turns[2].content).toBe('Follow-up');
    });

    it('should return empty array for unknown session', () => {
      const turns = tracker.getTurns('nonexistent');
      expect(turns).toEqual([]);
    });
  });

  describe('endSession', () => {
    it('should set ended_at timestamp', () => {
      const session = tracker.createSession({ source: 'test' });
      expect(session.endedAt).toBeNull();

      tracker.endSession(session.id);

      const updated = tracker.getSession(session.id);
      expect(updated).not.toBeNull();
      expect(updated!.endedAt).toBeDefined();
      expect(updated!.endedAt).not.toBeNull();
    });
  });

  describe('reopenSession', () => {
    it('should clear ended_at on a previously ended session', () => {
      const session = tracker.createSession({ source: 'test' });
      tracker.endSession(session.id);

      const ended = tracker.getSession(session.id);
      expect(ended!.endedAt).not.toBeNull();

      tracker.reopenSession(session.id);

      const reopened = tracker.getSession(session.id);
      expect(reopened).not.toBeNull();
      expect(reopened!.endedAt).toBeNull();
    });

    it('should be a no-op on a session that was never ended', () => {
      const session = tracker.createSession({ source: 'test' });
      expect(session.endedAt).toBeNull();

      tracker.reopenSession(session.id);

      const stillOpen = tracker.getSession(session.id);
      expect(stillOpen!.endedAt).toBeNull();
    });
  });

  describe('getSession', () => {
    it('should return null for nonexistent session', () => {
      const session = tracker.getSession('nonexistent-id');
      expect(session).toBeNull();
    });

    it('should return the correct session', () => {
      const created = tracker.createSession({
        id: 'test-get',
        source: 'test',
        projectPath: '/tmp/proj',
      });
      const fetched = tracker.getSession('test-get');
      expect(fetched).not.toBeNull();
      expect(fetched!.id).toBe(created.id);
      expect(fetched!.source).toBe('test');
      expect(fetched!.projectPath).toBe('/tmp/proj');
    });
  });

  describe('getSessions', () => {
    beforeEach(() => {
      tracker.createSession({ source: 'claude-code', gitBranch: 'main' });
      tracker.createSession({ source: 'claude-code', gitBranch: 'feature' });
      tracker.createSession({ source: 'cursor', gitBranch: 'main' });
    });

    it('should return all sessions when no filters', () => {
      const sessions = tracker.getSessions();
      expect(sessions).toHaveLength(3);
    });

    it('should filter by source', () => {
      const sessions = tracker.getSessions({ source: 'claude-code' });
      expect(sessions).toHaveLength(2);
      sessions.forEach((s) => expect(s.source).toBe('claude-code'));
    });

    it('should filter by branch', () => {
      const sessions = tracker.getSessions({ branch: 'main' });
      expect(sessions).toHaveLength(2);
      sessions.forEach((s) => expect(s.gitBranch).toBe('main'));
    });

    it('should filter by source and branch together', () => {
      const sessions = tracker.getSessions({ source: 'claude-code', branch: 'main' });
      expect(sessions).toHaveLength(1);
      expect(sessions[0].source).toBe('claude-code');
      expect(sessions[0].gitBranch).toBe('main');
    });

    it('should filter by since timestamp', () => {
      // All sessions were created "now" so a past timestamp should include all
      const sessions = tracker.getSessions({ since: '2000-01-01T00:00:00.000Z' });
      expect(sessions).toHaveLength(3);

      // A future timestamp should include none
      const none = tracker.getSessions({ since: '2999-01-01T00:00:00.000Z' });
      expect(none).toHaveLength(0);
    });
  });
});
