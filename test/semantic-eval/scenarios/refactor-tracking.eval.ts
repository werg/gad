import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

describe('Refactor/Move Detection', () => {
  let ctx: TestGad;

  const helperFunctionBody = 'function formatDate(d: Date): string { return d.toISOString().split("T")[0]; }';

  beforeEach(() => {
    ctx = createTestGad({
      'src/utils.ts': [
        'export function greet(name: string): string { return `Hello ${name}`; }',
        `export ${helperFunctionBody}`,
      ].join('\n'),
      'src/dates.ts': '// Date utilities\n',
    });
  });

  afterEach(() => ctx.cleanup());

  it('detects a moved function via shared content hash in parsed_structures', () => {
    const { gad, repoPath } = ctx;
    const session = gad.createSession({ source: 'claude_code' });

    // Snapshot initial versions
    const utilsV1 = gad.snapshotFile('src/utils.ts', { sessionId: session.id });
    const datesV1 = gad.snapshotFile('src/dates.ts', { sessionId: session.id });

    // The content hash for the function body (simulating what tree-sitter would produce)
    const functionContentHash = createHash('sha256').update(helperFunctionBody).digest('hex');

    // Pre-populate parsed_structures for the original file
    gad.execute(
      `INSERT INTO parsed_structures
         (file_content_hash, file_path, language, node_type, node_name,
          content_hash, content_size, start_byte, end_byte,
          start_row, start_col, end_row, end_col, parent_node_id, depth)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        utilsV1.contentHash,
        'src/utils.ts',
        'typescript',
        'function_declaration',
        'formatDate',
        functionContentHash,
        helperFunctionBody.length,
        0, helperFunctionBody.length,
        1, 0, 1, helperFunctionBody.length,
        null, 1,
      ],
    );

    // Simulate move: remove from utils.ts, add to dates.ts
    const newUtilsContent = 'export function greet(name: string): string { return `Hello ${name}`; }';
    writeFileSync(join(repoPath, 'src/utils.ts'), newUtilsContent);
    const newDatesContent = `// Date utilities\nexport ${helperFunctionBody}\n`;
    writeFileSync(join(repoPath, 'src/dates.ts'), newDatesContent);

    // Record mutations
    const editHandle1 = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Edit',
      isMutation: true,
    });
    const utilsAfterHash = gad.blobs.store(newUtilsContent);
    editHandle1.recordMutation({
      filePath: 'src/utils.ts',
      beforeHash: utilsV1.contentHash,
      afterHash: utilsAfterHash,
      mutationType: 'edit',
      description: 'Remove formatDate function',
    });
    editHandle1.complete();

    const editHandle2 = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Edit',
      isMutation: true,
    });
    const datesAfterHash = gad.blobs.store(newDatesContent);
    editHandle2.recordMutation({
      filePath: 'src/dates.ts',
      beforeHash: datesV1.contentHash,
      afterHash: datesAfterHash,
      mutationType: 'edit',
      description: 'Add formatDate function',
    });
    editHandle2.complete();

    // Pre-populate parsed_structures for the new dates.ts version
    gad.execute(
      `INSERT INTO parsed_structures
         (file_content_hash, file_path, language, node_type, node_name,
          content_hash, content_size, start_byte, end_byte,
          start_row, start_col, end_row, end_col, parent_node_id, depth)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        datesAfterHash,
        'src/dates.ts',
        'typescript',
        'function_declaration',
        'formatDate',
        functionContentHash,
        helperFunctionBody.length,
        0, helperFunctionBody.length,
        1, 0, 1, helperFunctionBody.length,
        null, 1,
      ],
    );

    // Use findByContentHash to detect the function appears in multiple files
    const occurrences = gad.parser.findByContentHash(functionContentHash);
    expect(occurrences.length).toBe(2);

    const filePaths = occurrences.map((o) => o.filePath);
    expect(filePaths).toContain('src/utils.ts');
    expect(filePaths).toContain('src/dates.ts');
    // Same content hash = same function body was moved
    expect(occurrences.every((o) => o.contentHash === functionContentHash)).toBe(true);
  });

  it('both file mutations are recorded in the same session', () => {
    const { gad, repoPath } = ctx;
    const session = gad.createSession({ source: 'claude_code' });

    const utilsV1 = gad.snapshotFile('src/utils.ts', { sessionId: session.id });
    const datesV1 = gad.snapshotFile('src/dates.ts', { sessionId: session.id });

    // Simulate move
    const newUtils = 'export function greet(name: string): string { return `Hello ${name}`; }';
    writeFileSync(join(repoPath, 'src/utils.ts'), newUtils);
    const newDates = `// Date utilities\nexport ${helperFunctionBody}\n`;
    writeFileSync(join(repoPath, 'src/dates.ts'), newDates);

    const h1 = gad.beginToolCall({ sessionId: session.id, toolName: 'Edit', isMutation: true });
    h1.recordMutation({
      filePath: 'src/utils.ts',
      beforeHash: utilsV1.contentHash,
      afterHash: gad.blobs.store(newUtils),
      mutationType: 'edit',
    });
    h1.complete();

    const h2 = gad.beginToolCall({ sessionId: session.id, toolName: 'Edit', isMutation: true });
    h2.recordMutation({
      filePath: 'src/dates.ts',
      beforeHash: datesV1.contentHash,
      afterHash: gad.blobs.store(newDates),
      mutationType: 'edit',
    });
    h2.complete();

    // Verify both mutations belong to the session
    const toolCalls = gad.toolCalls.getToolCalls(session.id);
    const mutationCalls = toolCalls.filter((tc) => tc.isMutation);
    expect(mutationCalls.length).toBe(2);

    // Verify mutations cover both files
    const mutatedFiles = new Set<string>();
    for (const tc of mutationCalls) {
      const muts = gad.toolCalls.getMutationsForToolCall(tc.id);
      for (const m of muts) {
        mutatedFiles.add(m.filePath);
      }
    }
    expect(mutatedFiles.has('src/utils.ts')).toBe(true);
    expect(mutatedFiles.has('src/dates.ts')).toBe(true);
  });

  it('findByName locates the function across file versions', () => {
    const { gad } = ctx;
    const session = gad.createSession({ source: 'claude_code' });

    const utilsV1 = gad.snapshotFile('src/utils.ts', { sessionId: session.id });

    const functionContentHash = createHash('sha256').update(helperFunctionBody).digest('hex');

    // Insert parsed structure for the function
    gad.execute(
      `INSERT INTO parsed_structures
         (file_content_hash, file_path, language, node_type, node_name,
          content_hash, content_size, start_byte, end_byte,
          start_row, start_col, end_row, end_col, parent_node_id, depth)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        utilsV1.contentHash,
        'src/utils.ts',
        'typescript',
        'function_declaration',
        'formatDate',
        functionContentHash,
        helperFunctionBody.length,
        0, helperFunctionBody.length,
        1, 0, 1, helperFunctionBody.length,
        null, 1,
      ],
    );

    const results = gad.parser.findByName('formatDate');
    expect(results.length).toBe(1);
    expect(results[0].nodeName).toBe('formatDate');
    expect(results[0].filePath).toBe('src/utils.ts');
  });
});
