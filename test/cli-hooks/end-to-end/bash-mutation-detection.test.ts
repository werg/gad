import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';

describe('End-to-end Bash mutation detection', () => {
  let testGad: TestGad;

  afterEach(() => {
    testGad?.cleanup();
  });

  it('should detect file mutation via mtime change during Bash execution', () => {
    const originalContent = 'export const VERSION = "1.0.0";\n';
    testGad = createTestGad({ 'src/version.ts': originalContent });
    const { gad, repoPath } = testGad;

    // Snapshot the file first so it appears in tracked_files
    gad.snapshotFile('src/version.ts');

    const hooks = gad.createClaudeCodeHooks('bash-mutation-session');
    const filePath = join(repoPath, 'src', 'version.ts');

    // Pre: snapshot mtimes of tracked files
    hooks.preToolUse('Bash', { command: 'sed -i "s/1.0.0/2.0.0/" src/version.ts' }, 'tu-bash-1');

    // Simulate the bash command modifying the file
    const newContent = 'export const VERSION = "2.0.0";\n';
    writeFileSync(filePath, newContent);

    // Post: detect mtime change
    hooks.postToolUse(
      'Bash',
      { command: 'sed -i "s/1.0.0/2.0.0/" src/version.ts' },
      'Done',
      'tu-bash-1',
    );

    // Verify the mutation was detected
    const toolCalls = gad.toolCalls.getToolCalls('bash-mutation-session');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('Bash');

    const mutations = gad.toolCalls.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].filePath).toBe('src/version.ts');
    expect(mutations[0].mutationType).toBe('bash');
    expect(mutations[0].beforeHash).not.toBeNull();
    expect(mutations[0].afterHash).not.toBeNull();
    expect(mutations[0].beforeHash).not.toBe(mutations[0].afterHash);
  });

  it('should not report mutation when Bash does not change any tracked files', () => {
    testGad = createTestGad({ 'src/app.ts': 'console.log("hello");\n' });
    const { gad } = testGad;

    gad.snapshotFile('src/app.ts');
    const hooks = gad.createClaudeCodeHooks('bash-noop-session');

    hooks.preToolUse('Bash', { command: 'echo hello' }, 'tu-bash-noop');
    // File is NOT modified
    hooks.postToolUse('Bash', { command: 'echo hello' }, 'hello', 'tu-bash-noop');

    const toolCalls = gad.toolCalls.getToolCalls('bash-noop-session');
    expect(toolCalls).toHaveLength(1);

    const mutations = gad.toolCalls.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(0);
  });
});
