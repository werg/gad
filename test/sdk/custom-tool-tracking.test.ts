import { describe, it, expect, afterEach } from 'vitest';
import { createTestGad, type TestGad } from '../helpers/test-gad.js';
import {
  createSystemInitMessage,
  createResultMessage,
} from '../helpers/sdk-mock.js';
import type { AgentHooks } from '../../src/hooks/agents-sdk.js';

describe('SDK: Custom Tool Tracking', () => {
  let t: TestGad;
  let hooks: AgentHooks;

  afterEach(() => {
    try { hooks?.close(); } catch { /* already closed */ }
    t?.cleanup();
  });

  it('should track a custom tool name without crashing', () => {
    t = createTestGad({ 'src/app.ts': 'console.log("hi");\n' });
    hooks = t.gad.createAgentHooks();

    const sessionId = 'custom-tool-session';
    hooks.recordMessage(createSystemInitMessage(sessionId));

    // PreToolUse for custom tool
    hooks.sdkHooks.PreToolUse[0].callback(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'MyCustomTool',
        tool_input: { query: 'find me something', extra: 42 },
      },
      'tu-custom-1',
    );

    // PostToolUse for custom tool
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'MyCustomTool',
        tool_input: { query: 'find me something', extra: 42 },
        tool_response: 'Custom tool result',
      },
      'tu-custom-1',
    );

    hooks.recordMessage(createResultMessage());

    // Verify tool call was recorded
    const toolCalls = t.gad.toolCalls.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('MyCustomTool');
    expect(toolCalls[0].isMutation).toBe(false);
    expect(toolCalls[0].resultSummary).toContain('Custom tool result');
  });

  it('should handle multiple unknown tool types in one session', () => {
    t = createTestGad({});
    hooks = t.gad.createAgentHooks();

    hooks.recordMessage(createSystemInitMessage('multi-custom-session'));

    const tools = ['ToolA', 'ToolB', 'AnotherUnknown'];
    for (let i = 0; i < tools.length; i++) {
      const toolName = tools[i];
      const tuId = `tu-multi-${i}`;
      hooks.sdkHooks.PreToolUse[0].callback(
        { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: {} },
        tuId,
      );
      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: toolName,
          tool_input: {},
          tool_response: `result-${i}`,
        },
        tuId,
      );
    }

    hooks.recordMessage(createResultMessage());

    const toolCalls = t.gad.toolCalls.getToolCalls('multi-custom-session');
    expect(toolCalls).toHaveLength(3);
    expect(toolCalls.map((tc) => tc.toolName)).toEqual(tools);
    expect(toolCalls.every((tc) => !tc.isMutation)).toBe(true);
  });
});
