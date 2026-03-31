import { Database } from '../db/database.js';
import { BlobStore } from '../cas/blob-store.js';
import type { Plan } from '../types.js';

interface PlanRow {
  id: number;
  content_hash: string;
  source_path: string | null;
  title: string | null;
  content: string;
  session_id: string | null;
  tool_call_id: number | null;
  created_at: string;
  superseded_by: number | null;
}

function rowToPlan(row: PlanRow): Plan {
  return {
    id: row.id,
    contentHash: row.content_hash,
    sourcePath: row.source_path,
    title: row.title,
    content: row.content,
    sessionId: row.session_id,
    toolCallId: row.tool_call_id,
    createdAt: row.created_at,
    supersededBy: row.superseded_by,
  };
}

export class PlanTracker {
  constructor(
    private db: Database,
    private blobs: BlobStore,
  ) {}

  recordPlan(params: {
    sourcePath?: string;
    content: string;
    title?: string;
    sessionId?: string;
    toolCallId?: number;
  }): Plan {
    const hash = this.blobs.store(params.content);
    const size = Buffer.byteLength(params.content);

    this.db.execute(
      'INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)',
      [hash, size],
    );

    const result = this.db.execute(
      `INSERT INTO plans (content_hash, source_path, title, content, session_id, tool_call_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        hash,
        params.sourcePath ?? null,
        params.title ?? null,
        params.content,
        params.sessionId ?? null,
        params.toolCallId ?? null,
      ],
    );

    const id = Number(result.lastInsertRowid);

    const rows = this.db.query<PlanRow>(
      'SELECT * FROM plans WHERE id = ?',
      [id],
    );

    return rowToPlan(rows[0]);
  }

  supersedePlan(oldId: number, newId: number): void {
    this.db.execute(
      'UPDATE plans SET superseded_by = ? WHERE id = ?',
      [newId, oldId],
    );
  }

  getPlan(id: number): Plan | null {
    const rows = this.db.query<PlanRow>(
      'SELECT * FROM plans WHERE id = ?',
      [id],
    );

    if (rows.length === 0) {
      return null;
    }

    return rowToPlan(rows[0]);
  }

  getPlansByHash(hash: string): Plan[] {
    const rows = this.db.query<PlanRow>(
      'SELECT * FROM plans WHERE content_hash = ? ORDER BY created_at',
      [hash],
    );

    return rows.map(rowToPlan);
  }

  getPlanHistory(sourcePath: string): Plan[] {
    const rows = this.db.query<PlanRow>(
      'SELECT * FROM plans WHERE source_path = ? ORDER BY created_at',
      [sourcePath],
    );

    return rows.map(rowToPlan);
  }

  getActivePlans(): Plan[] {
    const rows = this.db.query<PlanRow>(
      'SELECT * FROM plans WHERE superseded_by IS NULL ORDER BY created_at',
    );

    return rows.map(rowToPlan);
  }

  getPlanChain(planId: number): Plan[] {
    const visited = new Map<number, Plan>();

    // Start with the given plan
    const startPlan = this.getPlan(planId);
    if (!startPlan) {
      return [];
    }
    visited.set(startPlan.id, startPlan);

    // Walk backward: find plans whose superseded_by points to current
    let currentId: number = planId;
    while (true) {
      const predecessors = this.db.query<PlanRow>(
        'SELECT * FROM plans WHERE superseded_by = ?',
        [currentId],
      );
      if (predecessors.length === 0) {
        break;
      }
      const pred = rowToPlan(predecessors[0]);
      if (visited.has(pred.id)) {
        break;
      }
      visited.set(pred.id, pred);
      currentId = pred.id;
    }

    // Walk forward: follow superseded_by links from start plan
    currentId = planId;
    while (true) {
      const current = visited.get(currentId) ?? this.getPlan(currentId);
      if (!current || current.supersededBy === null) {
        break;
      }
      const nextId = current.supersededBy;
      if (visited.has(nextId)) {
        break;
      }
      const next = this.getPlan(nextId);
      if (!next) {
        break;
      }
      visited.set(next.id, next);
      currentId = nextId;
    }

    // Return all plans sorted by created_at
    return Array.from(visited.values()).sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id,
    );
  }
}
