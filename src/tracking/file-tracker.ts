import { Database } from '../db/database.js';
import { BlobStore } from '../cas/blob-store.js';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createPatch } from 'diff';
import fg from 'fast-glob';
import type { TrackedFile, FileVersion } from '../types.js';
import { BlobNotFoundError } from '../errors.js';
import { getCurrentBranch, getCurrentCommit } from '../git/context.js';

export class FileTracker {
  constructor(
    private db: Database,
    private blobs: BlobStore,
    private repoPath: string,
  ) {}

  snapshotFile(
    filePath: string,
    opts?: {
      sessionId?: string;
      toolCallId?: number;
      gitBranch?: string;
      gitCommit?: string;
    },
  ): FileVersion {
    const fullPath = join(this.repoPath, filePath);

    // 1. Read file content from disk
    const content = readFileSync(fullPath, 'utf-8');

    // 2. Hash and store in blob store
    const contentHash = this.blobs.store(content);

    // 3. Resolve git context (needed for duplicate check)
    const gitBranch =
      opts?.gitBranch ?? getCurrentBranch(this.repoPath) ?? 'unknown';
    const gitCommit =
      opts?.gitCommit ?? getCurrentCommit(this.repoPath) ?? null;

    // 4. Check if latest version already has this hash — skip if unchanged
    const existing = this.db.query<{
      id: number;
      path: string;
      content_hash: string;
      git_branch: string;
      git_commit: string | null;
      session_id: string | null;
      tool_call_id: number | null;
      recorded_at: string;
    }>(
      `SELECT * FROM file_versions WHERE path = ? AND git_branch = ?
       ORDER BY id DESC LIMIT 1`,
      [filePath, gitBranch],
    );
    if (existing.length > 0 && existing[0].content_hash === contentHash) {
      // File unchanged — return existing version without creating a duplicate
      return {
        id: existing[0].id,
        path: existing[0].path,
        contentHash: existing[0].content_hash,
        gitBranch: existing[0].git_branch,
        gitCommit: existing[0].git_commit,
        sessionId: existing[0].session_id,
        toolCallId: existing[0].tool_call_id,
        recordedAt: existing[0].recorded_at,
      };
    }

    // 5. Get file stats
    const stat = statSync(fullPath);
    const fsMtime = Math.floor(stat.mtimeMs);

    // 7. Register blob in blobs table
    const size = Buffer.byteLength(content, 'utf-8');
    this.db.execute(
      'INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)',
      [contentHash, size],
    );

    // 8. Insert file_versions row
    const result = this.db.execute(
      `INSERT INTO file_versions (path, content_hash, git_branch, git_commit, session_id, tool_call_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        filePath,
        contentHash,
        gitBranch,
        gitCommit,
        opts?.sessionId ?? null,
        opts?.toolCallId ?? null,
      ],
    );

    // 9. Upsert tracked_files
    this.db.execute(
      `INSERT OR REPLACE INTO tracked_files (path, git_branch, current_hash, is_deleted, last_modified, fs_mtime)
       VALUES (?, ?, ?, 0, datetime('now'), ?)`,
      [filePath, gitBranch, contentHash, fsMtime],
    );

    // 10. Read back the file_version row to get recorded_at
    const rows = this.db.query<{
      id: number;
      path: string;
      content_hash: string;
      git_branch: string;
      git_commit: string | null;
      session_id: string | null;
      tool_call_id: number | null;
      recorded_at: string;
    }>('SELECT * FROM file_versions WHERE id = ?', [
      Number(result.lastInsertRowid),
    ]);

    const row = rows[0];
    return {
      id: row.id,
      path: row.path,
      contentHash: row.content_hash,
      gitBranch: row.git_branch,
      gitCommit: row.git_commit,
      sessionId: row.session_id,
      toolCallId: row.tool_call_id,
      recordedAt: row.recorded_at,
    };
  }

  getTrackedFile(path: string, branch?: string): TrackedFile | null {
    const gitBranch =
      branch ?? getCurrentBranch(this.repoPath) ?? 'unknown';

    const rows = this.db.query<{
      path: string;
      git_branch: string;
      current_hash: string | null;
      is_deleted: number;
      last_modified: string;
      fs_mtime: number | null;
    }>(
      'SELECT * FROM tracked_files WHERE path = ? AND git_branch = ?',
      [path, gitBranch],
    );

    if (rows.length === 0) {
      return null;
    }

    const row = rows[0];
    return {
      path: row.path,
      gitBranch: row.git_branch,
      currentHash: row.current_hash,
      isDeleted: row.is_deleted === 1,
      lastModified: row.last_modified,
      fsMtime: row.fs_mtime,
    };
  }

  getTrackedFiles(branch?: string): TrackedFile[] {
    const gitBranch =
      branch ?? getCurrentBranch(this.repoPath) ?? 'unknown';

    const rows = this.db.query<{
      path: string;
      git_branch: string;
      current_hash: string | null;
      is_deleted: number;
      last_modified: string;
      fs_mtime: number | null;
    }>('SELECT * FROM tracked_files WHERE git_branch = ?', [gitBranch]);

    return rows.map((row) => ({
      path: row.path,
      gitBranch: row.git_branch,
      currentHash: row.current_hash,
      isDeleted: row.is_deleted === 1,
      lastModified: row.last_modified,
      fsMtime: row.fs_mtime,
    }));
  }

  getFileHistory(
    path: string,
    opts?: {
      branch?: string;
      limit?: number;
      since?: string;
    },
  ): FileVersion[] {
    const conditions: string[] = ['path = ?'];
    const params: unknown[] = [path];

    if (opts?.branch) {
      conditions.push('git_branch = ?');
      params.push(opts.branch);
    }

    if (opts?.since) {
      conditions.push('recorded_at >= ?');
      params.push(opts.since);
    }

    let sql = `SELECT * FROM file_versions WHERE ${conditions.join(' AND ')} ORDER BY recorded_at ASC`;

    if (opts?.limit) {
      sql += ' LIMIT ?';
      params.push(opts.limit);
    }

    const rows = this.db.query<{
      id: number;
      path: string;
      content_hash: string;
      git_branch: string;
      git_commit: string | null;
      session_id: string | null;
      tool_call_id: number | null;
      recorded_at: string;
    }>(sql, params);

    return rows.map((row) => ({
      id: row.id,
      path: row.path,
      contentHash: row.content_hash,
      gitBranch: row.git_branch,
      gitCommit: row.git_commit,
      sessionId: row.session_id,
      toolCallId: row.tool_call_id,
      recordedAt: row.recorded_at,
    }));
  }

  diffVersions(hashA: string, hashB: string): string {
    const contentA = this.blobs.retrieveString(hashA);
    if (contentA === null) {
      throw new BlobNotFoundError(hashA);
    }

    const contentB = this.blobs.retrieveString(hashB);
    if (contentB === null) {
      throw new BlobNotFoundError(hashB);
    }

    return createPatch('file', contentA, contentB);
  }

  snapshotAll(
    patterns: string[],
    ignorePatterns: string[],
  ): FileVersion[] {
    // Use fast-glob to find matching files relative to repoPath
    const files = fg.sync(patterns, {
      cwd: this.repoPath,
      ignore: ignorePatterns,
      dot: false,
      onlyFiles: true,
      followSymbolicLinks: false,
    });

    const versions: FileVersion[] = [];
    for (const filePath of files) {
      try {
        const version = this.snapshotFile(filePath);
        versions.push(version);
      } catch {
        // Skip files that can't be read (binary, permissions, etc.)
      }
    }
    return versions;
  }
}
