import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestGad } from '../helpers/test-gad.js';
import type { TestGad } from '../helpers/test-gad.js';

describe('Full workflow integration', () => {
  let t: TestGad;

  afterEach(() => {
    t?.cleanup();
  });

  it('should run a complete end-to-end session workflow', () => {
    t = createTestGad({
      'src/index.ts': 'export const hello = "world";',
      'src/utils.ts': 'export function add(a: number, b: number) { return a + b; }',
      'README.md': '# Test Project',
    });
    const { gad, repoPath } = t;

    // 1. Snapshot baseline files
    const v1 = gad.snapshotFile('src/index.ts');
    const v2 = gad.snapshotFile('src/utils.ts');
    expect(v1.contentHash).toBeDefined();
    expect(v2.contentHash).toBeDefined();

    // 2. Create session
    const session = gad.createSession({ source: 'test-integration' });
    expect(session.id).toBeDefined();
    expect(session.source).toBe('test-integration');

    // 3. Record conversation turns
    const userTurn = gad.recordTurn({
      sessionId: session.id,
      role: 'user',
      content: 'Please refactor the index file.',
      turnIndex: 0,
    });
    const assistantTurn = gad.recordTurn({
      sessionId: session.id,
      role: 'assistant',
      content: 'I will update the export and add a greeting function.',
      turnIndex: 1,
    });
    expect(userTurn.id).toBeDefined();
    expect(assistantTurn.id).toBeDefined();

    // 4. Begin tool call: read files
    const readHandle = gad.beginToolCall({
      sessionId: session.id,
      turnId: assistantTurn.id,
      toolName: 'Read',
    });
    readHandle.recordRead({
      readType: 'file',
      filePath: 'src/index.ts',
      contentHash: v1.contentHash,
    });
    readHandle.complete('Read src/index.ts');

    // 5. Begin tool call: write/mutate a file
    writeFileSync(join(repoPath, 'src/index.ts'), 'export const hello = "refactored";');
    const writeHandle = gad.beginToolCall({
      sessionId: session.id,
      turnId: assistantTurn.id,
      toolName: 'Write',
      isMutation: true,
    });
    const newVersion = gad.snapshotFile('src/index.ts', {
      sessionId: session.id,
      toolCallId: writeHandle.id,
    });
    writeHandle.recordMutation({
      filePath: 'src/index.ts',
      beforeHash: v1.contentHash,
      afterHash: newVersion.contentHash,
      mutationType: 'edit',
      description: 'Refactored export',
    });
    writeHandle.complete('Wrote src/index.ts');

    // 6. End session
    gad.endSession(session.id);

    // Verify session ended
    const ended = gad.sessions.getSession(session.id);
    expect(ended!.endedAt).not.toBeNull();

    // Verify turns
    const turns = gad.sessions.getTurns(session.id);
    expect(turns).toHaveLength(2);

    // Verify tool calls
    const toolCalls = gad.toolCalls.getToolCalls(session.id);
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0].toolName).toBe('Read');
    expect(toolCalls[1].toolName).toBe('Write');

    // Verify reads and mutations
    const reads = gad.toolCalls.getReadsForToolCall(readHandle.id);
    expect(reads).toHaveLength(1);
    expect(reads[0].filePath).toBe('src/index.ts');

    const mutations = gad.toolCalls.getMutationsForToolCall(writeHandle.id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].mutationType).toBe('edit');

    // Verify file history
    const history = gad.getFileHistory('src/index.ts');
    expect(history.length).toBeGreaterThanOrEqual(2);

    // Verify file content retrieval
    const content = gad.getFileContent(newVersion.contentHash);
    expect(content).toBe('export const hello = "refactored";');
  });

  it('should create semantic chunks related to blobs and walk dependencies', () => {
    t = createTestGad({
      'src/main.ts': 'console.log("main");',
    });
    const { gad } = t;

    // Snapshot to get a blob hash
    const fileVersion = gad.snapshotFile('src/main.ts');

    // Create semantic chunks (topical signposts)
    const decision = gad.createChunk({
      content: 'We decided to use console.log for debugging.',
      topicLabel: 'debug-strategy',
      attribution: 'architect',
    });
    const rationale = gad.createChunk({
      content: 'Console.log is simple and universally supported.',
      topicLabel: 'debug-strategy',
      attribution: 'architect',
    });

    // Relate decision to the file blob
    gad.relateChunk(decision.contentHash, 'blob', fileVersion.contentHash);
    // Relate rationale to decision
    gad.relateChunk(rationale.contentHash, 'chunk', decision.contentHash);

    // Walk dependencies starting from the rationale
    const graph = gad.walkDependencies(rationale.contentHash);
    expect(graph.nodes.size).toBeGreaterThanOrEqual(1);
    expect(graph.edges.length).toBeGreaterThanOrEqual(1);

    // Walk from decision -- should find rationale via shared target
    const graph2 = gad.walkDependencies(decision.contentHash);
    expect(graph2.nodes.size).toBeGreaterThanOrEqual(1);
  });

  it('should verify FK relationships are valid across tables', () => {
    t = createTestGad({
      'file.txt': 'original content',
    });
    const { gad, repoPath } = t;

    const session = gad.createSession({ source: 'fk-test' });
    const turn = gad.recordTurn({
      sessionId: session.id,
      role: 'user',
      content: 'test',
      turnIndex: 0,
    });
    const handle = gad.beginToolCall({
      sessionId: session.id,
      turnId: turn.id,
      toolName: 'Edit',
      isMutation: true,
    });

    const v1 = gad.snapshotFile('file.txt', {
      sessionId: session.id,
      toolCallId: handle.id,
    });
    handle.complete();

    // Verify FK chain: file_versions -> sessions
    const fileVersionRows = gad.query<{ session_id: string }>(
      'SELECT session_id FROM file_versions WHERE session_id IS NOT NULL',
    );
    for (const row of fileVersionRows) {
      const s = gad.sessions.getSession(row.session_id);
      expect(s).not.toBeNull();
    }

    // Verify FK chain: tool_calls -> sessions
    const tcRows = gad.query<{ session_id: string }>(
      'SELECT session_id FROM tool_calls',
    );
    for (const row of tcRows) {
      const s = gad.sessions.getSession(row.session_id);
      expect(s).not.toBeNull();
    }

    // Verify FK chain: conversation_turns -> sessions
    const turnRows = gad.query<{ session_id: string }>(
      'SELECT session_id FROM conversation_turns',
    );
    for (const row of turnRows) {
      const s = gad.sessions.getSession(row.session_id);
      expect(s).not.toBeNull();
    }

    // Verify FK chain: file_versions -> blobs
    const fvBlobs = gad.query<{ content_hash: string }>(
      'SELECT content_hash FROM file_versions',
    );
    for (const row of fvBlobs) {
      const blobRow = gad.query<{ hash: string }>(
        'SELECT hash FROM blobs WHERE hash = ?',
        [row.content_hash],
      );
      expect(blobRow).toHaveLength(1);
    }
  });

  it('should verify getReadsBefore returns correct reads before a mutation', () => {
    t = createTestGad({
      'a.txt': 'aaa',
      'b.txt': 'bbb',
      'c.txt': 'ccc',
    });
    const { gad, repoPath } = t;

    const session = gad.createSession({ source: 'reads-before-test' });

    // Tool call 1: read a.txt
    const hash_a = gad.blobs.store('aaa');
    const readHandle1 = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Read',
    });
    readHandle1.recordRead({
      filePath: 'a.txt',
      contentHash: hash_a,
    });
    readHandle1.complete();

    // Tool call 2: read b.txt
    const hash_b = gad.blobs.store('bbb');
    const readHandle2 = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Read',
    });
    readHandle2.recordRead({
      filePath: 'b.txt',
      contentHash: hash_b,
    });
    readHandle2.complete();

    // Tool call 3: mutate c.txt (this is the "before" boundary)
    const hash_c_before = gad.blobs.store('ccc');
    const hash_c_after = gad.blobs.store('ccc_modified');
    const mutHandle = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Write',
      isMutation: true,
    });
    mutHandle.recordMutation({
      filePath: 'c.txt',
      beforeHash: hash_c_before,
      afterHash: hash_c_after,
      mutationType: 'edit',
    });
    mutHandle.complete();

    // Tool call 4: read c.txt after mutation
    const readHandle3 = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Read',
    });
    readHandle3.recordRead({
      filePath: 'c.txt',
      contentHash: hash_c_after,
    });
    readHandle3.complete();

    // getReadsBefore the mutation tool call should return reads from tc1 and tc2
    const readsBefore = gad.toolCalls.getReadsBefore(session.id, mutHandle.id);
    expect(readsBefore).toHaveLength(2);
    const paths = readsBefore.map((r) => r.filePath).sort();
    expect(paths).toEqual(['a.txt', 'b.txt']);

    // getReadsBefore the last read tool call should return reads from tc1, tc2
    // (tc3 is the mutation, which has no reads itself)
    const readsBeforeLast = gad.toolCalls.getReadsBefore(session.id, readHandle3.id);
    expect(readsBeforeLast).toHaveLength(2);
  });

  it('should diff two file versions correctly', () => {
    t = createTestGad({
      'diff-test.txt': 'line 1\nline 2\nline 3\n',
    });
    const { gad, repoPath } = t;

    const v1 = gad.snapshotFile('diff-test.txt');
    writeFileSync(join(repoPath, 'diff-test.txt'), 'line 1\nline 2 modified\nline 3\nline 4\n');
    const v2 = gad.snapshotFile('diff-test.txt');

    const diff = gad.diffVersions(v1.contentHash, v2.contentHash);
    expect(diff).toContain('line 2 modified');
    expect(diff).toContain('line 4');
    // Standard unified diff markers
    expect(diff).toContain('---');
    expect(diff).toContain('+++');
  });

  it('should handle transactions that roll back on error', () => {
    t = createTestGad();
    const { gad } = t;

    // Create one session outside the transaction
    gad.createSession({ id: 'outside', source: 'test' });

    // Attempt a transaction that throws
    expect(() => {
      gad.transaction((g) => {
        g.createSession({ id: 'inside-txn', source: 'test' });
        throw new Error('rollback!');
      });
    }).toThrow('rollback!');

    // The session created inside should not exist (rolled back)
    const inside = gad.sessions.getSession('inside-txn');
    expect(inside).toBeNull();

    // The session created outside should still exist
    const outside = gad.sessions.getSession('outside');
    expect(outside).not.toBeNull();
  });

  it('should query everything and verify consistency after complex operations', () => {
    t = createTestGad({
      'app.ts': 'const app = 1;',
    });
    const { gad, repoPath } = t;

    // Session + turns
    const session = gad.createSession({ source: 'consistency' });
    gad.recordTurn({ sessionId: session.id, role: 'user', content: 'hi', turnIndex: 0 });
    gad.recordTurn({ sessionId: session.id, role: 'assistant', content: 'hello', turnIndex: 1 });

    // File snapshots
    gad.snapshotFile('app.ts', { sessionId: session.id });

    // Tool calls with reads
    const readTc = gad.beginToolCall({ sessionId: session.id, toolName: 'Read' });
    const hash = gad.blobs.store('const app = 1;');
    readTc.recordRead({ filePath: 'app.ts', contentHash: hash });
    readTc.complete();

    // Plans
    const plan = gad.recordPlan({ content: 'Refactor app.ts', title: 'Refactor', sessionId: session.id });

    // Chunks
    const chunk = gad.createChunk({ content: 'Reason for refactor', topicLabel: 'refactor-rationale', sourceSessionId: session.id });
    gad.relateChunk(chunk.contentHash, 'blob', hash);

    // Now verify everything is consistent
    const sessions = gad.sessions.getSessions();
    expect(sessions).toHaveLength(1);

    const turns = gad.sessions.getTurns(session.id);
    expect(turns).toHaveLength(2);

    const toolCalls = gad.toolCalls.getToolCalls(session.id);
    expect(toolCalls).toHaveLength(1);

    const trackedFiles = gad.getTrackedFiles();
    expect(trackedFiles.length).toBeGreaterThanOrEqual(1);

    const activePlans = gad.getActivePlans();
    expect(activePlans).toHaveLength(1);
    expect(activePlans[0].id).toBe(plan.id);

    const activeChunks = gad.listChunks();
    expect(activeChunks.length).toBeGreaterThanOrEqual(1);

    // Verify raw count queries
    const sessionCount = gad.query<{ c: number }>('SELECT count(*) as c FROM sessions');
    expect(sessionCount[0].c).toBe(1);
    const turnCount = gad.query<{ c: number }>('SELECT count(*) as c FROM conversation_turns');
    expect(turnCount[0].c).toBe(2);
    const tcCount = gad.query<{ c: number }>('SELECT count(*) as c FROM tool_calls');
    expect(tcCount[0].c).toBe(1);
  });
});
