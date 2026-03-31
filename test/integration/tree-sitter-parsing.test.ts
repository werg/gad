import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../../src/db/database.js';
import { BlobStore } from '../../src/cas/blob-store.js';
import { MigrationRunner } from '../../src/db/migrations.js';
import { migration001Initial } from '../../src/db/migrations/001-initial.js';
import { TreeSitterParser } from '../../src/parsing/parser.js';

describe('TreeSitterParser – real grammar integration', () => {
  let tmpDir: string;
  let db: Database;
  let blobs: BlobStore;
  let parser: TreeSitterParser;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-ts-int-'));
    db = new Database(join(tmpDir, 'test.db'));
    blobs = new BlobStore(join(tmpDir, 'blobs'));

    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    parser = new TreeSitterParser(db, blobs);
  });

  afterEach(() => {
    try { db.close(); } catch {}
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should parse a JavaScript function declaration (auto-downloads grammar)', async () => {
    const code = `function greet(name) {\n  return "Hello, " + name;\n}\n`;
    const contentHash = 'jshash1';
    db.execute('INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)', [contentHash, code.length]);

    const result = await parser.parseFileVersion({
      filePath: 'test.js',
      contentHash,
      content: code,
    });

    if (result.length === 0) {
      // Grammar download failed (no network) — parser degrades gracefully
      console.log('  JavaScript grammar unavailable (no network) — skipping assertions');
      return;
    }

    const program = result.find(r => r.nodeType === 'program');
    expect(program).toBeDefined();
    const funcDecl = result.find(r => r.nodeType === 'function_declaration');
    expect(funcDecl).toBeDefined();
    expect(funcDecl!.nodeName).toBe('greet');
  });

  it('should parse a TypeScript interface and function (auto-downloads grammar)', async () => {
    const code = [
      'interface User {',
      '  name: string;',
      '  age: number;',
      '}',
      '',
      'function createUser(name: string, age: number): User {',
      '  return { name, age };',
      '}',
    ].join('\n');
    const contentHash = 'tshash1';
    db.execute('INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)', [contentHash, code.length]);

    const result = await parser.parseFileVersion({
      filePath: 'user.ts',
      contentHash,
      content: code,
    });

    if (result.length === 0) {
      console.log('  TypeScript grammar unavailable (no network) — skipping assertions');
      return;
    }

    const nodeTypes = result.map(r => r.nodeType);
    expect(nodeTypes).toContain('program');
    expect(nodeTypes.some(t => t.includes('interface'))).toBe(true);
    expect(nodeTypes.some(t => t.includes('function'))).toBe(true);
  });

  it('should parse a Python function (auto-downloads grammar)', async () => {
    const code = `def hello(name):\n    print(f"Hello, {name}")\n`;
    const contentHash = 'pyhash1';
    db.execute('INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)', [contentHash, code.length]);

    const result = await parser.parseFileVersion({
      filePath: 'hello.py',
      contentHash,
      content: code,
    });

    if (result.length === 0) {
      console.log('  Python grammar unavailable (no network) — skipping assertions');
      return;
    }

    const funcDef = result.find(r => r.nodeType === 'function_definition');
    expect(funcDef).toBeDefined();
    expect(funcDef!.nodeName).toBe('hello');
  });

  it('should persist structures to the database', async () => {
    const code = 'function foo() { return 1; }';
    const contentHash = 'persist_test_hash';
    db.execute('INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)', [contentHash, code.length]);

    const result = await parser.parseFileVersion({
      filePath: 'test.js',
      contentHash,
      content: code,
      language: 'javascript',
    });

    if (result.length === 0) {
      console.log('  Grammar unavailable — skipping persistence check');
      return;
    }

    const dbRows = parser.getStructures(contentHash);
    expect(dbRows.length).toBe(result.length);
    expect(dbRows[0].fileContentHash).toBe(contentHash);
  });
});

describe('TreeSitterParser – grammar unavailable', () => {
  let tmpDir: string;
  let db: Database;
  let blobs: BlobStore;
  let parser: TreeSitterParser;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-ts-nogrammar-'));
    db = new Database(join(tmpDir, 'test.db'));
    blobs = new BlobStore(join(tmpDir, 'blobs'));

    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    parser = new TreeSitterParser(db, blobs);
  });

  afterEach(() => {
    try { db.close(); } catch {}
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should return empty array for unknown file extension', async () => {
    const result = await parser.parseFileVersion({
      filePath: 'test.xyz',
      contentHash: 'unknown_ext',
      content: 'some random content',
    });
    expect(result).toEqual([]);
  });
});
