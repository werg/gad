import { describe, it, expect, afterEach } from 'vitest';
import { createTestGad } from '../helpers/test-gad.js';
import { writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Database } from '../../src/db/database.js';
import { BlobStore } from '../../src/cas/blob-store.js';
import { MigrationRunner } from '../../src/db/migrations.js';
import { migration001Initial } from '../../src/db/migrations/001-initial.js';
import { TreeSitterParser } from '../../src/parsing/parser.js';

describe('Performance benchmarks', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => cleanup?.());

  it('should snapshot 1000 files in under 10 seconds', () => {
    // Generate 1000 small files in a temp repo
    const files: Record<string, string> = {};
    for (let i = 0; i < 1000; i++) {
      files[`src/file-${i}.ts`] = `export const value${i} = ${i};\n`;
    }
    const ctx = createTestGad(files);
    cleanup = ctx.cleanup;

    const start = performance.now();
    const versions = ctx.gad.snapshotAll(Object.keys(files));
    const elapsed = performance.now() - start;

    expect(versions.length).toBe(1000);
    expect(elapsed).toBeLessThan(10000);
    console.log(`  Snapshot 1000 files: ${elapsed.toFixed(0)}ms`);
  });

  it('should query file history with 5000 versions in under 1 second', () => {
    // Create a single file and snapshot it, then create 5000 more versions
    const ctx = createTestGad({ 'src/main.ts': 'initial' });
    cleanup = ctx.cleanup;

    // Snapshot the initial version
    ctx.gad.snapshotFile('src/main.ts');

    const session = ctx.gad.createSession({ source: 'manual' });
    for (let i = 0; i < 5000; i++) {
      const content = `version ${i}`;
      writeFileSync(join(ctx.repoPath, 'src/main.ts'), content);
      ctx.gad.snapshotFile('src/main.ts', { sessionId: session.id });
    }

    const start = performance.now();
    const history = ctx.gad.getFileHistory('src/main.ts');
    const elapsed = performance.now() - start;

    expect(history.length).toBe(5001); // initial + 5000 versions
    expect(elapsed).toBeLessThan(1000);
    console.log(`  Query 5000 versions: ${elapsed.toFixed(0)}ms`);
  });

  it('should walk semantic graph with 1000 chunks in under 2 seconds', () => {
    const ctx = createTestGad({});
    cleanup = ctx.cleanup;

    // Create 1000 chunks with chain relations
    const hashes: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const chunk = ctx.gad.createChunk({
        content: `Goal ${i}: implement feature ${i}`,
        chunkType: 'goal',
      });
      hashes.push(chunk.contentHash);

      // Link each chunk to a shared target
      ctx.gad.relateChunk(chunk.contentHash, 'blob', 'shared-target-hash');
    }

    const start = performance.now();
    const graph = ctx.gad.walkDependencies(hashes[0], { maxDepth: 3 });
    const elapsed = performance.now() - start;

    expect(graph.nodes.size).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(2000);
    console.log(`  Walk 1000-chunk graph: ${elapsed.toFixed(0)}ms`);
  });
});

const GRAMMARS_DIR = join(
  fileURLToPath(import.meta.url),
  '..', '..', '..', 'grammars',
);

function grammarAvailable(language: string): boolean {
  return existsSync(join(GRAMMARS_DIR, `tree-sitter-${language}.wasm`));
}

describe.skipIf(!grammarAvailable('typescript'))(
  'Tree-sitter benchmark',
  () => {
    let tmpDir: string;
    let db: Database;
    let blobs: BlobStore;
    let parser: TreeSitterParser;

    afterEach(() => {
      try { db?.close(); } catch { /* */ }
      if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    });

    it('should parse 100 TypeScript files with tree-sitter in under 30 seconds', async () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'gad-ts-bench-'));
      db = new Database(join(tmpDir, 'bench.db'));
      blobs = new BlobStore(join(tmpDir, 'blobs'));

      const runner = new MigrationRunner(db);
      runner.addMigration(migration001Initial);
      runner.runAll();

      parser = new TreeSitterParser(db, blobs);

      // Generate 100 small TypeScript files
      const files: Array<{ path: string; hash: string; content: string }> = [];
      for (let i = 0; i < 100; i++) {
        const content = [
          `export interface Item${i} {`,
          `  id: number;`,
          `  name: string;`,
          `  value: number;`,
          `}`,
          ``,
          `export function create${i}(name: string, value: number): Item${i} {`,
          `  return { id: ${i}, name, value };`,
          `}`,
          ``,
          `export function validate${i}(item: Item${i}): boolean {`,
          `  return item.id >= 0 && item.name.length > 0 && item.value >= 0;`,
          `}`,
        ].join('\n');
        const hash = `bench-hash-${i}`;
        files.push({ path: `src/module-${i}.ts`, hash, content });
      }

      const start = performance.now();
      for (const file of files) {
        await parser.parseFileVersion({
          filePath: file.path,
          contentHash: file.hash,
          content: file.content,
          language: 'typescript',
        });
      }
      const elapsed = performance.now() - start;

      expect(elapsed).toBeLessThan(30000);
      console.log(`  Parse 100 TypeScript files: ${elapsed.toFixed(0)}ms`);

      // Verify all files were parsed
      for (const file of files) {
        const structures = parser.getStructures(file.hash);
        expect(structures.length).toBeGreaterThan(0);
      }
    });
  },
);
