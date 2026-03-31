import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../../src/db/database.js';
import { BlobStore } from '../../src/cas/blob-store.js';
import { MigrationRunner } from '../../src/db/migrations.js';
import { migration001Initial } from '../../src/db/migrations/001-initial.js';

export interface TestDb {
  db: Database;
  blobs: BlobStore;
  tmpDir: string;
  cleanup: () => void;
}

export function createTestDb(): TestDb {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gad-test-'));
  const dbPath = join(tmpDir, 'test.db');
  const blobsDir = join(tmpDir, 'blobs');

  const db = new Database(dbPath);
  const blobs = new BlobStore(blobsDir);

  const runner = new MigrationRunner(db);
  runner.addMigration(migration001Initial);
  runner.runAll();

  return {
    db,
    blobs,
    tmpDir,
    cleanup: () => {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}
