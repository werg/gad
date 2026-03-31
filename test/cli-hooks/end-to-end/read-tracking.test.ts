import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';

describe('End-to-end Read tracking', () => {
  let testGad: TestGad;

  beforeEach(() => {
    testGad = createTestGad({
      'src/main.ts': 'export function main() {\n  console.log("running");\n}\n',
      'README.md': '# My Project\nSome readme content.',
    });
  });

  afterEach(() => {
    testGad.cleanup();
  });

  it('should record Read tool call with correct content hash', () => {
    const { gad, repoPath } = testGad;
    const hooks = gad.createClaudeCodeHooks('e2e-read-session');

    const filePath = join(repoPath, 'src', 'main.ts');
    const fileContent = 'export function main() {\n  console.log("running");\n}\n';

    hooks.preToolUse('Read', { file_path: filePath }, 'tu-read-1');
    hooks.postToolUse('Read', { file_path: filePath }, fileContent, 'tu-read-1');

    // Verify tool call is recorded
    const toolCalls = gad.toolCalls.getToolCalls('e2e-read-session');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('Read');
    expect(toolCalls[0].isMutation).toBe(false);
    expect(toolCalls[0].completedAt).not.toBeNull();

    // Verify tool_call_reads recorded
    const reads = gad.toolCalls.getReadsForToolCall(toolCalls[0].id);
    expect(reads).toHaveLength(1);
    expect(reads[0].readType).toBe('file');
    expect(reads[0].filePath).toBe('src/main.ts');

    // The content hash should allow retrieval of the response content
    const storedContent = gad.blobs.retrieveString(reads[0].contentHash);
    expect(storedContent).toBe(fileContent);

    // The source blob hash should be the full file content hash
    expect(reads[0].sourceBlobHash).toBeDefined();
    const sourceContent = gad.blobs.retrieveString(reads[0].sourceBlobHash!);
    expect(sourceContent).toBe(fileContent);
  });

  it('should record multiple reads and verify their ordering', () => {
    const { gad, repoPath } = testGad;
    const hooks = gad.createClaudeCodeHooks('e2e-multi-read');

    // Read first file
    const mainPath = join(repoPath, 'src', 'main.ts');
    hooks.preToolUse('Read', { file_path: mainPath }, 'tu-read-a');
    hooks.postToolUse('Read', { file_path: mainPath }, 'export function main() ...', 'tu-read-a');

    // Read second file
    const readmePath = join(repoPath, 'README.md');
    hooks.preToolUse('Read', { file_path: readmePath }, 'tu-read-b');
    hooks.postToolUse('Read', { file_path: readmePath }, '# My Project\nSome readme content.', 'tu-read-b');

    // Grep for something
    hooks.preToolUse('Grep', { pattern: 'console' }, 'tu-grep-c');
    hooks.postToolUse('Grep', { pattern: 'console' }, 'src/main.ts:2:  console.log("running");', 'tu-grep-c');

    // Verify all tool calls recorded
    const toolCalls = gad.toolCalls.getToolCalls('e2e-multi-read');
    expect(toolCalls).toHaveLength(3);
    expect(toolCalls[0].toolName).toBe('Read');
    expect(toolCalls[1].toolName).toBe('Read');
    expect(toolCalls[2].toolName).toBe('Grep');

    // Verify reads for each tool call
    const reads1 = gad.toolCalls.getReadsForToolCall(toolCalls[0].id);
    expect(reads1).toHaveLength(1);
    expect(reads1[0].filePath).toBe('src/main.ts');

    const reads2 = gad.toolCalls.getReadsForToolCall(toolCalls[1].id);
    expect(reads2).toHaveLength(1);
    expect(reads2[0].filePath).toBe('README.md');

    const reads3 = gad.toolCalls.getReadsForToolCall(toolCalls[2].id);
    expect(reads3).toHaveLength(1);
    expect(reads3[0].readType).toBe('grep_match');

    // Verify getReadsBefore: reads before the grep tool call should include both file reads
    const readsBefore = gad.toolCalls.getReadsBefore('e2e-multi-read', toolCalls[2].id);
    expect(readsBefore).toHaveLength(2);
  });
});
