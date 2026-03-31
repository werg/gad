import BetterSqlite3 from 'better-sqlite3';
import { DatabaseError } from '../errors.js';

export interface ExecuteResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export class Database {
  private db: BetterSqlite3.Database;

  constructor(dbPath: string, options?: { busyTimeout?: number }) {
    try {
      this.db = new BetterSqlite3(dbPath);
    } catch (err) {
      throw new DatabaseError(
        `Failed to open database at ${dbPath}: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }

    const busyTimeout = options?.busyTimeout ?? 5000;

    // Enable WAL mode for concurrent reads
    this.db.pragma('journal_mode = WAL');

    // Set busy timeout for lock contention
    this.db.pragma(`busy_timeout = ${busyTimeout}`);

    // Enable foreign key enforcement
    this.db.pragma('foreign_keys = ON');
  }

  /**
   * Run a SELECT query and return all matching rows.
   */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[] {
    try {
      const stmt = this.db.prepare(sql);
      return (params ? stmt.all(...params) : stmt.all()) as T[];
    } catch (err) {
      throw new DatabaseError(
        `Query failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  /**
   * Execute a non-SELECT statement (INSERT, UPDATE, DELETE, CREATE, etc.).
   */
  execute(sql: string, params?: unknown[]): ExecuteResult {
    try {
      const stmt = this.db.prepare(sql);
      const result = params ? stmt.run(...params) : stmt.run();
      return {
        changes: result.changes,
        lastInsertRowid: result.lastInsertRowid,
      };
    } catch (err) {
      throw new DatabaseError(
        `Execute failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  /**
   * Run a function inside a SQLite transaction. Automatically commits
   * on success, rolls back on error.
   */
  transaction<T>(fn: (db: Database) => T): T {
    const txn = this.db.transaction(() => fn(this));
    try {
      return txn();
    } catch (err) {
      throw new DatabaseError(
        `Transaction failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  /**
   * Close the database connection.
   */
  close(): void {
    try {
      this.db.close();
    } catch (err) {
      throw new DatabaseError(
        `Failed to close database: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  /**
   * Get the underlying better-sqlite3 instance (for advanced use).
   */
  get raw(): BetterSqlite3.Database {
    return this.db;
  }
}
