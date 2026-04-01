import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestRepo } from '../helpers/test-repo.js';
import { Gad } from '../../src/gad.js';
import type { TestRepo } from '../helpers/test-repo.js';

describe('Concurrent access integration', () => {
  let repo: TestRepo;
  let gadInstances: Gad[];

  afterEach(() => {
    if (gadInstances) {
      for (const g of gadInstances) {
        try {
          g.close();
        } catch {
          // already closed
        }
      }
    }
    repo?.cleanup();
  });

  it('should allow two Gad instances on the same .gad directory', () => {
    repo = createTestRepo({
      'shared.txt': 'initial',
    });
    gadInstances = [];

    // Init once
    const gadInit = Gad.init(repo.path);
    gadInit.close();

    // Open twice
    const gad1 = Gad.open(repo.path);
    const gad2 = Gad.open(repo.path);
    gadInstances.push(gad1, gad2);

    // Both should be able to create sessions
    const session1 = gad1.createSession({ id: 'concurrent-1', source: 'agent-1' });
    const session2 = gad2.createSession({ id: 'concurrent-2', source: 'agent-2' });

    expect(session1.id).toBe('concurrent-1');
    expect(session2.id).toBe('concurrent-2');

    // Both should see both sessions (they share the same DB)
    const allFromGad1 = gad1.sessions.getSessions();
    const allFromGad2 = gad2.sessions.getSessions();
    expect(allFromGad1).toHaveLength(2);
    expect(allFromGad2).toHaveLength(2);
  });

  it('should handle idempotent blob writes from two instances', () => {
    repo = createTestRepo({
      'data.txt': 'test data for concurrent blob writes',
    });
    gadInstances = [];

    const gadInit = Gad.init(repo.path);
    gadInit.close();

    const gad1 = Gad.open(repo.path);
    const gad2 = Gad.open(repo.path);
    gadInstances.push(gad1, gad2);

    // Both snapshot the same file
    const v1 = gad1.snapshotFile('data.txt');
    const v2 = gad2.snapshotFile('data.txt');

    // Same content, same hash
    expect(v1.contentHash).toBe(v2.contentHash);

    // Blob should exist and be consistent
    expect(gad1.blobs.exists(v1.contentHash)).toBe(true);
    expect(gad2.blobs.exists(v2.contentHash)).toBe(true);

    // Content retrieval from both instances
    const content1 = gad1.getFileContent(v1.contentHash);
    const content2 = gad2.getFileContent(v2.contentHash);
    expect(content1).toBe('test data for concurrent blob writes');
    expect(content2).toBe('test data for concurrent blob writes');

    // With idempotent snapshots, unchanged re-snapshots are deduplicated
    // Only the baseline version exists since content hasn't changed
    const history = gad1.getFileHistory('data.txt');
    expect(history).toHaveLength(1);
  });

  it('should record sessions from both instances without corruption', () => {
    repo = createTestRepo({
      'file-a.txt': 'content A',
      'file-b.txt': 'content B',
    });
    gadInstances = [];

    const gadInit = Gad.init(repo.path);
    gadInit.close();

    const gad1 = Gad.open(repo.path);
    const gad2 = Gad.open(repo.path);
    gadInstances.push(gad1, gad2);

    // Instance 1: session with file-a
    const s1 = gad1.createSession({ id: 'cc-sess-1', source: 'instance-1' });
    gad1.snapshotFile('file-a.txt', { sessionId: s1.id });
    gad1.recordTurn({ sessionId: s1.id, role: 'user', content: 'inst1 msg', turnIndex: 0 });

    // Instance 2: session with file-b
    const s2 = gad2.createSession({ id: 'cc-sess-2', source: 'instance-2' });
    gad2.snapshotFile('file-b.txt', { sessionId: s2.id });
    gad2.recordTurn({ sessionId: s2.id, role: 'user', content: 'inst2 msg', turnIndex: 0 });

    // End both
    gad1.endSession(s1.id);
    gad2.endSession(s2.id);

    // Verify from either instance
    const session1 = gad1.sessions.getSession('cc-sess-1');
    const session2 = gad1.sessions.getSession('cc-sess-2');
    expect(session1).not.toBeNull();
    expect(session2).not.toBeNull();
    expect(session1!.endedAt).not.toBeNull();
    expect(session2!.endedAt).not.toBeNull();

    // Each session should have its own turns
    const turns1 = gad2.sessions.getTurns('cc-sess-1');
    const turns2 = gad2.sessions.getTurns('cc-sess-2');
    expect(turns1).toHaveLength(1);
    expect(turns2).toHaveLength(1);
    expect(turns1[0].content).toBe('inst1 msg');
    expect(turns2[0].content).toBe('inst2 msg');
  });
});
