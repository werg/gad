import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';

describe('End-to-end Plan file detection', () => {
  let testGad: TestGad;

  afterEach(() => {
    testGad?.cleanup();
  });

  it('should track an Edit to a plan-like file as a normal mutation', () => {
    testGad = createTestGad({
      'plans/feature-plan.md': '# Plan\n1. Add feature X\n2. Test feature X\n',
    });
    const { gad, repoPath } = testGad;
    const hooks = gad.createClaudeCodeHooks('plan-detect-session');

    const filePath = join(repoPath, 'plans', 'feature-plan.md');

    // Edit the plan file
    hooks.preToolUse('Edit', {
      file_path: filePath,
      old_string: '2. Test feature X',
      new_string: '2. Test feature X\n3. Deploy feature X',
    }, 'tu-plan-edit');

    writeFileSync(
      filePath,
      '# Plan\n1. Add feature X\n2. Test feature X\n3. Deploy feature X\n',
    );

    hooks.postToolUse('Edit', {
      file_path: filePath,
      old_string: '2. Test feature X',
      new_string: '2. Test feature X\n3. Deploy feature X',
    }, 'Edit applied', 'tu-plan-edit');

    // Verify the edit was tracked
    const toolCalls = gad.toolCalls.getToolCalls('plan-detect-session');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('Edit');
    expect(toolCalls[0].isMutation).toBe(true);

    const mutations = gad.toolCalls.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].filePath).toBe('plans/feature-plan.md');
    expect(mutations[0].mutationType).toBe('edit');
  });

  it('should track creation of a new plan file via Write', () => {
    testGad = createTestGad({});
    const { gad, repoPath } = testGad;
    const hooks = gad.createClaudeCodeHooks('plan-create-session');

    const filePath = join(repoPath, 'plans', 'new-plan.md');
    const planContent = '# New Plan\n1. Step one\n2. Step two\n';

    hooks.preToolUse('Write', { file_path: filePath }, 'tu-plan-write');

    require('node:fs').mkdirSync(join(repoPath, 'plans'), { recursive: true });
    writeFileSync(filePath, planContent);

    hooks.postToolUse('Write', {
      file_path: filePath,
      content: planContent,
    }, 'done', 'tu-plan-write');

    const toolCalls = gad.toolCalls.getToolCalls('plan-create-session');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].isMutation).toBe(true);

    const mutations = gad.toolCalls.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].mutationType).toBe('create');
    expect(mutations[0].beforeHash).toBeNull();
    expect(mutations[0].afterHash).not.toBeNull();
  });
});
