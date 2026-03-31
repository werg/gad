import { Database } from './database.js';
import { MigrationError } from '../errors.js';

export interface Migration {
  version: number;
  name: string;
  up: (db: Database) => void;
}

export class MigrationRunner {
  private migrations: Migration[] = [];

  constructor(private db: Database) {}

  /**
   * Register a migration. Migrations must be added in version order.
   */
  addMigration(migration: Migration): void {
    this.migrations.push(migration);
    this.migrations.sort((a, b) => a.version - b.version);
  }

  /**
   * Register multiple migrations.
   */
  addMigrations(migrations: Migration[]): void {
    for (const m of migrations) {
      this.addMigration(m);
    }
  }

  /**
   * Ensure the migrations tracking table exists.
   */
  private ensureMigrationsTable(): void {
    this.db.execute(`
      CREATE TABLE IF NOT EXISTS migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
  }

  /**
   * Get the set of already-applied migration versions.
   */
  private getAppliedVersions(): Set<number> {
    const rows = this.db.query<{ version: number }>(
      'SELECT version FROM migrations ORDER BY version',
    );
    return new Set(rows.map((r) => r.version));
  }

  /**
   * Run all pending migrations in order.
   * Returns the number of migrations applied.
   */
  runAll(): number {
    this.ensureMigrationsTable();
    const applied = this.getAppliedVersions();
    let count = 0;

    for (const migration of this.migrations) {
      if (applied.has(migration.version)) {
        continue;
      }

      this.db.transaction((db) => {
        try {
          migration.up(db);
        } catch (err) {
          throw new MigrationError(
            `Migration ${migration.version} (${migration.name}) failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
            migration.version,
          );
        }

        db.execute(
          'INSERT INTO migrations (version, name) VALUES (?, ?)',
          [migration.version, migration.name],
        );
      });

      count++;
    }

    return count;
  }

  /**
   * Get the current schema version (highest applied migration).
   */
  getCurrentVersion(): number {
    this.ensureMigrationsTable();
    const rows = this.db.query<{ version: number }>(
      'SELECT MAX(version) as version FROM migrations',
    );
    return rows[0]?.version ?? 0;
  }
}
