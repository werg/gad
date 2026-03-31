import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../../../src/db/database.js';
import { DatabaseError } from '../../../src/errors.js';

describe('Database', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: Database;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-db-test-'));
    dbPath = join(tmpDir, 'test.db');
    db = new Database(dbPath);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('WAL mode', () => {
    it('should have WAL journal mode enabled', () => {
      const result = db.query<{ journal_mode: string }>(
        "PRAGMA journal_mode",
      );
      expect(result[0].journal_mode).toBe('wal');
    });
  });

  describe('foreign keys', () => {
    it('should have foreign keys enabled', () => {
      const result = db.query<{ foreign_keys: number }>(
        "PRAGMA foreign_keys",
      );
      expect(result[0].foreign_keys).toBe(1);
    });

    it('should enforce foreign key constraints', () => {
      db.execute(`
        CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT)
      `);
      db.execute(`
        CREATE TABLE child (
          id INTEGER PRIMARY KEY,
          parent_id INTEGER NOT NULL REFERENCES parent(id),
          name TEXT
        )
      `);
      db.execute('INSERT INTO parent (id, name) VALUES (1, ?)', ['parent1']);

      // Should succeed with valid FK
      db.execute('INSERT INTO child (parent_id, name) VALUES (1, ?)', ['child1']);

      // Should fail with invalid FK
      expect(() => {
        db.execute('INSERT INTO child (parent_id, name) VALUES (999, ?)', ['orphan']);
      }).toThrow(DatabaseError);
    });
  });

  describe('basic CRUD', () => {
    beforeEach(() => {
      db.execute(`
        CREATE TABLE items (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          value INTEGER
        )
      `);
    });

    it('should insert and query rows', () => {
      db.execute('INSERT INTO items (name, value) VALUES (?, ?)', ['alpha', 10]);
      db.execute('INSERT INTO items (name, value) VALUES (?, ?)', ['beta', 20]);

      const rows = db.query<{ id: number; name: string; value: number }>(
        'SELECT * FROM items ORDER BY id',
      );

      expect(rows).toHaveLength(2);
      expect(rows[0].name).toBe('alpha');
      expect(rows[0].value).toBe(10);
      expect(rows[1].name).toBe('beta');
      expect(rows[1].value).toBe(20);
    });

    it('should return changes count and lastInsertRowid on insert', () => {
      const result = db.execute(
        'INSERT INTO items (name, value) VALUES (?, ?)',
        ['gamma', 30],
      );
      expect(result.changes).toBe(1);
      expect(Number(result.lastInsertRowid)).toBeGreaterThan(0);
    });

    it('should update rows', () => {
      db.execute('INSERT INTO items (name, value) VALUES (?, ?)', ['delta', 40]);
      const result = db.execute(
        'UPDATE items SET value = ? WHERE name = ?',
        [50, 'delta'],
      );
      expect(result.changes).toBe(1);

      const rows = db.query<{ value: number }>(
        'SELECT value FROM items WHERE name = ?',
        ['delta'],
      );
      expect(rows[0].value).toBe(50);
    });

    it('should delete rows', () => {
      db.execute('INSERT INTO items (name, value) VALUES (?, ?)', ['epsilon', 60]);
      const result = db.execute('DELETE FROM items WHERE name = ?', ['epsilon']);
      expect(result.changes).toBe(1);

      const rows = db.query('SELECT * FROM items WHERE name = ?', ['epsilon']);
      expect(rows).toHaveLength(0);
    });

    it('should return empty array for query with no results', () => {
      const rows = db.query('SELECT * FROM items WHERE id = ?', [999]);
      expect(rows).toEqual([]);
    });
  });

  describe('transactions', () => {
    beforeEach(() => {
      db.execute(`
        CREATE TABLE accounts (
          id INTEGER PRIMARY KEY,
          balance INTEGER NOT NULL
        )
      `);
      db.execute('INSERT INTO accounts (id, balance) VALUES (1, 100)');
      db.execute('INSERT INTO accounts (id, balance) VALUES (2, 200)');
    });

    it('should commit on success', () => {
      db.transaction((txDb) => {
        txDb.execute('UPDATE accounts SET balance = balance - 50 WHERE id = 1');
        txDb.execute('UPDATE accounts SET balance = balance + 50 WHERE id = 2');
      });

      const rows = db.query<{ id: number; balance: number }>(
        'SELECT * FROM accounts ORDER BY id',
      );
      expect(rows[0].balance).toBe(50);
      expect(rows[1].balance).toBe(250);
    });

    it('should rollback on error', () => {
      expect(() => {
        db.transaction((txDb) => {
          txDb.execute('UPDATE accounts SET balance = balance - 50 WHERE id = 1');
          throw new Error('simulated failure');
        });
      }).toThrow();

      const rows = db.query<{ id: number; balance: number }>(
        'SELECT * FROM accounts WHERE id = 1',
      );
      // Balance should be unchanged due to rollback
      expect(rows[0].balance).toBe(100);
    });

    it('should return the value from the transaction function', () => {
      const result = db.transaction((txDb) => {
        txDb.execute('INSERT INTO accounts (id, balance) VALUES (3, 300)');
        return 'done';
      });
      expect(result).toBe('done');
    });
  });

  describe('error handling', () => {
    it('should throw DatabaseError on invalid SQL', () => {
      expect(() => {
        db.execute('INVALID SQL STATEMENT');
      }).toThrow(DatabaseError);
    });

    it('should throw DatabaseError on query with invalid SQL', () => {
      expect(() => {
        db.query('SELECT * FROM nonexistent_table');
      }).toThrow(DatabaseError);
    });
  });
});
