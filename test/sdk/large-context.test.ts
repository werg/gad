import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../helpers/test-gad.js';
import {
  createSystemInitMessage,
  createResultMessage,
} from '../helpers/sdk-mock.js';
import type { AgentHooks } from '../../src/hooks/agents-sdk.js';

describe('SDK: Large Context / Partial Reads', () => {
  let t: TestGad;
  let hooks: AgentHooks;

  afterEach(() => {
    try { hooks?.close(); } catch { /* */ }
    t?.cleanup();
  });

  it('should record offset and limit for partial reads', () => {
    // Generate a large file with 150 lines
    const lines: string[] = [];
    for (let i = 1; i <= 150; i++) {
      lines.push(`export const line${i} = ${i};`);
    }
    const fullContent = lines.join('\n') + '\n';

    t = createTestGad({ 'src/large.ts': fullContent });
    hooks = t.gad.createAgentHooks();

    hooks.recordMessage(createSystemInitMessage('partial-read-session'));

    const filePath = join(t.repoPath, 'src/large.ts');

    // Simulate a Read with offset=10 and limit=20 (read lines 10-30)
    const offset = 10;
    const limit = 20;
    const sliceLines = lines.slice(offset, offset + limit);
    const sliceContent = sliceLines.map((l, i) => `${offset + i + 1}\t${l}`).join('\n');

    hooks.sdkHooks.PreToolUse[0].callback(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { file_path: filePath, offset, limit },
      },
      'tu-partial-read',
    );
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: filePath, offset, limit },
        tool_response: sliceContent,
      },
      'tu-partial-read',
    );

    hooks.recordMessage(createResultMessage());

    const toolCalls = t.gad.toolCalls.getToolCalls('partial-read-session');
    expect(toolCalls).toHaveLength(1);

    const reads = t.gad.toolCalls.getReadsForToolCall(toolCalls[0].id);
    expect(reads).toHaveLength(1);
    expect(reads[0].readType).toBe('file');
    expect(reads[0].startLine).toBe(offset);
    expect(reads[0].endLine).toBe(offset + limit);
  });

  it('should store separate hashes for partial content and full file', () => {
    const lines: string[] = [];
    for (let i = 1; i <= 100; i++) {
      lines.push(`// Line ${i}`);
    }
    const fullContent = lines.join('\n') + '\n';

    t = createTestGad({ 'src/big.ts': fullContent });
    hooks = t.gad.createAgentHooks();

    hooks.recordMessage(createSystemInitMessage('hash-diff-session'));

    const filePath = join(t.repoPath, 'src/big.ts');
    const partialResponse = '1\t// Line 1\n2\t// Line 2\n3\t// Line 3';

    hooks.sdkHooks.PreToolUse[0].callback(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { file_path: filePath, offset: 0, limit: 3 },
      },
      'tu-hash-diff',
    );
    hooks.sdkHooks.PostToolUse[0].callback(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: filePath, offset: 0, limit: 3 },
        tool_response: partialResponse,
      },
      'tu-hash-diff',
    );

    hooks.recordMessage(createResultMessage());

    const toolCalls = t.gad.toolCalls.getToolCalls('hash-diff-session');
    const reads = t.gad.toolCalls.getReadsForToolCall(toolCalls[0].id);
    expect(reads).toHaveLength(1);

    // contentHash is from the partial response
    expect(reads[0].contentHash).toBeDefined();
    // sourceBlobHash is from the full file
    expect(reads[0].sourceBlobHash).toBeDefined();
    // They should differ since partial != full
    expect(reads[0].contentHash).not.toBe(reads[0].sourceBlobHash);
  });
});
