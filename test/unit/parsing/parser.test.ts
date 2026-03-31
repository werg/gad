import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../../../src/db/database.js';
import { BlobStore } from '../../../src/cas/blob-store.js';
import { MigrationRunner } from '../../../src/db/migrations.js';
import { migration001Initial } from '../../../src/db/migrations/001-initial.js';
import { TreeSitterParser } from '../../../src/parsing/parser.js';

describe('TreeSitterParser', () => {
  let tmpDir: string;
  let db: Database;
  let blobs: BlobStore;
  let parser: TreeSitterParser;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-parser-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    blobs = new BlobStore(join(tmpDir, 'blobs'));

    // Run migrations to create the parsed_structures table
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

  describe('parseFileVersion – graceful degradation', () => {
    it('should return empty array when grammar WASM is unavailable', async () => {
      const result = await parser.parseFileVersion({
        filePath: 'test.ts',
        contentHash: 'abc123',
        content: 'const x = 1;',
      });
      expect(result).toEqual([]);
    });

    it('should return empty array for unknown language', async () => {
      const result = await parser.parseFileVersion({
        filePath: 'test.unknown',
        contentHash: 'abc123',
        content: 'some content',
      });
      expect(result).toEqual([]);
    });

    it('should accept an explicit language parameter', async () => {
      const result = await parser.parseFileVersion({
        filePath: 'noextension',
        contentHash: 'abc123',
        content: 'fn main() {}',
        language: 'rust',
      });
      // Will return empty because no WASM grammar is available
      expect(result).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // The following tests pre-populate the database to exercise the query
  // methods without depending on WASM grammars.
  // -------------------------------------------------------------------------

  function insertStructure(overrides: Partial<{
    file_content_hash: string;
    file_path: string;
    language: string;
    node_type: string;
    node_name: string | null;
    content_hash: string;
    content_size: number;
    start_byte: number;
    end_byte: number;
    start_row: number;
    start_col: number;
    end_row: number;
    end_col: number;
    parent_node_id: number | null;
    depth: number;
  }> = {}): number {
    const defaults = {
      file_content_hash: 'filehash1',
      file_path: 'src/example.ts',
      language: 'typescript',
      node_type: 'function_declaration',
      node_name: null as string | null,
      content_hash: 'nodehash1',
      content_size: 100,
      start_byte: 0,
      end_byte: 100,
      start_row: 0,
      start_col: 0,
      end_row: 5,
      end_col: 0,
      parent_node_id: null as number | null,
      depth: 0,
    };
    const row = { ...defaults, ...overrides };

    // Ensure the blob reference exists so FK doesn't fail
    db.execute(
      `INSERT OR IGNORE INTO blobs (hash, size) VALUES (?, ?)`,
      [row.file_content_hash, 0],
    );

    const result = db.execute(
      `INSERT INTO parsed_structures
         (file_content_hash, file_path, language, node_type, node_name,
          content_hash, content_size, start_byte, end_byte,
          start_row, start_col, end_row, end_col,
          parent_node_id, depth)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.file_content_hash,
        row.file_path,
        row.language,
        row.node_type,
        row.node_name,
        row.content_hash,
        row.content_size,
        row.start_byte,
        row.end_byte,
        row.start_row,
        row.start_col,
        row.end_row,
        row.end_col,
        row.parent_node_id,
        row.depth,
      ],
    );
    return Number(result.lastInsertRowid);
  }

  describe('getStructures', () => {
    it('should return structures by file content hash', () => {
      insertStructure({ file_content_hash: 'hash_a', node_type: 'program', node_name: null, depth: 0 });
      insertStructure({ file_content_hash: 'hash_a', node_type: 'function_declaration', node_name: 'foo', depth: 1 });
      insertStructure({ file_content_hash: 'hash_b', node_type: 'program', node_name: null, depth: 0 });

      const results = parser.getStructures('hash_a');
      expect(results).toHaveLength(2);
      expect(results.every((r) => r.fileContentHash === 'hash_a')).toBe(true);
    });

    it('should filter by node types', () => {
      insertStructure({ file_content_hash: 'hash_c', node_type: 'program', depth: 0 });
      insertStructure({ file_content_hash: 'hash_c', node_type: 'function_declaration', depth: 1 });
      insertStructure({ file_content_hash: 'hash_c', node_type: 'class_declaration', depth: 1 });

      const results = parser.getStructures('hash_c', {
        nodeTypes: ['function_declaration', 'class_declaration'],
      });
      expect(results).toHaveLength(2);
      expect(results.some((r) => r.nodeType === 'function_declaration')).toBe(true);
      expect(results.some((r) => r.nodeType === 'class_declaration')).toBe(true);
    });

    it('should filter by min and max depth', () => {
      insertStructure({ file_content_hash: 'hash_d', node_type: 'program', depth: 0 });
      insertStructure({ file_content_hash: 'hash_d', node_type: 'function_declaration', depth: 1 });
      insertStructure({ file_content_hash: 'hash_d', node_type: 'identifier', depth: 2 });
      insertStructure({ file_content_hash: 'hash_d', node_type: 'block', depth: 3 });

      const results = parser.getStructures('hash_d', { minDepth: 1, maxDepth: 2 });
      expect(results).toHaveLength(2);
      expect(results.every((r) => r.depth >= 1 && r.depth <= 2)).toBe(true);
    });

    it('should return empty array when no matches found', () => {
      const results = parser.getStructures('nonexistent_hash');
      expect(results).toEqual([]);
    });

    it('should correctly map snake_case columns to camelCase', () => {
      insertStructure({
        file_content_hash: 'hash_e',
        file_path: 'src/test.ts',
        language: 'typescript',
        node_type: 'function_declaration',
        node_name: 'myFunc',
        content_hash: 'chash1',
        content_size: 50,
        start_byte: 10,
        end_byte: 60,
        start_row: 2,
        start_col: 4,
        end_row: 8,
        end_col: 1,
        depth: 1,
      });

      const [result] = parser.getStructures('hash_e');
      expect(result.fileContentHash).toBe('hash_e');
      expect(result.filePath).toBe('src/test.ts');
      expect(result.language).toBe('typescript');
      expect(result.nodeType).toBe('function_declaration');
      expect(result.nodeName).toBe('myFunc');
      expect(result.contentHash).toBe('chash1');
      expect(result.contentSize).toBe(50);
      expect(result.startByte).toBe(10);
      expect(result.endByte).toBe(60);
      expect(result.startRow).toBe(2);
      expect(result.startCol).toBe(4);
      expect(result.endRow).toBe(8);
      expect(result.endCol).toBe(1);
      expect(result.depth).toBe(1);
    });
  });

  describe('findByName', () => {
    it('should find structures by node name', () => {
      insertStructure({ node_name: 'myFunction', node_type: 'function_declaration' });
      insertStructure({ node_name: 'myClass', node_type: 'class_declaration' });
      insertStructure({ node_name: 'myFunction', node_type: 'function_declaration', file_path: 'src/other.ts' });

      const results = parser.findByName('myFunction');
      expect(results).toHaveLength(2);
      expect(results.every((r) => r.nodeName === 'myFunction')).toBe(true);
    });

    it('should filter by node type', () => {
      insertStructure({ node_name: 'init', node_type: 'function_declaration' });
      insertStructure({ node_name: 'init', node_type: 'method_definition' });

      const results = parser.findByName('init', { nodeType: 'method_definition' });
      expect(results).toHaveLength(1);
      expect(results[0].nodeType).toBe('method_definition');
    });

    it('should filter by file path', () => {
      insertStructure({ node_name: 'render', file_path: 'src/a.ts' });
      insertStructure({ node_name: 'render', file_path: 'src/b.ts' });

      const results = parser.findByName('render', { filePath: 'src/a.ts' });
      expect(results).toHaveLength(1);
      expect(results[0].filePath).toBe('src/a.ts');
    });

    it('should return empty array when name not found', () => {
      const results = parser.findByName('nonexistent');
      expect(results).toEqual([]);
    });
  });

  describe('findByContentHash', () => {
    it('should find structures with identical content hash', () => {
      insertStructure({
        content_hash: 'same_content_hash',
        file_content_hash: 'file_v1',
        file_path: 'src/a.ts',
      });
      insertStructure({
        content_hash: 'same_content_hash',
        file_content_hash: 'file_v2',
        file_path: 'src/a.ts',
      });
      insertStructure({
        content_hash: 'different_hash',
        file_content_hash: 'file_v3',
      });

      const results = parser.findByContentHash('same_content_hash');
      expect(results).toHaveLength(2);
      expect(results.every((r) => r.contentHash === 'same_content_hash')).toBe(true);
    });

    it('should return empty array when hash not found', () => {
      const results = parser.findByContentHash('no_such_hash');
      expect(results).toEqual([]);
    });
  });

  describe('getStructuresInRange', () => {
    it('should return structures overlapping the given line range', () => {
      const fileHash = 'range_test_hash';
      // Lines 0-5
      insertStructure({ file_content_hash: fileHash, start_row: 0, end_row: 5, node_name: 'a' });
      // Lines 3-10
      insertStructure({ file_content_hash: fileHash, start_row: 3, end_row: 10, node_name: 'b' });
      // Lines 12-20
      insertStructure({ file_content_hash: fileHash, start_row: 12, end_row: 20, node_name: 'c' });
      // Lines 18-25
      insertStructure({ file_content_hash: fileHash, start_row: 18, end_row: 25, node_name: 'd' });

      // Query lines 4-15 => should match a (0-5), b (3-10), c (12-20)
      const results = parser.getStructuresInRange(fileHash, 4, 15);
      expect(results).toHaveLength(3);
      const names = results.map((r) => r.nodeName);
      expect(names).toContain('a');
      expect(names).toContain('b');
      expect(names).toContain('c');
      expect(names).not.toContain('d');
    });

    it('should return structures that exactly touch the boundary', () => {
      const fileHash = 'boundary_hash';
      insertStructure({ file_content_hash: fileHash, start_row: 5, end_row: 10 });

      // Query starting at end_row of the structure
      const results = parser.getStructuresInRange(fileHash, 10, 15);
      expect(results).toHaveLength(1);
    });

    it('should return empty array when no overlap', () => {
      const fileHash = 'no_overlap_hash';
      insertStructure({ file_content_hash: fileHash, start_row: 0, end_row: 5 });

      const results = parser.getStructuresInRange(fileHash, 10, 20);
      expect(results).toEqual([]);
    });

    it('should only match structures for the given file hash', () => {
      insertStructure({ file_content_hash: 'hash_x', start_row: 0, end_row: 100 });
      insertStructure({ file_content_hash: 'hash_y', start_row: 0, end_row: 100 });

      const results = parser.getStructuresInRange('hash_x', 0, 100);
      expect(results).toHaveLength(1);
      expect(results[0].fileContentHash).toBe('hash_x');
    });
  });

  describe('parseFileVersion – DB dedup', () => {
    it('should skip reparsing when structures already exist in DB', async () => {
      const contentHash = 'existing_hash';
      // Pre-populate the DB with a structure for this contentHash
      insertStructure({
        file_content_hash: contentHash,
        file_path: 'src/example.ts',
        node_type: 'program',
        node_name: null,
        depth: 0,
      });

      // Even though we pass content that could be parsed, parseFileVersion
      // should return the existing structures without reparsing.
      const result = await parser.parseFileVersion({
        filePath: 'src/example.ts',
        contentHash,
        content: 'const x = 1;',
        language: 'typescript',
      });

      expect(result).toHaveLength(1);
      expect(result[0].fileContentHash).toBe(contentHash);
      expect(result[0].nodeType).toBe('program');
    });
  });

  describe('parseFileVersion – tree cache', () => {
    it('should cache parsed trees for reuse', async () => {
      const contentHash = 'cache_test_hash';
      const content = 'const x = 1;';

      // Spy on db.execute to count INSERT calls
      const executeSpy = vi.spyOn(db, 'execute');

      // First parse – will fail because no WASM grammar, but the DB-check
      // and caching logic still runs.  To test caching properly, we
      // pre-populate the DB after the first call and verify the second call
      // returns from the DB cache (not re-inserting).
      const result1 = await parser.parseFileVersion({
        filePath: 'test.ts',
        contentHash,
        content,
        language: 'typescript',
      });

      // Without grammar WASM, result is empty
      expect(result1).toEqual([]);

      // Now insert a structure manually (simulating a previous successful parse)
      insertStructure({
        file_content_hash: contentHash,
        file_path: 'test.ts',
        node_type: 'program',
        node_name: null,
        depth: 0,
      });

      executeSpy.mockClear();

      // Second call should find existing structures and skip parsing
      const result2 = await parser.parseFileVersion({
        filePath: 'test.ts',
        contentHash,
        content,
        language: 'typescript',
      });

      expect(result2).toHaveLength(1);
      expect(result2[0].nodeType).toBe('program');

      // db.execute (used for INSERTs) should NOT have been called –
      // only db.query (used by getStructures) should have run.
      expect(executeSpy).not.toHaveBeenCalled();

      executeSpy.mockRestore();
    });
  });
});
