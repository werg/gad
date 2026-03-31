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

describe('SDK: Multi-Tool Agent (Glob -> Grep -> Read -> Edit)', () => {
  let t: TestGad;
  let hooks: AgentHooks;

  afterEach(() => {
    try { hooks?.close(); } catch { /* already closed */ }
    t?.cleanup();
  });

  it('should track a full Glob -> Grep -> Read -> Edit sequence', () => {
    t = createTestGad({
      'src/app.ts': 'export function main() {\n  console.log("app");\n}\n',
      'src/utils.ts': 'export function helper() {\n  return 42;\n}\n',
      'src/config.ts': 'export const config = { debug: false };\n',
    });
    hooks = t.gad.createAgentHooks();

    const sessionId = 'multi-tool-session-1';
    hooks.recordMessage(createSystemInitMessage(sessionId));

    // --- Step 1: Glob ---
    hooks.sdkHooks.PreToolUse[0].callback(
      { hook_event_name: 'PreToolUse', tool_name: 'Glob', tool_input: { pattern: 'src/**/*.ts' } },
      'tu-glob-1',
    );
    const globResponse = ['src/app.ts', 'src/utils.ts', 'src/config.ts'];
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Glob',
        tool_input: { pattern: 'src/**/*.ts' },
        tool_response: globResponse,
      },
      'tu-glob-1',
    );

    hooks.recordMessage(createAssistantMessage([
      { type: 'tool_use', id: 'tu-glob-1', name: 'Glob', input: { pattern: 'src/**/*.ts' } },
    ]));
    hooks.recordMessage(createToolResultMessage([
      { type: 'tool_result', tool_use_id: 'tu-glob-1', content: JSON.stringify(globResponse) },
    ]));

    // --- Step 2: Grep ---
    hooks.sdkHooks.PreToolUse[0].callback(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Grep',
        tool_input: { pattern: 'console\\.log', path: t.repoPath },
      },
      'tu-grep-1',
    );
    const grepResponse = 'src/app.ts:2:  console.log("app");';
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Grep',
        tool_input: { pattern: 'console\\.log', path: t.repoPath },
        tool_response: grepResponse,
      },
      'tu-grep-1',
    );

    hooks.recordMessage(createAssistantMessage([
      { type: 'tool_use', id: 'tu-grep-1', name: 'Grep', input: { pattern: 'console\\.log' } },
    ]));
    hooks.recordMessage(createToolResultMessage([
      { type: 'tool_result', tool_use_id: 'tu-grep-1', content: grepResponse },
    ]));

    // --- Step 3: Read ---
    const appPath = join(t.repoPath, 'src/app.ts');
    hooks.sdkHooks.PreToolUse[0].callback(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: appPath } },
      'tu-read-1',
    );
    const readResponse = 'export function main() {\n  console.log("app");\n}\n';
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: appPath },
        tool_response: readResponse,
      },
      'tu-read-1',
    );

    hooks.recordMessage(createAssistantMessage([
      { type: 'tool_use', id: 'tu-read-1', name: 'Read', input: { file_path: appPath } },
    ]));
    hooks.recordMessage(createToolResultMessage([
      { type: 'tool_result', tool_use_id: 'tu-read-1', content: readResponse },
    ]));

    // --- Step 4: Edit ---
    hooks.sdkHooks.PreToolUse[0].callback(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: {
          file_path: appPath,
          old_string: 'console.log("app")',
          new_string: 'console.log("app v2")',
        },
      },
      'tu-edit-1',
    );

    // Simulate edit on disk
    writeFileSync(appPath, 'export function main() {\n  console.log("app v2");\n}\n');

    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Edit',
        tool_input: {
          file_path: appPath,
          old_string: 'console.log("app")',
          new_string: 'console.log("app v2")',
        },
        tool_response: 'Edit applied successfully',
      },
      'tu-edit-1',
    );

    hooks.recordMessage(createAssistantMessage('Done! Updated the log message.'));
    hooks.recordMessage(createResultMessage());

    // --- Verify ---

    const toolCalls = t.gad.toolCalls.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(4);

    // Glob
    expect(toolCalls[0].toolName).toBe('Glob');
    expect(toolCalls[0].isMutation).toBe(false);
    const globReads = t.gad.toolCalls.getReadsForToolCall(toolCalls[0].id);
    expect(globReads).toHaveLength(1);
    expect(globReads[0].readType).toBe('glob_result');
    const globMeta = JSON.parse(globReads[0].metadata!);
    expect(globMeta.pattern).toBe('src/**/*.ts');

    // Grep
    expect(toolCalls[1].toolName).toBe('Grep');
    expect(toolCalls[1].isMutation).toBe(false);
    const grepReads = t.gad.toolCalls.getReadsForToolCall(toolCalls[1].id);
    expect(grepReads).toHaveLength(1);
    expect(grepReads[0].readType).toBe('grep_match');
    const grepMeta = JSON.parse(grepReads[0].metadata!);
    expect(grepMeta.pattern).toBe('console\\.log');

    // Read
    expect(toolCalls[2].toolName).toBe('Read');
    expect(toolCalls[2].isMutation).toBe(false);
    const fileReads = t.gad.toolCalls.getReadsForToolCall(toolCalls[2].id);
    expect(fileReads).toHaveLength(1);
    expect(fileReads[0].readType).toBe('file');
    expect(fileReads[0].filePath).toBe('src/app.ts');

    // Edit
    expect(toolCalls[3].toolName).toBe('Edit');
    expect(toolCalls[3].isMutation).toBe(true);
    const editMutations = t.gad.toolCalls.getMutationsForToolCall(toolCalls[3].id);
    expect(editMutations).toHaveLength(1);
    expect(editMutations[0].filePath).toBe('src/app.ts');
    expect(editMutations[0].mutationType).toBe('edit');
  });

  it('should track multiple Reads across different files', () => {
    t = createTestGad({
      'src/a.ts': 'const a = 1;\n',
      'src/b.ts': 'const b = 2;\n',
      'src/c.ts': 'const c = 3;\n',
    });
    hooks = t.gad.createAgentHooks();

    hooks.recordMessage(createSystemInitMessage('multi-read-session'));

    const files = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
    for (let i = 0; i < files.length; i++) {
      const filePath = join(t.repoPath, files[i]);
      const toolUseId = `tu-read-${i}`;

      hooks.sdkHooks.PreToolUse[0].callback(
        { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: filePath } },
        toolUseId,
      );
      hooks.sdkHooks.PostToolUse[0].callback(
        {
          hook_event_name: 'PostToolUse',
          tool_name: 'Read',
          tool_input: { file_path: filePath },
          tool_response: `file content of ${files[i]}`,
        },
        toolUseId,
      );
    }

    const sessionId = hooks.getSessionId()!;
    const toolCalls = t.gad.toolCalls.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(3);

    for (let i = 0; i < files.length; i++) {
      expect(toolCalls[i].toolName).toBe('Read');
      const reads = t.gad.toolCalls.getReadsForToolCall(toolCalls[i].id);
      expect(reads).toHaveLength(1);
      expect(reads[0].filePath).toBe(files[i]);
      expect(reads[0].readType).toBe('file');
    }
  });

  it('should track Grep with no file path (directory search)', () => {
    t = createTestGad({ 'src/main.ts': 'console.log("main");\n' });
    hooks = t.gad.createAgentHooks();

    hooks.recordMessage(createSystemInitMessage('grep-no-path-session'));

    hooks.sdkHooks.PreToolUse[0].callback(
      { hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'TODO' } },
      'tu-grep-nopath',
    );
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Grep',
        tool_input: { pattern: 'TODO' },
        tool_response: 'No matches found',
      },
      'tu-grep-nopath',
    );

    const sid = hooks.getSessionId()!;
    const toolCalls = t.gad.toolCalls.getToolCalls(sid);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolName).toBe('Grep');

    const reads = t.gad.toolCalls.getReadsForToolCall(toolCalls[0].id);
    expect(reads).toHaveLength(1);
    expect(reads[0].readType).toBe('grep_match');
    expect(reads[0].contentHash).toBeDefined();
  });
});
