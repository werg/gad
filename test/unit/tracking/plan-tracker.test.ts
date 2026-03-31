import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../../../src/db/database.js';
import { BlobStore } from '../../../src/cas/blob-store.js';
import { MigrationRunner } from '../../../src/db/migrations.js';
import { migration001Initial } from '../../../src/db/migrations/001-initial.js';
import { PlanTracker } from '../../../src/tracking/plan-tracker.js';

describe('PlanTracker', () => {
  let tmpDir: string;
  let db: Database;
  let blobs: BlobStore;
  let tracker: PlanTracker;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-plan-tracker-test-'));
    const dbPath = join(tmpDir, 'test.db');
    db = new Database(dbPath);

    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    blobs = new BlobStore(join(tmpDir, 'blobs'));
    tracker = new PlanTracker(db, blobs);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('recordPlan', () => {
    it('should create a plan with correct fields', () => {
      const plan = tracker.recordPlan({
        sourcePath: 'docs/plan.md',
        content: '# My Plan\nDo the thing.',
        title: 'My Plan',
      });

      expect(plan.id).toBeGreaterThan(0);
      expect(plan.contentHash).toBeTruthy();
      expect(plan.sourcePath).toBe('docs/plan.md');
      expect(plan.title).toBe('My Plan');
      expect(plan.content).toBe('# My Plan\nDo the thing.');
      expect(plan.sessionId).toBeNull();
      expect(plan.toolCallId).toBeNull();
      expect(plan.createdAt).toBeTruthy();
      expect(plan.supersededBy).toBeNull();
    });

    it('should store the blob in the blob store', () => {
      const content = 'Plan content for blob test';
      const plan = tracker.recordPlan({ content });

      expect(blobs.exists(plan.contentHash)).toBe(true);
      expect(blobs.retrieveString(plan.contentHash)).toBe(content);
    });

    it('should register the blob in the blobs table', () => {
      const content = 'Plan for blobs table test';
      const plan = tracker.recordPlan({ content });

      const rows = db.query<{ hash: string; size: number }>(
        'SELECT hash, size FROM blobs WHERE hash = ?',
        [plan.contentHash],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].hash).toBe(plan.contentHash);
      expect(rows[0].size).toBe(Buffer.byteLength(content));
    });

    it('should create different plans with same content (same hash, different id)', () => {
      const content = 'Identical plan content';
      const plan1 = tracker.recordPlan({ content, sourcePath: 'a.md' });
      const plan2 = tracker.recordPlan({ content, sourcePath: 'b.md' });

      expect(plan1.id).not.toBe(plan2.id);
      expect(plan1.contentHash).toBe(plan2.contentHash);
      expect(plan1.sourcePath).toBe('a.md');
      expect(plan2.sourcePath).toBe('b.md');
    });

    it('should accept sessionId and toolCallId', () => {
      // Create a session first (FK constraint)
      db.execute(
        `INSERT INTO sessions (id, source, started_at) VALUES (?, ?, datetime('now'))`,
        ['sess-1', 'test'],
      );
      // Create a tool call (FK constraint)
      db.execute(
        `INSERT INTO tool_calls (id, session_id, tool_name) VALUES (?, ?, ?)`,
        [1, 'sess-1', 'write_file'],
      );

      const plan = tracker.recordPlan({
        content: 'Plan with session',
        sessionId: 'sess-1',
        toolCallId: 1,
      });

      expect(plan.sessionId).toBe('sess-1');
      expect(plan.toolCallId).toBe(1);
    });
  });

  describe('supersedePlan', () => {
    it('should link plans correctly', () => {
      const planA = tracker.recordPlan({ content: 'Plan A' });
      const planB = tracker.recordPlan({ content: 'Plan B' });

      tracker.supersedePlan(planA.id, planB.id);

      const updated = tracker.getPlan(planA.id);
      expect(updated).not.toBeNull();
      expect(updated!.supersededBy).toBe(planB.id);

      // planB should remain unsuperseded
      const bStill = tracker.getPlan(planB.id);
      expect(bStill!.supersededBy).toBeNull();
    });
  });

  describe('getPlan', () => {
    it('should return the correct plan', () => {
      const created = tracker.recordPlan({
        content: 'Retrievable plan',
        title: 'Retrieve Me',
      });

      const fetched = tracker.getPlan(created.id);
      expect(fetched).not.toBeNull();
      expect(fetched!.id).toBe(created.id);
      expect(fetched!.content).toBe('Retrievable plan');
      expect(fetched!.title).toBe('Retrieve Me');
    });

    it('should return null for non-existent plan', () => {
      const result = tracker.getPlan(99999);
      expect(result).toBeNull();
    });
  });

  describe('getPlansByHash', () => {
    it('should return all plans with that hash', () => {
      const content = 'Shared content for hash lookup';
      const plan1 = tracker.recordPlan({ content, sourcePath: 'x.md' });
      const plan2 = tracker.recordPlan({ content, sourcePath: 'y.md' });
      // different content, different hash
      tracker.recordPlan({ content: 'Other content' });

      const results = tracker.getPlansByHash(plan1.contentHash);
      expect(results).toHaveLength(2);
      expect(results.map((p) => p.id)).toContain(plan1.id);
      expect(results.map((p) => p.id)).toContain(plan2.id);
    });

    it('should return empty array for unknown hash', () => {
      const results = tracker.getPlansByHash('nonexistenthash');
      expect(results).toEqual([]);
    });
  });

  describe('getPlanHistory', () => {
    it('should return plans for a path in order', () => {
      const p1 = tracker.recordPlan({
        content: 'Version 1',
        sourcePath: 'docs/roadmap.md',
      });
      const p2 = tracker.recordPlan({
        content: 'Version 2',
        sourcePath: 'docs/roadmap.md',
      });
      // Different path, should not appear
      tracker.recordPlan({
        content: 'Other file',
        sourcePath: 'docs/other.md',
      });

      const history = tracker.getPlanHistory('docs/roadmap.md');
      expect(history).toHaveLength(2);
      expect(history[0].id).toBe(p1.id);
      expect(history[1].id).toBe(p2.id);
    });

    it('should return empty array for unknown path', () => {
      const results = tracker.getPlanHistory('nonexistent/path.md');
      expect(results).toEqual([]);
    });
  });

  describe('getActivePlans', () => {
    it('should exclude superseded plans', () => {
      const planA = tracker.recordPlan({ content: 'Active plan A' });
      const planB = tracker.recordPlan({ content: 'Active plan B' });
      const planC = tracker.recordPlan({ content: 'Active plan C' });

      // Supersede A with B
      tracker.supersedePlan(planA.id, planB.id);

      const active = tracker.getActivePlans();
      const activeIds = active.map((p) => p.id);

      expect(activeIds).not.toContain(planA.id);
      expect(activeIds).toContain(planB.id);
      expect(activeIds).toContain(planC.id);
    });

    it('should return all plans when none are superseded', () => {
      tracker.recordPlan({ content: 'Plan 1' });
      tracker.recordPlan({ content: 'Plan 2' });

      const active = tracker.getActivePlans();
      expect(active).toHaveLength(2);
    });
  });

  describe('getPlanChain', () => {
    it('should follow chain in both directions', () => {
      const planA = tracker.recordPlan({ content: 'Chain A' });
      const planB = tracker.recordPlan({ content: 'Chain B' });
      const planC = tracker.recordPlan({ content: 'Chain C' });

      tracker.supersedePlan(planA.id, planB.id);
      tracker.supersedePlan(planB.id, planC.id);

      // Start from the middle (planB)
      const chain = tracker.getPlanChain(planB.id);
      expect(chain).toHaveLength(3);
      expect(chain[0].id).toBe(planA.id);
      expect(chain[1].id).toBe(planB.id);
      expect(chain[2].id).toBe(planC.id);
    });

    it('should return [A, B, C] when starting from A', () => {
      const planA = tracker.recordPlan({ content: 'Chain start' });
      const planB = tracker.recordPlan({ content: 'Chain middle' });
      const planC = tracker.recordPlan({ content: 'Chain end' });

      tracker.supersedePlan(planA.id, planB.id);
      tracker.supersedePlan(planB.id, planC.id);

      const chain = tracker.getPlanChain(planA.id);
      expect(chain).toHaveLength(3);
      expect(chain[0].id).toBe(planA.id);
      expect(chain[1].id).toBe(planB.id);
      expect(chain[2].id).toBe(planC.id);
    });

    it('should return [A, B, C] when starting from C', () => {
      const planA = tracker.recordPlan({ content: 'From end A' });
      const planB = tracker.recordPlan({ content: 'From end B' });
      const planC = tracker.recordPlan({ content: 'From end C' });

      tracker.supersedePlan(planA.id, planB.id);
      tracker.supersedePlan(planB.id, planC.id);

      const chain = tracker.getPlanChain(planC.id);
      expect(chain).toHaveLength(3);
      expect(chain[0].id).toBe(planA.id);
      expect(chain[1].id).toBe(planB.id);
      expect(chain[2].id).toBe(planC.id);
    });

    it('should return single plan if no chain exists', () => {
      const plan = tracker.recordPlan({ content: 'Standalone' });
      const chain = tracker.getPlanChain(plan.id);
      expect(chain).toHaveLength(1);
      expect(chain[0].id).toBe(plan.id);
    });

    it('should return empty array for non-existent plan', () => {
      const chain = tracker.getPlanChain(99999);
      expect(chain).toEqual([]);
    });
  });
});
