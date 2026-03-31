import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../helpers/test-gad.js';
import { createSystemInitMessage } from '../helpers/sdk-mock.js';
import type { AgentHooks } from '../../src/hooks/agents-sdk.js';

describe('SDK: Hook Interception', () => {
  let t: TestGad;
  let hooks: AgentHooks;

  afterEach(() => {
    try { hooks?.close(); } catch { /* */ }
    t?.cleanup();
  });

  it('should return empty object from PreToolUse callback', () => {
    t = createTestGad({ 'src/test.ts': 'test\n' });
    hooks = t.gad.createAgentHooks();

    const result = hooks.sdkHooks.PreToolUse[0].callback(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { file_path: join(t.repoPath, 'src/test.ts') },
      },
      'tu-pre-test',
    );

    expect(result).toEqual({});
  });

  it('should return empty object from PostToolUse callback', () => {
    t = createTestGad({ 'src/test.ts': 'test\n' });
    hooks = t.gad.createAgentHooks();

    // Init session first
    hooks.recordMessage(createSystemInitMessage('hook-intercept-1'));

    const result = hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: join(t.repoPath, 'src/test.ts') },
        tool_response: 'test\n',
      },
      'tu-post-test',
    );

    expect(result).toEqual({});
  });

  it('should have exactly one PreToolUse and one PostToolUse hook', () => {
    t = createTestGad({});
    hooks = t.gad.createAgentHooks();

    expect(hooks.sdkHooks.PreToolUse).toHaveLength(1);
    expect(hooks.sdkHooks.PostToolUse).toHaveLength(1);
    expect(typeof hooks.sdkHooks.PreToolUse[0].callback).toBe('function');
    expect(typeof hooks.sdkHooks.PostToolUse[0].callback).toBe('function');
  });
});
