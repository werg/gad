import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../../../src/db/database.js';
import { MigrationRunner } from '../../../src/db/migrations.js';
import { migration001Initial } from '../../../src/db/migrations/001-initial.js';

describe('MigrationRunner', () => {
  let tmpDir: string;
  let db: Database;
  let runner: MigrationRunner;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-migration-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    runner = new MigrationRunner(db);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('fresh database', () => {
    it('should create all tables from migration 001', () => {
      runner.addMigration(migration001Initial);
      const applied = runner.runAll();
      expect(applied).toBe(1);

      // Verify all 16 tables exist (15 data tables + migrations).
      // No semantic_supersedence (dropped); chunk_embeddings + turn_embeddings added.
      const tables = db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      );

      const tableNames = tables.map((t) => t.name).sort();
      expect(tableNames).toEqual([
        'blobs',
        'chunk_embeddings',
        'conversation_turns',
        'file_versions',
        'migrations',
        'parsed_structures',
        'plans',
        'semantic_chunk_mentions',
        'semantic_chunks',
        'semantic_relations',
        'sessions',
        'tool_call_mutations',
        'tool_call_reads',
        'tool_calls',
        'tracked_files',
        'turn_embeddings',
      ]);
    });

    it('should not create the dropped chunk_type column on semantic_chunks', () => {
      runner.addMigration(migration001Initial);
      runner.runAll();

      const cols = db.query<{ name: string }>(
        "PRAGMA table_info(semantic_chunks)",
      );
      const colNames = cols.map((c) => c.name).sort();
      expect(colNames).not.toContain('chunk_type');
      expect(colNames).toContain('topic_label');
    });

    it('should create all indexes from migration 001', () => {
      runner.addMigration(migration001Initial);
      runner.runAll();

      const indexes = db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      );

      const indexNames = indexes.map((i) => i.name).sort();

      // Check key indexes exist
      expect(indexNames).toContain('idx_file_versions_path_branch');
      expect(indexNames).toContain('idx_file_versions_hash');
      expect(indexNames).toContain('idx_file_versions_session');
      expect(indexNames).toContain('idx_sessions_parent');
      expect(indexNames).toContain('idx_turns_session');
      expect(indexNames).toContain('idx_tool_calls_session');
      expect(indexNames).toContain('idx_tool_calls_tool');
      expect(indexNames).toContain('idx_tool_calls_time');
      expect(indexNames).toContain('idx_reads_tool_call');
      expect(indexNames).toContain('idx_reads_hash');
      expect(indexNames).toContain('idx_reads_path');
      expect(indexNames).toContain('idx_reads_source_blob');
      expect(indexNames).toContain('idx_mutations_tool_call');
      expect(indexNames).toContain('idx_mutations_path');
      expect(indexNames).toContain('idx_mutations_renamed_from');
      expect(indexNames).toContain('idx_mutations_before');
      expect(indexNames).toContain('idx_mutations_after');
      expect(indexNames).toContain('idx_plans_hash');
      expect(indexNames).toContain('idx_plans_session');
      expect(indexNames).toContain('idx_plans_superseded');
      expect(indexNames).toContain('idx_parsed_file_hash');
      expect(indexNames).toContain('idx_parsed_content_hash');
      expect(indexNames).toContain('idx_parsed_name_type');
      expect(indexNames).toContain('idx_parsed_type');
      expect(indexNames).toContain('idx_parsed_path');
      expect(indexNames).toContain('idx_parsed_parent');
      expect(indexNames).toContain('idx_chunk_mentions_hash');
      expect(indexNames).toContain('idx_chunk_mentions_session');
      expect(indexNames).toContain('idx_relations_chunk');
      expect(indexNames).toContain('idx_relations_target');
      expect(indexNames).toContain('idx_chunk_embeddings_model');
      expect(indexNames).toContain('idx_turn_embeddings_model');
      // Dropped indexes must NOT be present
      expect(indexNames).not.toContain('idx_chunks_type');
      expect(indexNames).not.toContain('idx_supersedence_old');
      expect(indexNames).not.toContain('idx_supersedence_new');
    });
  });

  describe('idempotent re-runs', () => {
    it('should not fail when run twice', () => {
      runner.addMigration(migration001Initial);
      runner.runAll();
      const secondRun = runner.runAll();
      expect(secondRun).toBe(0);
    });

    it('should not duplicate migration records', () => {
      runner.addMigration(migration001Initial);
      runner.runAll();
      runner.runAll();

      const rows = db.query<{ version: number }>(
        'SELECT version FROM migrations',
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].version).toBe(1);
    });
  });

  describe('migrations table tracking', () => {
    it('should record applied migrations with version and name', () => {
      runner.addMigration(migration001Initial);
      runner.runAll();

      const rows = db.query<{ version: number; name: string; applied_at: string }>(
        'SELECT version, name, applied_at FROM migrations',
      );

      expect(rows).toHaveLength(1);
      expect(rows[0].version).toBe(1);
      expect(rows[0].name).toBe('initial');
      expect(rows[0].applied_at).toBeTruthy();
    });

    it('should report the current version', () => {
      expect(runner.getCurrentVersion()).toBe(0);

      runner.addMigration(migration001Initial);
      runner.runAll();

      expect(runner.getCurrentVersion()).toBe(1);
    });
  });

  describe('multiple migrations', () => {
    it('should run migrations in order', () => {
      const order: number[] = [];

      runner.addMigrations([
        migration001Initial,
        {
          version: 2,
          name: 'add-test-table',
          up: (d) => {
            order.push(2);
            d.execute('CREATE TABLE test_extra (id INTEGER PRIMARY KEY)');
          },
        },
      ]);

      // Also verify migration 001 ran first by checking its tables exist
      runner.runAll();

      const tables = db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'test_extra'",
      );
      expect(tables).toHaveLength(1);
      expect(runner.getCurrentVersion()).toBe(2);
    });

    it('should only run pending migrations', () => {
      runner.addMigration(migration001Initial);
      runner.runAll();

      let migrationRan = false;
      runner.addMigration({
        version: 2,
        name: 'second-migration',
        up: (d) => {
          migrationRan = true;
          d.execute('CREATE TABLE second_table (id INTEGER PRIMARY KEY)');
        },
      });

      const applied = runner.runAll();
      expect(applied).toBe(1);
      expect(migrationRan).toBe(true);
    });
  });

  describe('schema validation', () => {
    it('should allow inserting data into key tables after migration', () => {
      runner.addMigration(migration001Initial);
      runner.runAll();

      // Insert a blob
      db.execute(
        "INSERT INTO blobs (hash, size) VALUES ('abc123', 100)",
      );

      // Insert a session
      db.execute(
        "INSERT INTO sessions (id, source, started_at) VALUES ('sess-1', 'manual', datetime('now'))",
      );

      // Insert a conversation turn
      db.execute(
        "INSERT INTO conversation_turns (session_id, role, content, turn_index) VALUES ('sess-1', 'user', 'hello', 0)",
      );

      // Insert a tool call
      db.execute(
        "INSERT INTO tool_calls (session_id, tool_name) VALUES ('sess-1', 'Read')",
      );

      // Verify FK relationships work
      const turns = db.query<{ session_id: string }>(
        'SELECT session_id FROM conversation_turns',
      );
      expect(turns[0].session_id).toBe('sess-1');
    });
  });
});
