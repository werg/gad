import { describe, it, expect, afterEach } from 'vitest';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';

describe('End-to-end Grep and Glob tracking', () => {
  let testGad: TestGad;

  afterEach(() => {
    testGad?.cleanup();
  });

  it('should record glob_result read from Glob tool', () => {
    testGad = createTestGad({
      'src/a.ts': 'const a = 1;',
      'src/b.ts': 'const b = 2;',
      'lib/c.ts': 'const c = 3;',
    });
    const { gad } = testGad;
    const hooks = gad.createClaudeCodeHooks('glob-session');

    const globResponse = ['src/a.ts', 'src/b.ts', 'lib/c.ts'];

    hooks.preToolUse('Glob', { pattern: '**/*.ts' }, 'tu-glob-1');
    hooks.postToolUse('Glob', { pattern: '**/*.ts' }, globResponse, 'tu-glob-1');

    const toolCalls = gad.toolCalls.getToolCalls('glob-session');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('Glob');
    expect(toolCalls[0].isMutation).toBe(false);

    const reads = gad.toolCalls.getReadsForToolCall(toolCalls[0].id);
    expect(reads).toHaveLength(1);
    expect(reads[0].readType).toBe('glob_result');
    expect(reads[0].contentHash).toBeDefined();

    const metadata = JSON.parse(reads[0].metadata!);
    expect(metadata.pattern).toBe('**/*.ts');
  });

  it('should record grep_match read from Grep tool', () => {
    testGad = createTestGad({
      'src/app.ts': 'export function main() { return 42; }',
    });
    const { gad } = testGad;
    const hooks = gad.createClaudeCodeHooks('grep-session');

    const grepResponse = 'src/app.ts:1:export function main() { return 42; }';

    hooks.preToolUse('Grep', { pattern: 'main' }, 'tu-grep-1');
    hooks.postToolUse('Grep', { pattern: 'main' }, grepResponse, 'tu-grep-1');

    const toolCalls = gad.toolCalls.getToolCalls('grep-session');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('Grep');

    const reads = gad.toolCalls.getReadsForToolCall(toolCalls[0].id);
    expect(reads).toHaveLength(1);
    expect(reads[0].readType).toBe('grep_match');

    const metadata = JSON.parse(reads[0].metadata!);
    expect(metadata.pattern).toBe('main');
  });

  it('should support getReadsBefore with both Glob and Grep in same session', () => {
    testGad = createTestGad({
      'src/util.ts': 'export function helper() { return true; }',
    });
    const { gad, repoPath } = testGad;
    const hooks = gad.createClaudeCodeHooks('combined-session');

    // Glob first
    hooks.preToolUse('Glob', { pattern: 'src/**/*.ts' }, 'tu-glob-comb');
    hooks.postToolUse('Glob', { pattern: 'src/**/*.ts' }, ['src/util.ts'], 'tu-glob-comb');

    // Then Grep
    hooks.preToolUse('Grep', { pattern: 'helper' }, 'tu-grep-comb');
    hooks.postToolUse('Grep', { pattern: 'helper' }, 'src/util.ts:1:helper()', 'tu-grep-comb');

    // Then an Edit (the "write" that should have reads before it)
    const filePath = require('node:path').join(repoPath, 'src', 'util.ts');
    hooks.preToolUse('Edit', {
      file_path: filePath,
      old_string: 'return true;',
      new_string: 'return false;',
    }, 'tu-edit-comb');

    require('node:fs').writeFileSync(filePath, 'export function helper() { return false; }');

    hooks.postToolUse('Edit', {
      file_path: filePath,
      old_string: 'return true;',
      new_string: 'return false;',
    }, 'done', 'tu-edit-comb');

    const toolCalls = gad.toolCalls.getToolCalls('combined-session');
    expect(toolCalls).toHaveLength(3);

    // getReadsBefore the edit should include the glob and grep reads
    const readsBefore = gad.toolCalls.getReadsBefore('combined-session', toolCalls[2].id);
    expect(readsBefore.length).toBe(2);
    expect(readsBefore.map((r) => r.readType)).toContain('glob_result');
    expect(readsBefore.map((r) => r.readType)).toContain('grep_match');
  });
});
