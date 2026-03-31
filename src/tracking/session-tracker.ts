import { Database } from '../db/database.js';
import { randomUUID } from 'node:crypto';
import type { Session, ConversationTurn } from '../types.js';

export class SessionTracker {
  constructor(private db: Database) {}

  createSession(params: {
    id?: string;
    parentSessionId?: string;
    source: string;
    projectPath?: string;
    gitBranch?: string;
    metadata?: Record<string, unknown>;
  }): Session {
    const id = params.id ?? randomUUID();
    const now = new Date().toISOString();
    this.db.execute(
      `INSERT INTO sessions (id, parent_session_id, source, project_path, git_branch, started_at, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        params.parentSessionId ?? null,
        params.source,
        params.projectPath ?? null,
        params.gitBranch ?? null,
        now,
        params.metadata ? JSON.stringify(params.metadata) : null,
      ],
    );
    return this.getSession(id)!;
  }

  recordTurn(params: {
    sessionId: string;
    role: string;
    content: string;
    contentFormat?: string;
    turnIndex: number;
    tokenCount?: number;
  }): ConversationTurn {
    const now = new Date().toISOString();
    const result = this.db.execute(
      `INSERT INTO conversation_turns (session_id, role, content, content_format, turn_index, token_count, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        params.sessionId,
        params.role,
        params.content,
        params.contentFormat ?? 'text',
        params.turnIndex,
        params.tokenCount ?? null,
        now,
      ],
    );
    const id = Number(result.lastInsertRowid);
    return this.getTurn(id)!;
  }

  endSession(sessionId: string): void {
    const now = new Date().toISOString();
    this.db.execute(
      `UPDATE sessions SET ended_at = ? WHERE id = ?`,
      [now, sessionId],
    );
  }

  reopenSession(sessionId: string): void {
    this.db.execute(
      `UPDATE sessions SET ended_at = NULL WHERE id = ?`,
      [sessionId],
    );
  }

  getSession(id: string): Session | null {
    const rows = this.db.query<Record<string, unknown>>(
      `SELECT id, parent_session_id, source, project_path, git_branch, started_at, ended_at, metadata
       FROM sessions WHERE id = ?`,
      [id],
    );
    if (rows.length === 0) return null;
    return this.mapSession(rows[0]);
  }

  getSessions(opts?: {
    source?: string;
    branch?: string;
    since?: string;
  }): Session[] {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (opts?.source) {
      conditions.push('source = ?');
      params.push(opts.source);
    }
    if (opts?.branch) {
      conditions.push('git_branch = ?');
      params.push(opts.branch);
    }
    if (opts?.since) {
      conditions.push('started_at >= ?');
      params.push(opts.since);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db.query<Record<string, unknown>>(
      `SELECT id, parent_session_id, source, project_path, git_branch, started_at, ended_at, metadata
       FROM sessions ${where} ORDER BY started_at`,
      params,
    );
    return rows.map((r) => this.mapSession(r));
  }

  getTurns(sessionId: string): ConversationTurn[] {
    const rows = this.db.query<Record<string, unknown>>(
      `SELECT id, session_id, role, content, content_format, turn_index, token_count, timestamp
       FROM conversation_turns WHERE session_id = ? ORDER BY turn_index`,
      [sessionId],
    );
    return rows.map((r) => this.mapTurn(r));
  }

  private getTurn(id: number): ConversationTurn | null {
    const rows = this.db.query<Record<string, unknown>>(
      `SELECT id, session_id, role, content, content_format, turn_index, token_count, timestamp
       FROM conversation_turns WHERE id = ?`,
      [id],
    );
    if (rows.length === 0) return null;
    return this.mapTurn(rows[0]);
  }

  private mapSession(row: Record<string, unknown>): Session {
    return {
      id: row['id'] as string,
      parentSessionId: row['parent_session_id'] as string | null,
      source: row['source'] as string,
      projectPath: row['project_path'] as string | null,
      gitBranch: row['git_branch'] as string | null,
      startedAt: row['started_at'] as string,
      endedAt: row['ended_at'] as string | null,
      metadata: row['metadata'] as string | null,
    };
  }

  private mapTurn(row: Record<string, unknown>): ConversationTurn {
    return {
      id: row['id'] as number,
      sessionId: row['session_id'] as string,
      role: row['role'] as string,
      content: row['content'] as string,
      contentFormat: row['content_format'] as string,
      turnIndex: row['turn_index'] as number,
      tokenCount: row['token_count'] as number | null,
      timestamp: row['timestamp'] as string,
    };
  }
}
