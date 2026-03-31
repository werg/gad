import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../helpers/test-gad.js';
import {
  createSystemInitMessage,
  createAssistantMessage,
  createToolResultMessage,
  createResultMessage,
} from '../helpers/sdk-mock.js';
import type { AgentHooks } from '../../src/hooks/agents-sdk.js';

describe('SDK: Plan-Driven Agent', () => {
  let t: TestGad;
  let hooks: AgentHooks;

  afterEach(() => {
    try { hooks?.close(); } catch { /* already closed */ }
    t?.cleanup();
  });

  it('should record plan, reads, and edits in the same session', () => {
    const planContent = '# Plan\n1. Read src/math.ts\n2. Add divide function\n';
    t = createTestGad({
      'src/math.ts': 'export function add(a: number, b: number) { return a + b; }\n',
    });
    hooks = t.gad.createAgentHooks();

    const sessionId = 'plan-session-1';
    hooks.recordMessage(createSystemInitMessage(sessionId));

    // 1. Record a plan
    const plan = t.gad.recordPlan({
      content: planContent,
      title: 'Add divide function',
      sessionId,
    });
    expect(plan).toBeDefined();
    expect(plan.sessionId).toBe(sessionId);

    // 2. Simulate agent reading the file
    const filePath = join(t.repoPath, 'src/math.ts');
    hooks.sdkHooks.PreToolUse[0].callback(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: filePath } },
      'tu-read-plan',
    );
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: filePath },
        tool_response: 'export function add(a: number, b: number) { return a + b; }\n',
      },
      'tu-read-plan',
    );

    // 3. Simulate agent editing based on the plan
    hooks.sdkHooks.PreToolUse[0].callback(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: {
          file_path: filePath,
          old_string: 'return a + b; }',
          new_string: 'return a + b; }\nexport function divide(a: number, b: number) { return a / b; }',
        },
      },
      'tu-edit-plan',
    );

    const edited = 'export function add(a: number, b: number) { return a + b; }\nexport function divide(a: number, b: number) { return a / b; }\n';
    writeFileSync(filePath, edited);

    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Edit',
        tool_input: {
          file_path: filePath,
          old_string: 'return a + b; }',
          new_string: 'return a + b; }\nexport function divide(a: number, b: number) { return a / b; }',
        },
        tool_response: 'Edit applied',
      },
      'tu-edit-plan',
    );

    hooks.recordMessage(createResultMessage());

    // Verify all artifacts share the same session
    const session = t.gad.sessions.getSession(sessionId);
    expect(session).not.toBeNull();

    const toolCalls = t.gad.toolCalls.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0].toolName).toBe('Read');
    expect(toolCalls[1].toolName).toBe('Edit');

    const activePlans = t.gad.getActivePlans();
    expect(activePlans.length).toBeGreaterThanOrEqual(1);
    expect(activePlans.some((p) => p.sessionId === sessionId)).toBe(true);
  });

  it('should link plan to specific session via sessionId', () => {
    t = createTestGad({});
    hooks = t.gad.createAgentHooks();

    const sessionId = 'plan-link-session';
    hooks.recordMessage(createSystemInitMessage(sessionId));

    const plan1 = t.gad.recordPlan({
      content: 'Step 1: Do something',
      title: 'First plan',
      sessionId,
    });

    const plan2 = t.gad.recordPlan({
      content: 'Step 1: Do something else instead',
      title: 'Revised plan',
      sessionId,
    });

    // Supersede the first plan
    t.gad.supersedePlan(plan1.id, plan2.id);

    const chain = t.gad.getPlanChain(plan2.id);
    expect(chain.length).toBeGreaterThanOrEqual(2);

    hooks.recordMessage(createResultMessage());
  });
});
