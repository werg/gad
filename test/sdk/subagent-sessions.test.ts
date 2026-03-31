import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../helpers/test-gad.js';
import {
  createSystemInitMessage,
  createAssistantMessage,
  createResultMessage,
} from '../helpers/sdk-mock.js';
import type { AgentHooks } from '../../src/hooks/agents-sdk.js';

describe('SDK: Subagent Sessions (parent-child hierarchy)', () => {
  let t: TestGad;
  let parentHooks: AgentHooks;
  let childHooks: AgentHooks;

  afterEach(() => {
    try { childHooks?.close(); } catch { /* */ }
    try { parentHooks?.close(); } catch { /* */ }
    t?.cleanup();
  });

  it('should create parent and child sessions with correct hierarchy', () => {
    t = createTestGad({ 'src/main.ts': 'main()\n' });

    // Create parent hooks (no parentSessionId)
    parentHooks = t.gad.createAgentHooks();
    parentHooks.recordMessage(createSystemInitMessage('parent-session-1'));

    // Record some parent activity
    parentHooks.recordMessage(createAssistantMessage('I will delegate a subtask.'));

    // Create child hooks with parentSessionId
    childHooks = t.gad.createAgentHooks({ parentSessionId: 'parent-session-1' });
    childHooks.recordMessage(createSystemInitMessage('child-session-1'));

    // Verify parent session
    const parentSession = t.gad.sessions.getSession('parent-session-1');
    expect(parentSession).not.toBeNull();
    expect(parentSession!.parentSessionId).toBeNull();
    expect(parentSession!.source).toBe('agents_sdk');

    // Verify child session
    const childSession = t.gad.sessions.getSession('child-session-1');
    expect(childSession).not.toBeNull();
    expect(childSession!.parentSessionId).toBe('parent-session-1');
    expect(childSession!.source).toBe('agents_sdk');
  });

  it('should track tool calls in child session independently', () => {
    t = createTestGad({
      'src/lib.ts': 'export function lib() { return true; }\n',
    });

    parentHooks = t.gad.createAgentHooks();
    parentHooks.recordMessage(createSystemInitMessage('parent-tools-1'));

    // Parent does a Read
    const libPath = join(t.repoPath, 'src/lib.ts');
    parentHooks.sdkHooks.PreToolUse[0].callback(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: libPath } },
      'parent-tu-1',
    );
    parentHooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: libPath },
        tool_response: 'export function lib() { return true; }\n',
      },
      'parent-tu-1',
    );

    // Create child and do its own tool calls
    childHooks = t.gad.createAgentHooks({ parentSessionId: 'parent-tools-1' });
    childHooks.recordMessage(createSystemInitMessage('child-tools-1'));

    // Child does a Grep
    childHooks.sdkHooks.PreToolUse[0].callback(
      { hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'function' } },
      'child-tu-1',
    );
    childHooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Grep',
        tool_input: { pattern: 'function' },
        tool_response: 'src/lib.ts:1:export function lib() { return true; }',
      },
      'child-tu-1',
    );

    // Child does a Glob
    childHooks.sdkHooks.PreToolUse[0].callback(
      { hook_event_name: 'PreToolUse', tool_name: 'Glob', tool_input: { pattern: '**/*.ts' } },
      'child-tu-2',
    );
    childHooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Glob',
        tool_input: { pattern: '**/*.ts' },
        tool_response: ['src/lib.ts'],
      },
      'child-tu-2',
    );

    // Close both
    childHooks.recordMessage(createResultMessage());
    parentHooks.recordMessage(createResultMessage());

    // Verify tool calls are in the correct sessions
    const parentToolCalls = t.gad.toolCalls.getToolCalls('parent-tools-1');
    expect(parentToolCalls).toHaveLength(1);
    expect(parentToolCalls[0].toolName).toBe('Read');

    const childToolCalls = t.gad.toolCalls.getToolCalls('child-tools-1');
    expect(childToolCalls).toHaveLength(2);
    expect(childToolCalls[0].toolName).toBe('Grep');
    expect(childToolCalls[1].toolName).toBe('Glob');

    // Verify child session has parent reference
    const childSession = t.gad.sessions.getSession('child-tools-1');
    expect(childSession!.parentSessionId).toBe('parent-tools-1');

    // Both sessions should be ended
    const parentSession = t.gad.sessions.getSession('parent-tools-1');
    expect(parentSession!.endedAt).not.toBeNull();
    expect(childSession!.endedAt).not.toBeNull();
  });

  it('should support multiple children under one parent', () => {
    t = createTestGad({ 'src/root.ts': 'root\n' });

    parentHooks = t.gad.createAgentHooks();
    parentHooks.recordMessage(createSystemInitMessage('parent-multi'));

    // Create first child
    const child1Hooks = t.gad.createAgentHooks({ parentSessionId: 'parent-multi' });
    child1Hooks.recordMessage(createSystemInitMessage('child-1'));
    child1Hooks.recordMessage(createAssistantMessage('Child 1 working.'));
    child1Hooks.recordMessage(createResultMessage());

    // Create second child
    const child2Hooks = t.gad.createAgentHooks({ parentSessionId: 'parent-multi' });
    child2Hooks.recordMessage(createSystemInitMessage('child-2'));
    child2Hooks.recordMessage(createAssistantMessage('Child 2 working.'));
    child2Hooks.recordMessage(createResultMessage());

    parentHooks.recordMessage(createResultMessage());

    // Verify all sessions
    const parent = t.gad.sessions.getSession('parent-multi');
    const child1 = t.gad.sessions.getSession('child-1');
    const child2 = t.gad.sessions.getSession('child-2');

    expect(parent).not.toBeNull();
    expect(child1).not.toBeNull();
    expect(child2).not.toBeNull();

    expect(parent!.parentSessionId).toBeNull();
    expect(child1!.parentSessionId).toBe('parent-multi');
    expect(child2!.parentSessionId).toBe('parent-multi');

    // All ended
    expect(parent!.endedAt).not.toBeNull();
    expect(child1!.endedAt).not.toBeNull();
    expect(child2!.endedAt).not.toBeNull();
  });
});
