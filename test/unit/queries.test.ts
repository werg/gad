import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { Database } from '../../src/db/database.js';
import { MigrationRunner } from '../../src/db/migrations.js';
import { migration001Initial } from '../../src/db/migrations/001-initial.js';
import {
  getAssumptionsForChange,
  getChangeContext,
  getFunctionHistory,
  detectMoves,
  getRelatedChunks,
  findPotentialContradictions,
  getSessionTimeline,
  getFileTimeline,
  getSupersedenceHistory,
} from '../../src/queries.js';

function hash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Shared test-data helpers.
 * All insert helpers work directly against the DB so queries.ts tests
 * stay independent of tracker classes.
 */
function insertBlob(db: Database, content: string): string {
  const h = hash(content);
  db.execute(
    `INSERT OR IGNORE INTO blobs (hash, size, created_at) VALUES (?, ?, datetime('now'))`,
    [h, content.length],
  );
  return h;
}

function insertSession(db: Database, id: string): void {
  db.execute(
    `INSERT INTO sessions (id, source, started_at) VALUES (?, 'test', datetime('now'))`,
    [id],
  );
}

function insertTurn(
  db: Database,
  sessionId: string,
  opts: { role: string; content: string; turnIndex: number; timestamp?: string },
): number {
  const ts = opts.timestamp ?? '2025-01-01T00:00:00';
  const result = db.execute(
    `INSERT INTO conversation_turns (session_id, role, content, content_format, turn_index, timestamp)
     VALUES (?, ?, ?, 'text', ?, ?)`,
    [sessionId, opts.role, opts.content, opts.turnIndex, ts],
  );
  return Number(result.lastInsertRowid);
}

function insertToolCall(
  db: Database,
  sessionId: string,
  opts: {
    toolName: string;
    isMutation?: boolean;
    startedAt?: string;
    gitBranch?: string;
    turnId?: number;
  },
): number {
  const result = db.execute(
    `INSERT INTO tool_calls (session_id, turn_id, tool_name, is_mutation, started_at, git_branch)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      sessionId,
      opts.turnId ?? null,
      opts.toolName,
      opts.isMutation ? 1 : 0,
      opts.startedAt ?? '2025-01-01T00:00:00',
      opts.gitBranch ?? null,
    ],
  );
  return Number(result.lastInsertRowid);
}

function insertRead(
  db: Database,
  toolCallId: number,
  opts: { filePath?: string; contentHash: string },
): number {
  const result = db.execute(
    `INSERT INTO tool_call_reads (tool_call_id, read_type, file_path, content_hash)
     VALUES (?, 'file', ?, ?)`,
    [toolCallId, opts.filePath ?? null, opts.contentHash],
  );
  return Number(result.lastInsertRowid);
}

function insertMutation(
  db: Database,
  toolCallId: number,
  opts: {
    filePath: string;
    beforeHash?: string | null;
    afterHash?: string | null;
    mutationType: string;
  },
): number {
  const result = db.execute(
    `INSERT INTO tool_call_mutations (tool_call_id, file_path, before_hash, after_hash, mutation_type)
     VALUES (?, ?, ?, ?, ?)`,
    [
      toolCallId,
      opts.filePath,
      opts.beforeHash ?? null,
      opts.afterHash ?? null,
      opts.mutationType,
    ],
  );
  return Number(result.lastInsertRowid);
}

function insertPlan(
  db: Database,
  opts: {
    sessionId: string;
    title: string;
    content: string;
    createdAt?: string;
    supersededBy?: number | null;
    toolCallId?: number | null;
  },
): number {
  const contentHash = insertBlob(db, opts.content);
  const result = db.execute(
    `INSERT INTO plans (content_hash, title, content, session_id, tool_call_id, created_at, superseded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      contentHash,
      opts.title,
      opts.content,
      opts.sessionId,
      opts.toolCallId ?? null,
      opts.createdAt ?? '2025-01-01T00:00:00',
      opts.supersededBy ?? null,
    ],
  );
  return Number(result.lastInsertRowid);
}

function insertFileVersion(
  db: Database,
  opts: {
    path: string;
    contentHash: string;
    gitBranch: string;
    sessionId?: string | null;
    toolCallId?: number | null;
    recordedAt?: string;
  },
): number {
  const result = db.execute(
    `INSERT INTO file_versions (path, content_hash, git_branch, session_id, tool_call_id, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      opts.path,
      opts.contentHash,
      opts.gitBranch,
      opts.sessionId ?? null,
      opts.toolCallId ?? null,
      opts.recordedAt ?? '2025-01-01T00:00:00',
    ],
  );
  return Number(result.lastInsertRowid);
}

function insertParsedStructure(
  db: Database,
  opts: {
    fileContentHash: string;
    filePath: string;
    language?: string;
    nodeType: string;
    nodeName: string;
    contentHash: string;
    contentSize: number;
  },
): number {
  const result = db.execute(
    `INSERT INTO parsed_structures
       (file_content_hash, file_path, language, node_type, node_name, content_hash, content_size,
        start_byte, end_byte, start_row, start_col, end_row, end_col, depth)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, 0, 0, 0)`,
    [
      opts.fileContentHash,
      opts.filePath,
      opts.language ?? 'typescript',
      opts.nodeType,
      opts.nodeName,
      opts.contentHash,
      opts.contentSize,
      opts.contentSize,
    ],
  );
  return Number(result.lastInsertRowid);
}

function insertSemanticChunk(
  db: Database,
  opts: {
    content: string;
    chunkType?: string;
    firstSeenAt?: string;
  },
): string {
  const h = hash(opts.content);
  db.execute(
    `INSERT OR IGNORE INTO semantic_chunks (content_hash, content, chunk_type, first_seen_at)
     VALUES (?, ?, ?, ?)`,
    [h, opts.content, opts.chunkType ?? null, opts.firstSeenAt ?? '2025-01-01T00:00:00'],
  );
  return h;
}

function insertSemanticRelation(
  db: Database,
  chunkHash: string,
  targetType: string,
  targetHash: string,
): void {
  db.execute(
    `INSERT INTO semantic_relations (chunk_hash, target_type, target_hash, created_at)
     VALUES (?, ?, ?, datetime('now'))`,
    [chunkHash, targetType, targetHash],
  );
}

function insertSupersedence(db: Database, oldHash: string, newHash: string): void {
  db.execute(
    `INSERT INTO semantic_supersedence (old_hash, new_hash, created_at) VALUES (?, ?, datetime('now'))`,
    [oldHash, newHash],
  );
}

// ── Test suite ──────────────────────────────────────────────────────

describe('Query helpers', () => {
  let tmpDir: string;
  let db: Database;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-queries-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // ── getAssumptionsForChange ─────────────────────────────────────

  describe('getAssumptionsForChange', () => {
    it('returns reads from the same session that occurred before the given tool call', () => {
      insertSession(db, 'sess1');

      const blobHash = insertBlob(db, 'file content');
      const tc1 = insertToolCall(db, 'sess1', { toolName: 'Read', startedAt: '2025-01-01T00:01:00' });
      insertRead(db, tc1, { filePath: '/a.ts', contentHash: blobHash });

      const tc2 = insertToolCall(db, 'sess1', { toolName: 'Read', startedAt: '2025-01-01T00:02:00' });
      insertRead(db, tc2, { filePath: '/b.ts', contentHash: blobHash });

      const tc3 = insertToolCall(db, 'sess1', { toolName: 'Edit', isMutation: true, startedAt: '2025-01-01T00:03:00' });

      const results = getAssumptionsForChange(db, tc3);
      expect(results).toHaveLength(2);
      expect(results[0].read.filePath).toBe('/a.ts');
      expect(results[1].read.filePath).toBe('/b.ts');

      // Verify the toolCall mapping
      expect(results[0].toolCall.id).toBe(tc1);
      expect(results[0].toolCall.toolName).toBe('Read');
      expect(results[1].toolCall.id).toBe(tc2);
    });

    it('returns empty array when there are no prior reads', () => {
      insertSession(db, 'sess1');
      const tc1 = insertToolCall(db, 'sess1', { toolName: 'Edit', isMutation: true });

      const results = getAssumptionsForChange(db, tc1);
      expect(results).toEqual([]);
    });

    it('does not include reads from other sessions', () => {
      insertSession(db, 'sess1');
      insertSession(db, 'sess2');

      const blobHash = insertBlob(db, 'content');
      const otherTc = insertToolCall(db, 'sess2', { toolName: 'Read' });
      insertRead(db, otherTc, { filePath: '/other.ts', contentHash: blobHash });

      const tc = insertToolCall(db, 'sess1', { toolName: 'Edit', isMutation: true });

      const results = getAssumptionsForChange(db, tc);
      expect(results).toEqual([]);
    });
  });

  // ── getChangeContext ────────────────────────────────────────────

  describe('getChangeContext', () => {
    it('returns mutation, prior reads, conversation, and plans', () => {
      insertSession(db, 'sess1');

      // Conversation turns
      insertTurn(db, 'sess1', { role: 'user', content: 'make a change', turnIndex: 0 });
      insertTurn(db, 'sess1', { role: 'assistant', content: 'ok', turnIndex: 1 });

      // A read tool call
      const blobA = insertBlob(db, 'file A content');
      const tc1 = insertToolCall(db, 'sess1', { toolName: 'Read', startedAt: '2025-01-01T00:01:00' });
      insertRead(db, tc1, { filePath: '/a.ts', contentHash: blobA });

      // A mutation tool call
      const blobBefore = insertBlob(db, 'before');
      const blobAfter = insertBlob(db, 'after');
      const tc2 = insertToolCall(db, 'sess1', { toolName: 'Edit', isMutation: true, startedAt: '2025-01-01T00:02:00' });
      insertMutation(db, tc2, {
        filePath: '/b.ts',
        beforeHash: blobBefore,
        afterHash: blobAfter,
        mutationType: 'edit',
      });

      // A plan
      insertPlan(db, {
        sessionId: 'sess1',
        title: 'Plan A',
        content: 'do stuff',
      });

      const ctx = getChangeContext(db, tc2);

      expect(ctx.mutation).not.toBeNull();
      expect(ctx.mutation!.filePath).toBe('/b.ts');
      expect(ctx.mutation!.mutationType).toBe('edit');

      expect(ctx.priorReads).toHaveLength(1);
      expect(ctx.priorReads[0].filePath).toBe('/a.ts');

      expect(ctx.conversationContext).toHaveLength(2);
      expect(ctx.conversationContext[0].role).toBe('user');
      expect(ctx.conversationContext[1].role).toBe('assistant');

      expect(ctx.activePlans).toHaveLength(1);
      expect(ctx.activePlans[0].title).toBe('Plan A');
    });

    it('returns null mutation for a non-mutation tool call', () => {
      insertSession(db, 'sess1');
      const tc = insertToolCall(db, 'sess1', { toolName: 'Read' });

      const ctx = getChangeContext(db, tc);
      expect(ctx.mutation).toBeNull();
    });

    it('excludes superseded plans', () => {
      insertSession(db, 'sess1');
      const tc = insertToolCall(db, 'sess1', { toolName: 'Edit', isMutation: true });

      const planId = insertPlan(db, {
        sessionId: 'sess1',
        title: 'Old Plan',
        content: 'old',
      });
      insertPlan(db, {
        sessionId: 'sess1',
        title: 'New Plan',
        content: 'new',
        supersededBy: null,
      });
      // Supersede the old plan
      db.execute('UPDATE plans SET superseded_by = ? WHERE id = ?', [planId + 1, planId]);

      const ctx = getChangeContext(db, tc);
      expect(ctx.activePlans).toHaveLength(1);
      expect(ctx.activePlans[0].title).toBe('New Plan');
    });
  });

  // ── getFunctionHistory ──────────────────────────────────────────

  describe('getFunctionHistory', () => {
    it('finds structures by name across versions', () => {
      insertSession(db, 'sess1');

      // Version 1 of the file
      const blob1 = insertBlob(db, 'function doThing() { v1 }');
      insertFileVersion(db, {
        path: 'src/foo.ts',
        contentHash: blob1,
        gitBranch: 'main',
        sessionId: 'sess1',
        recordedAt: '2025-01-01T00:01:00',
      });
      const structHash1 = insertBlob(db, 'doThing body v1');
      insertParsedStructure(db, {
        fileContentHash: blob1,
        filePath: 'src/foo.ts',
        nodeType: 'function_declaration',
        nodeName: 'doThing',
        contentHash: structHash1,
        contentSize: 100,
      });

      // Version 2 of the file
      const blob2 = insertBlob(db, 'function doThing() { v2 }');
      insertFileVersion(db, {
        path: 'src/foo.ts',
        contentHash: blob2,
        gitBranch: 'main',
        sessionId: 'sess1',
        recordedAt: '2025-01-01T00:02:00',
      });
      const structHash2 = insertBlob(db, 'doThing body v2');
      insertParsedStructure(db, {
        fileContentHash: blob2,
        filePath: 'src/foo.ts',
        nodeType: 'function_declaration',
        nodeName: 'doThing',
        contentHash: structHash2,
        contentSize: 110,
      });

      const results = getFunctionHistory(db, 'doThing');
      expect(results).toHaveLength(2);
      expect(results[0].structure.nodeName).toBe('doThing');
      expect(results[0].fileVersion.path).toBe('src/foo.ts');
      expect(results[1].structure.contentHash).toBe(structHash2);
    });

    it('filters by nodeType', () => {
      insertSession(db, 'sess1');
      const blob = insertBlob(db, 'class MyClass {}');
      insertFileVersion(db, {
        path: 'src/bar.ts',
        contentHash: blob,
        gitBranch: 'main',
        recordedAt: '2025-01-01T00:01:00',
      });

      const fnHash = insertBlob(db, 'fn body');
      insertParsedStructure(db, {
        fileContentHash: blob,
        filePath: 'src/bar.ts',
        nodeType: 'function_declaration',
        nodeName: 'MyClass',
        contentHash: fnHash,
        contentSize: 80,
      });
      const classHash = insertBlob(db, 'class body');
      insertParsedStructure(db, {
        fileContentHash: blob,
        filePath: 'src/bar.ts',
        nodeType: 'class_declaration',
        nodeName: 'MyClass',
        contentHash: classHash,
        contentSize: 90,
      });

      const onlyClasses = getFunctionHistory(db, 'MyClass', {
        nodeType: 'class_declaration',
      });
      expect(onlyClasses).toHaveLength(1);
      expect(onlyClasses[0].structure.nodeType).toBe('class_declaration');
    });

    it('filters by branch', () => {
      insertSession(db, 'sess1');
      const blob = insertBlob(db, 'function x() {}');

      insertFileVersion(db, {
        path: 'src/x.ts',
        contentHash: blob,
        gitBranch: 'main',
        recordedAt: '2025-01-01T00:01:00',
      });
      insertFileVersion(db, {
        path: 'src/x.ts',
        contentHash: blob,
        gitBranch: 'feature',
        recordedAt: '2025-01-01T00:02:00',
      });

      const structHash = insertBlob(db, 'x body');
      insertParsedStructure(db, {
        fileContentHash: blob,
        filePath: 'src/x.ts',
        nodeType: 'function_declaration',
        nodeName: 'x',
        contentHash: structHash,
        contentSize: 60,
      });

      const mainOnly = getFunctionHistory(db, 'x', { branch: 'main' });
      expect(mainOnly).toHaveLength(1);
      expect(mainOnly[0].fileVersion.gitBranch).toBe('main');
    });
  });

  // ── detectMoves ─────────────────────────────────────────────────

  describe('detectMoves', () => {
    it('finds structures with the same content hash in different files', () => {
      insertSession(db, 'sess1');

      const blob1 = insertBlob(db, 'file1 content');
      const blob2 = insertBlob(db, 'file2 content');
      const sharedBodyHash = insertBlob(db, 'shared function body that is long enough');

      insertFileVersion(db, {
        path: 'src/old.ts',
        contentHash: blob1,
        gitBranch: 'main',
        recordedAt: '2025-01-01T00:01:00',
      });
      insertFileVersion(db, {
        path: 'src/new.ts',
        contentHash: blob2,
        gitBranch: 'main',
        recordedAt: '2025-01-01T00:02:00',
      });

      insertParsedStructure(db, {
        fileContentHash: blob1,
        filePath: 'src/old.ts',
        nodeType: 'function_declaration',
        nodeName: 'myFunc',
        contentHash: sharedBodyHash,
        contentSize: 60,
      });
      insertParsedStructure(db, {
        fileContentHash: blob2,
        filePath: 'src/new.ts',
        nodeType: 'function_declaration',
        nodeName: 'myFunc',
        contentHash: sharedBodyHash,
        contentSize: 60,
      });

      const moves = detectMoves(db);
      expect(moves).toHaveLength(1);
      expect(moves[0].contentHash).toBe(sharedBodyHash);
      expect(moves[0].occurrences).toHaveLength(2);

      const paths = moves[0].occurrences.map((o) => o.fileVersion.path);
      expect(paths).toContain('src/old.ts');
      expect(paths).toContain('src/new.ts');
    });

    it('respects minContentSize', () => {
      insertSession(db, 'sess1');
      const blob1 = insertBlob(db, 'f1');
      const blob2 = insertBlob(db, 'f2');
      const tinyHash = insertBlob(db, 'tiny');

      insertFileVersion(db, { path: 'a.ts', contentHash: blob1, gitBranch: 'main' });
      insertFileVersion(db, { path: 'b.ts', contentHash: blob2, gitBranch: 'main' });

      insertParsedStructure(db, {
        fileContentHash: blob1,
        filePath: 'a.ts',
        nodeType: 'function_declaration',
        nodeName: 'small',
        contentHash: tinyHash,
        contentSize: 10,
      });
      insertParsedStructure(db, {
        fileContentHash: blob2,
        filePath: 'b.ts',
        nodeType: 'function_declaration',
        nodeName: 'small',
        contentHash: tinyHash,
        contentSize: 10,
      });

      // Default minContentSize is 50, these are only 10
      const moves = detectMoves(db);
      expect(moves).toHaveLength(0);

      // With lower threshold
      const movesLow = detectMoves(db, { minContentSize: 5 });
      expect(movesLow).toHaveLength(1);
    });
  });

  // ── getRelatedChunks ────────────────────────────────────────────

  describe('getRelatedChunks', () => {
    it('finds chunks related to a file via blob relations', () => {
      insertSession(db, 'sess1');
      const blobHash = insertBlob(db, 'file content');
      insertFileVersion(db, {
        path: 'src/target.ts',
        contentHash: blobHash,
        gitBranch: 'main',
      });

      const chunkHash = insertSemanticChunk(db, { content: 'note about target' });
      insertSemanticRelation(db, chunkHash, 'blob', blobHash);

      const chunks = getRelatedChunks(db, 'src/target.ts');
      expect(chunks).toHaveLength(1);
      expect(chunks[0].content).toBe('note about target');
    });

    it('excludes superseded chunks by default', () => {
      insertSession(db, 'sess1');
      const blobHash = insertBlob(db, 'file');
      insertFileVersion(db, { path: 'f.ts', contentHash: blobHash, gitBranch: 'main' });

      const oldChunkHash = insertSemanticChunk(db, { content: 'old note' });
      const newChunkHash = insertSemanticChunk(db, { content: 'new note' });

      insertSemanticRelation(db, oldChunkHash, 'blob', blobHash);
      insertSemanticRelation(db, newChunkHash, 'blob', blobHash);
      insertSupersedence(db, oldChunkHash, newChunkHash);

      const chunks = getRelatedChunks(db, 'f.ts');
      expect(chunks).toHaveLength(1);
      expect(chunks[0].content).toBe('new note');

      // With includeSuperseded
      const allChunks = getRelatedChunks(db, 'f.ts', { includeSuperseded: true });
      expect(allChunks).toHaveLength(2);
    });

    it('filters by chunkTypes', () => {
      insertSession(db, 'sess1');
      const blobHash = insertBlob(db, 'f content');
      insertFileVersion(db, { path: 'g.ts', contentHash: blobHash, gitBranch: 'main' });

      const noteHash = insertSemanticChunk(db, { content: 'a note', chunkType: 'note' });
      const decisionHash = insertSemanticChunk(db, { content: 'a decision', chunkType: 'decision' });

      insertSemanticRelation(db, noteHash, 'blob', blobHash);
      insertSemanticRelation(db, decisionHash, 'blob', blobHash);

      const notes = getRelatedChunks(db, 'g.ts', { chunkTypes: ['note'] });
      expect(notes).toHaveLength(1);
      expect(notes[0].chunkType).toBe('note');
    });
  });

  // ── findPotentialContradictions ─────────────────────────────────

  describe('findPotentialContradictions', () => {
    it('finds chunk pairs sharing targets', () => {
      const blobHash = insertBlob(db, 'shared target');

      const chunkA = insertSemanticChunk(db, { content: 'chunk alpha' });
      const chunkB = insertSemanticChunk(db, { content: 'chunk beta' });

      insertSemanticRelation(db, chunkA, 'blob', blobHash);
      insertSemanticRelation(db, chunkB, 'blob', blobHash);

      const contradictions = findPotentialContradictions(db);
      expect(contradictions).toHaveLength(1);
      expect(contradictions[0].overlapCount).toBe(1);
      expect(contradictions[0].sharedTargets).toHaveLength(1);
      expect(contradictions[0].sharedTargets[0].targetHash).toBe(blobHash);

      // Check that both chunks are present (order may vary by hash sort)
      const hashes = [contradictions[0].chunkA.contentHash, contradictions[0].chunkB.contentHash];
      expect(hashes).toContain(chunkA);
      expect(hashes).toContain(chunkB);
    });

    it('respects minOverlap', () => {
      const blob1 = insertBlob(db, 'target1');
      const blob2 = insertBlob(db, 'target2');

      const chunkA = insertSemanticChunk(db, { content: 'chunk A for overlap' });
      const chunkB = insertSemanticChunk(db, { content: 'chunk B for overlap' });

      // Share two targets
      insertSemanticRelation(db, chunkA, 'blob', blob1);
      insertSemanticRelation(db, chunkB, 'blob', blob1);
      insertSemanticRelation(db, chunkA, 'blob', blob2);
      insertSemanticRelation(db, chunkB, 'blob', blob2);

      // minOverlap = 2: should match
      const results2 = findPotentialContradictions(db, { minOverlap: 2 });
      expect(results2).toHaveLength(1);
      expect(results2[0].overlapCount).toBe(2);

      // minOverlap = 3: should not match
      const results3 = findPotentialContradictions(db, { minOverlap: 3 });
      expect(results3).toHaveLength(0);
    });

    it('excludes superseded chunks', () => {
      const blobHash = insertBlob(db, 'shared');
      const chunkOld = insertSemanticChunk(db, { content: 'old chunk for contradiction' });
      const chunkNew = insertSemanticChunk(db, { content: 'new chunk for contradiction' });
      const chunkOther = insertSemanticChunk(db, { content: 'other chunk for contradiction' });

      insertSemanticRelation(db, chunkOld, 'blob', blobHash);
      insertSemanticRelation(db, chunkNew, 'blob', blobHash);
      insertSemanticRelation(db, chunkOther, 'blob', blobHash);

      // Supersede chunkOld
      insertSupersedence(db, chunkOld, chunkNew);

      const results = findPotentialContradictions(db);
      // Only chunkNew and chunkOther should form a pair
      expect(results).toHaveLength(1);
      const hashes = [results[0].chunkA.contentHash, results[0].chunkB.contentHash];
      expect(hashes).not.toContain(chunkOld);
      expect(hashes).toContain(chunkNew);
      expect(hashes).toContain(chunkOther);
    });
  });

  // ── getSessionTimeline ──────────────────────────────────────────

  describe('getSessionTimeline', () => {
    it('returns interleaved turns, tool calls, and plans sorted by timestamp', () => {
      insertSession(db, 'sess1');

      insertTurn(db, 'sess1', {
        role: 'user',
        content: 'hello',
        turnIndex: 0,
        timestamp: '2025-01-01T00:00:01',
      });

      const blobHash = insertBlob(db, 'read content');
      const tc1 = insertToolCall(db, 'sess1', {
        toolName: 'Read',
        startedAt: '2025-01-01T00:00:02',
      });
      insertRead(db, tc1, { filePath: '/a.ts', contentHash: blobHash });

      insertPlan(db, {
        sessionId: 'sess1',
        title: 'Plan',
        content: 'plan content',
        createdAt: '2025-01-01T00:00:03',
      });

      insertTurn(db, 'sess1', {
        role: 'assistant',
        content: 'done',
        turnIndex: 1,
        timestamp: '2025-01-01T00:00:04',
      });

      const timeline = getSessionTimeline(db, 'sess1');
      expect(timeline).toHaveLength(4);

      expect(timeline[0].type).toBe('turn');
      expect(timeline[1].type).toBe('tool_call');
      expect(timeline[2].type).toBe('plan');
      expect(timeline[3].type).toBe('turn');

      // Check tool_call has reads
      const tcEntry = timeline[1] as any;
      expect(tcEntry.reads).toHaveLength(1);
      expect(tcEntry.reads[0].filePath).toBe('/a.ts');
      expect(tcEntry.mutations).toHaveLength(0);
    });

    it('includes mutations on tool calls', () => {
      insertSession(db, 'sess1');

      const blobBefore = insertBlob(db, 'before content');
      const blobAfter = insertBlob(db, 'after content');
      const tc = insertToolCall(db, 'sess1', {
        toolName: 'Edit',
        isMutation: true,
        startedAt: '2025-01-01T00:00:01',
      });
      insertMutation(db, tc, {
        filePath: '/file.ts',
        beforeHash: blobBefore,
        afterHash: blobAfter,
        mutationType: 'edit',
      });

      const timeline = getSessionTimeline(db, 'sess1');
      expect(timeline).toHaveLength(1);

      const entry = timeline[0] as any;
      expect(entry.type).toBe('tool_call');
      expect(entry.mutations).toHaveLength(1);
      expect(entry.mutations[0].filePath).toBe('/file.ts');
    });
  });

  // ── getFileTimeline ─────────────────────────────────────────────

  describe('getFileTimeline', () => {
    it('returns versions with associated tool calls and mutations', () => {
      insertSession(db, 'sess1');

      const blob1 = insertBlob(db, 'version 1');
      const blob2 = insertBlob(db, 'version 2');

      const tc1 = insertToolCall(db, 'sess1', {
        toolName: 'Write',
        isMutation: true,
        startedAt: '2025-01-01T00:01:00',
      });
      insertMutation(db, tc1, {
        filePath: 'src/file.ts',
        beforeHash: null,
        afterHash: blob1,
        mutationType: 'create',
      });
      insertFileVersion(db, {
        path: 'src/file.ts',
        contentHash: blob1,
        gitBranch: 'main',
        sessionId: 'sess1',
        toolCallId: tc1,
        recordedAt: '2025-01-01T00:01:00',
      });

      const tc2 = insertToolCall(db, 'sess1', {
        toolName: 'Edit',
        isMutation: true,
        startedAt: '2025-01-01T00:02:00',
      });
      insertMutation(db, tc2, {
        filePath: 'src/file.ts',
        beforeHash: blob1,
        afterHash: blob2,
        mutationType: 'edit',
      });
      insertFileVersion(db, {
        path: 'src/file.ts',
        contentHash: blob2,
        gitBranch: 'main',
        sessionId: 'sess1',
        toolCallId: tc2,
        recordedAt: '2025-01-01T00:02:00',
      });

      const timeline = getFileTimeline(db, 'src/file.ts');
      expect(timeline).toHaveLength(2);

      expect(timeline[0].version.contentHash).toBe(blob1);
      expect(timeline[0].toolCall).toBeDefined();
      expect(timeline[0].toolCall!.toolName).toBe('Write');
      expect(timeline[0].mutation).toBeDefined();
      expect(timeline[0].mutation!.mutationType).toBe('create');

      expect(timeline[1].version.contentHash).toBe(blob2);
      expect(timeline[1].toolCall!.toolName).toBe('Edit');
      expect(timeline[1].mutation!.mutationType).toBe('edit');
    });

    it('filters by branch', () => {
      insertSession(db, 'sess1');
      const blob = insertBlob(db, 'content');

      insertFileVersion(db, { path: 'x.ts', contentHash: blob, gitBranch: 'main', recordedAt: '2025-01-01T00:01:00' });
      insertFileVersion(db, { path: 'x.ts', contentHash: blob, gitBranch: 'feature', recordedAt: '2025-01-01T00:02:00' });

      const mainOnly = getFileTimeline(db, 'x.ts', { branch: 'main' });
      expect(mainOnly).toHaveLength(1);
      expect(mainOnly[0].version.gitBranch).toBe('main');
    });

    it('returns version without toolCall when tool_call_id is null', () => {
      const blob = insertBlob(db, 'snapshot');
      insertFileVersion(db, {
        path: 'y.ts',
        contentHash: blob,
        gitBranch: 'main',
        recordedAt: '2025-01-01T00:01:00',
      });

      const timeline = getFileTimeline(db, 'y.ts');
      expect(timeline).toHaveLength(1);
      expect(timeline[0].version.contentHash).toBe(blob);
      expect(timeline[0].toolCall).toBeUndefined();
      expect(timeline[0].mutation).toBeUndefined();
    });
  });

  // ── getSupersedenceHistory ──────────────────────────────────────

  describe('getSupersedenceHistory', () => {
    it('walks chain in both directions', () => {
      const h1 = insertSemanticChunk(db, { content: 'version 1 of note', firstSeenAt: '2025-01-01T00:01:00' });
      const h2 = insertSemanticChunk(db, { content: 'version 2 of note', firstSeenAt: '2025-01-01T00:02:00' });
      const h3 = insertSemanticChunk(db, { content: 'version 3 of note', firstSeenAt: '2025-01-01T00:03:00' });

      insertSupersedence(db, h1, h2);
      insertSupersedence(db, h2, h3);

      // From the middle
      const history = getSupersedenceHistory(db, h2);

      expect(history.predecessors).toHaveLength(1);
      expect(history.predecessors[0].contentHash).toBe(h1);

      expect(history.successors).toHaveLength(1);
      expect(history.successors[0].contentHash).toBe(h3);

      expect(history.chain).toHaveLength(3);
      expect(history.chain[0].contentHash).toBe(h1);
      expect(history.chain[1].contentHash).toBe(h2);
      expect(history.chain[2].contentHash).toBe(h3);
    });

    it('returns empty predecessors/successors at chain endpoints', () => {
      const h1 = insertSemanticChunk(db, { content: 'first in chain', firstSeenAt: '2025-01-01T00:01:00' });
      const h2 = insertSemanticChunk(db, { content: 'second in chain', firstSeenAt: '2025-01-01T00:02:00' });
      insertSupersedence(db, h1, h2);

      // At start
      const fromStart = getSupersedenceHistory(db, h1);
      expect(fromStart.predecessors).toHaveLength(0);
      expect(fromStart.successors).toHaveLength(1);
      expect(fromStart.chain).toHaveLength(2);

      // At end
      const fromEnd = getSupersedenceHistory(db, h2);
      expect(fromEnd.predecessors).toHaveLength(1);
      expect(fromEnd.successors).toHaveLength(0);
      expect(fromEnd.chain).toHaveLength(2);
    });

    it('handles standalone chunk with no supersedence', () => {
      const h = insertSemanticChunk(db, { content: 'standalone' });

      const history = getSupersedenceHistory(db, h);
      expect(history.predecessors).toHaveLength(0);
      expect(history.successors).toHaveLength(0);
      expect(history.chain).toHaveLength(1);
      expect(history.chain[0].contentHash).toBe(h);
    });
  });
});
