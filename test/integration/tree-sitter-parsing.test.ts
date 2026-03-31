import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Database } from '../../src/db/database.js';
import { BlobStore } from '../../src/cas/blob-store.js';
import { MigrationRunner } from '../../src/db/migrations.js';
import { migration001Initial } from '../../src/db/migrations/001-initial.js';
import { TreeSitterParser } from '../../src/parsing/parser.js';

const GRAMMARS_DIR = join(
  fileURLToPath(import.meta.url),
  '..', '..', '..', 'grammars',
);

function grammarAvailable(language: string): boolean {
  return existsSync(join(GRAMMARS_DIR, `tree-sitter-${language}.wasm`));
}

const hasAnyGrammar =
  grammarAvailable('javascript') ||
  grammarAvailable('typescript') ||
  grammarAvailable('python');

describe.skipIf(!hasAnyGrammar)(
  'TreeSitterParser – real grammar integration',
  () => {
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
      try {
        db.close();
      } catch {
        // already closed
      }
      rmSync(tmpDir, { recursive: true, force: true });
    });

    describe.skipIf(!grammarAvailable('javascript'))('JavaScript parsing', () => {
      it('should parse a JavaScript function declaration', async () => {
        const code = `function greet(name) {\n  return "Hello, " + name;\n}\n`;
        const result = await parser.parseFileVersion({
          filePath: 'test.js',
          contentHash: 'jshash1',
          content: code,
        });

        expect(result.length).toBeGreaterThan(0);
        // The root should be a program node
        const program = result.find((r) => r.nodeType === 'program');
        expect(program).toBeDefined();
        // There should be a function_declaration
        const funcDecl = result.find(
          (r) => r.nodeType === 'function_declaration',
        );
        expect(funcDecl).toBeDefined();
        expect(funcDecl!.nodeName).toBe('greet');
      });
    });

    describe.skipIf(!grammarAvailable('typescript'))('TypeScript parsing', () => {
      it('should parse a TypeScript interface and function', async () => {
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

        const result = await parser.parseFileVersion({
          filePath: 'user.ts',
          contentHash: 'tshash1',
          content: code,
        });

        expect(result.length).toBeGreaterThan(0);
        const nodeTypes = result.map((r) => r.nodeType);
        expect(nodeTypes).toContain('program');
        // Should have an interface or interface_declaration
        const hasInterface = nodeTypes.some((t) => t.includes('interface'));
        expect(hasInterface).toBe(true);
        // Should have a function declaration
        const hasFunction = nodeTypes.some((t) => t.includes('function'));
        expect(hasFunction).toBe(true);
      });
    });

    describe.skipIf(!grammarAvailable('python'))('Python parsing', () => {
      it('should parse a Python function', async () => {
        const code = `def hello(name):\n    print(f"Hello, {name}")\n`;
        const result = await parser.parseFileVersion({
          filePath: 'hello.py',
          contentHash: 'pyhash1',
          content: code,
        });

        expect(result.length).toBeGreaterThan(0);
        const funcDef = result.find((r) => r.nodeType === 'function_definition');
        expect(funcDef).toBeDefined();
        expect(funcDef!.nodeName).toBe('hello');
      });
    });

    it('should persist structures to the database', async () => {
      // Use whichever language grammar is available
      let filePath: string;
      let code: string;
      let language: string;

      if (grammarAvailable('javascript')) {
        filePath = 'test.js';
        code = 'function foo() { return 1; }';
        language = 'javascript';
      } else if (grammarAvailable('typescript')) {
        filePath = 'test.ts';
        code = 'function foo(): number { return 1; }';
        language = 'typescript';
      } else {
        filePath = 'test.py';
        code = 'def foo():\n    return 1\n';
        language = 'python';
      }

      const contentHash = 'persist_test_hash';

      // Ensure blob row exists for FK
      db.execute(
        'INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)',
        [contentHash, code.length],
      );

      const result = await parser.parseFileVersion({
        filePath,
        contentHash,
        content: code,
        language,
      });

      expect(result.length).toBeGreaterThan(0);

      // Verify the structures are in the database
      const dbRows = parser.getStructures(contentHash);
      expect(dbRows.length).toBe(result.length);
      expect(dbRows[0].fileContentHash).toBe(contentHash);
    });
  },
);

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
    try {
      db.close();
    } catch {
      // already closed
    }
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

describe('TreeSitterParser – grammar auto-download', () => {
  let tmpDir: string;
  let db: Database;
  let blobs: BlobStore;
  let parser: TreeSitterParser;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-ts-download-'));
    db = new Database(join(tmpDir, 'test.db'));
    blobs = new BlobStore(join(tmpDir, 'blobs'));

    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    parser = new TreeSitterParser(db, blobs);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should download grammar from CDN when not available locally', async () => {
    // Attempt to fetch the JavaScript grammar from the CDN to verify the
    // download mechanism works.  If the network is unavailable we skip
    // gracefully rather than failing.
    let hasNetwork = true;
    try {
      const probe = await fetch(
        'https://tree-sitter.github.io/tree-sitter-javascript/tree-sitter-javascript.wasm',
        { method: 'HEAD' },
      );
      if (!probe.ok) hasNetwork = false;
    } catch {
      hasNetwork = false;
    }

    if (!hasNetwork) {
      // Cannot reach CDN – skip gracefully
      console.log('Skipping grammar download test: no network access');
      return;
    }

    // Use a temporary GAD_GRAMMAR_DIR pointing to an empty dir so existing
    // local grammars are not found, forcing a download.
    const emptyGrammarDir = join(tmpDir, 'empty-grammars');
    mkdtempSync(emptyGrammarDir + '-');
    const origDir = process.env.GAD_GRAMMAR_DIR;
    process.env.GAD_GRAMMAR_DIR = join(tmpDir, 'nonexistent-grammars');

    try {
      const contentHash = 'download_test_hash';
      const code = 'function hello() { return 42; }';

      // Ensure blob row exists for FK
      db.execute(
        'INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)',
        [contentHash, code.length],
      );

      const result = await parser.parseFileVersion({
        filePath: 'test.js',
        contentHash,
        content: code,
        language: 'javascript',
      });

      // The parser should have auto-downloaded the grammar and parsed
      expect(result.length).toBeGreaterThan(0);
      const program = result.find((r) => r.nodeType === 'program');
      expect(program).toBeDefined();
    } finally {
      if (origDir !== undefined) {
        process.env.GAD_GRAMMAR_DIR = origDir;
      } else {
        delete process.env.GAD_GRAMMAR_DIR;
      }
    }
  });
});
