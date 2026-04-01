import { Database } from '../db/database.js';
import { BlobStore } from '../cas/blob-store.js';
import type { ToolCall, ToolCallRead, ToolCallMutation } from '../types.js';

export interface ToolCallHandle {
  id: number;
  recordRead(params: {
    readType?: string;
    filePath?: string;
    contentHash: string;
    content?: string;
    size?: number;
    sourceBlobHash?: string;
    startLine?: number;
    endLine?: number;
    byteOffset?: number;
    byteLength?: number;
    metadata?: Record<string, unknown>;
  }): void;
  recordMutation(params: {
    filePath: string;
    renamedFromPath?: string;
    beforeHash: string | null;
    afterHash: string | null;
    mutationType: string;
    oldString?: string;
    newString?: string;
    description?: string;
  }): void;
  complete(resultSummary?: string, completedAt?: string): void;
}

export class ToolCallTracker {
  constructor(
    private db: Database,
    private blobs: BlobStore,
  ) {}

  beginToolCall(params: {
    sessionId: string;
    turnId?: number;
    toolName: string;
    parameters?: Record<string, unknown>;
    isMutation?: boolean;
    gitBranch?: string;
    gitCommit?: string;
    startedAt?: string;
  }): ToolCallHandle {
    const now = params.startedAt ?? new Date().toISOString();
    const result = this.db.execute(
      `INSERT INTO tool_calls (session_id, turn_id, tool_name, parameters, is_mutation, started_at, git_branch, git_commit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.sessionId,
        params.turnId ?? null,
        params.toolName,
        params.parameters ? JSON.stringify(params.parameters) : null,
        params.isMutation ? 1 : 0,
        now,
        params.gitBranch ?? null,
        params.gitCommit ?? null,
      ],
    );
    const toolCallId = Number(result.lastInsertRowid);
    const db = this.db;
    const blobs = this.blobs;

    const handle: ToolCallHandle = {
      id: toolCallId,

      recordRead(readParams) {
        // If content is provided, store it in CAS and record accurate size
        let contentSize = readParams.size ?? 0;
        if (readParams.content != null) {
          blobs.store(readParams.content);
          contentSize = readParams.size ?? Buffer.byteLength(readParams.content, 'utf-8');
        }

        // Ensure the content blob exists in blobs table
        db.execute(
          `INSERT OR IGNORE INTO blobs (hash, size, created_at) VALUES (?, ?, datetime('now'))`,
          [readParams.contentHash, contentSize],
        );
        if (readParams.sourceBlobHash) {
          db.execute(
            `INSERT OR IGNORE INTO blobs (hash, size, created_at) VALUES (?, 0, datetime('now'))`,
            [readParams.sourceBlobHash],
          );
        }

        db.execute(
          `INSERT INTO tool_call_reads (tool_call_id, read_type, file_path, content_hash, source_blob_hash, start_line, end_line, byte_offset, byte_length, metadata)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            toolCallId,
            readParams.readType ?? 'file',
            readParams.filePath ?? null,
            readParams.contentHash,
            readParams.sourceBlobHash ?? null,
            readParams.startLine ?? null,
            readParams.endLine ?? null,
            readParams.byteOffset ?? null,
            readParams.byteLength ?? null,
            readParams.metadata ? JSON.stringify(readParams.metadata) : null,
          ],
        );
      },

      recordMutation(mutParams) {
        // Ensure blob entries exist for before/after hashes
        if (mutParams.beforeHash) {
          db.execute(
            `INSERT OR IGNORE INTO blobs (hash, size, created_at) VALUES (?, 0, datetime('now'))`,
            [mutParams.beforeHash],
          );
        }
        if (mutParams.afterHash) {
          db.execute(
            `INSERT OR IGNORE INTO blobs (hash, size, created_at) VALUES (?, 0, datetime('now'))`,
            [mutParams.afterHash],
          );
        }

        // Insert the mutation record
        db.execute(
          `INSERT INTO tool_call_mutations (tool_call_id, file_path, renamed_from_path, before_hash, after_hash, mutation_type, old_string, new_string, description)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            toolCallId,
            mutParams.filePath,
            mutParams.renamedFromPath ?? null,
            mutParams.beforeHash,
            mutParams.afterHash,
            mutParams.mutationType,
            mutParams.oldString ?? null,
            mutParams.newString ?? null,
            mutParams.description ?? null,
          ],
        );

        // Look up the tool call to get git_branch and session_id
        const tcRows = db.query<Record<string, unknown>>(
          `SELECT session_id, git_branch FROM tool_calls WHERE id = ?`,
          [toolCallId],
        );
        const tc = tcRows[0];
        const gitBranch = (tc['git_branch'] as string | null) ?? 'unknown';
        const sessionId = tc['session_id'] as string;

        // Update or insert tracked_files entry
        if (mutParams.renamedFromPath) {
          // Rename: tombstone the source path and create/update the destination
          db.execute(
            `UPDATE tracked_files SET current_hash = NULL, is_deleted = 1, last_modified = datetime('now')
             WHERE path = ? AND git_branch = ?`,
            [mutParams.renamedFromPath, gitBranch],
          );
          // Record a deletion file_versions entry for the old path
          db.execute(
            `INSERT INTO file_versions (path, content_hash, git_branch, session_id, tool_call_id, recorded_at)
             VALUES (?, ?, ?, ?, ?, datetime('now'))`,
            [mutParams.renamedFromPath, mutParams.beforeHash ?? mutParams.afterHash, gitBranch, sessionId, toolCallId],
          );
          // Create/update the destination path
          db.execute(
            `INSERT OR REPLACE INTO tracked_files (path, git_branch, current_hash, is_deleted, last_modified)
             VALUES (?, ?, ?, 0, datetime('now'))`,
            [mutParams.filePath, gitBranch, mutParams.afterHash],
          );
        } else if (mutParams.beforeHash === null) {
          // New file creation - insert tracked_files entry
          db.execute(
            `INSERT OR REPLACE INTO tracked_files (path, git_branch, current_hash, is_deleted, last_modified)
             VALUES (?, ?, ?, 0, datetime('now'))`,
            [mutParams.filePath, gitBranch, mutParams.afterHash],
          );
        } else {
          // Existing file modification
          const isDeleted = mutParams.afterHash === null ? 1 : 0;
          db.execute(
            `UPDATE tracked_files SET current_hash = ?, is_deleted = ?, last_modified = datetime('now')
             WHERE path = ? AND git_branch = ?`,
            [mutParams.afterHash, isDeleted, mutParams.filePath, gitBranch],
          );
        }

        // Insert file_versions entry if afterHash is present (not a deletion)
        if (mutParams.afterHash) {
          db.execute(
            `INSERT INTO file_versions (path, content_hash, git_branch, session_id, tool_call_id, recorded_at)
             VALUES (?, ?, ?, ?, ?, datetime('now'))`,
            [mutParams.filePath, mutParams.afterHash, gitBranch, sessionId, toolCallId],
          );
        }
      },

      complete(resultSummary?: string, completedAt?: string) {
        const ts = completedAt ?? new Date().toISOString();
        db.execute(
          `UPDATE tool_calls SET completed_at = ?, result_summary = ? WHERE id = ?`,
          [ts, resultSummary ?? null, toolCallId],
        );
      },
    };

    return handle;
  }

  getToolCalls(sessionId: string): ToolCall[] {
    const rows = this.db.query<Record<string, unknown>>(
      `SELECT id, session_id, turn_id, tool_name, parameters, result_summary, is_mutation, started_at, completed_at, git_branch, git_commit
       FROM tool_calls WHERE session_id = ? ORDER BY started_at`,
      [sessionId],
    );
    return rows.map((r) => this.mapToolCall(r));
  }

  getToolCall(id: number): ToolCall | null {
    const rows = this.db.query<Record<string, unknown>>(
      `SELECT id, session_id, turn_id, tool_name, parameters, result_summary, is_mutation, started_at, completed_at, git_branch, git_commit
       FROM tool_calls WHERE id = ?`,
      [id],
    );
    if (rows.length === 0) return null;
    return this.mapToolCall(rows[0]);
  }

  getReadsForToolCall(toolCallId: number): ToolCallRead[] {
    const rows = this.db.query<Record<string, unknown>>(
      `SELECT id, tool_call_id, read_type, file_path, content_hash, source_blob_hash, start_line, end_line, byte_offset, byte_length, metadata
       FROM tool_call_reads WHERE tool_call_id = ?`,
      [toolCallId],
    );
    return rows.map((r) => this.mapRead(r));
  }

  getMutationsForToolCall(toolCallId: number): ToolCallMutation[] {
    const rows = this.db.query<Record<string, unknown>>(
      `SELECT id, tool_call_id, file_path, renamed_from_path, before_hash, after_hash, mutation_type, old_string, new_string, description
       FROM tool_call_mutations WHERE tool_call_id = ?`,
      [toolCallId],
    );
    return rows.map((r) => this.mapMutation(r));
  }

  getReadsBefore(sessionId: string, beforeToolCallId: number): ToolCallRead[] {
    const rows = this.db.query<Record<string, unknown>>(
      `SELECT r.id, r.tool_call_id, r.read_type, r.file_path, r.content_hash, r.source_blob_hash,
              r.start_line, r.end_line, r.byte_offset, r.byte_length, r.metadata
       FROM tool_call_reads r
       JOIN tool_calls tc ON r.tool_call_id = tc.id
       WHERE tc.session_id = ?
         AND tc.id < ?
       ORDER BY tc.id, r.id`,
      [sessionId, beforeToolCallId],
    );
    return rows.map((r) => this.mapRead(r));
  }

  private mapToolCall(row: Record<string, unknown>): ToolCall {
    return {
      id: row['id'] as number,
      sessionId: row['session_id'] as string,
      turnId: row['turn_id'] as number | null,
      toolName: row['tool_name'] as string,
      parameters: row['parameters'] as string | null,
      resultSummary: row['result_summary'] as string | null,
      isMutation: (row['is_mutation'] as number) === 1,
      startedAt: row['started_at'] as string,
      completedAt: row['completed_at'] as string | null,
      gitBranch: row['git_branch'] as string | null,
      gitCommit: row['git_commit'] as string | null,
    };
  }

  private mapRead(row: Record<string, unknown>): ToolCallRead {
    return {
      id: row['id'] as number,
      toolCallId: row['tool_call_id'] as number,
      readType: row['read_type'] as string,
      filePath: row['file_path'] as string | null,
      contentHash: row['content_hash'] as string,
      sourceBlobHash: row['source_blob_hash'] as string | null,
      startLine: row['start_line'] as number | null,
      endLine: row['end_line'] as number | null,
      byteOffset: row['byte_offset'] as number | null,
      byteLength: row['byte_length'] as number | null,
      metadata: row['metadata'] as string | null,
    };
  }

  private mapMutation(row: Record<string, unknown>): ToolCallMutation {
    return {
      id: row['id'] as number,
      toolCallId: row['tool_call_id'] as number,
      filePath: row['file_path'] as string,
      renamedFromPath: row['renamed_from_path'] as string | null,
      beforeHash: row['before_hash'] as string | null,
      afterHash: row['after_hash'] as string | null,
      mutationType: row['mutation_type'] as string,
      oldString: row['old_string'] as string | null,
      newString: row['new_string'] as string | null,
      description: row['description'] as string | null,
    };
  }
}
