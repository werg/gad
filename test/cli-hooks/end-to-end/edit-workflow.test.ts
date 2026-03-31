import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';

describe('End-to-end Edit workflow', () => {
  let testGad: TestGad;

  beforeEach(() => {
    testGad = createTestGad({
      'src/config.ts': 'export const PORT = 3000;\nexport const HOST = "localhost";',
    });
  });

  afterEach(() => {
    testGad.cleanup();
  });

  it('should track a full Edit cycle through the database', () => {
    const { gad, repoPath } = testGad;
    const hooks = gad.createClaudeCodeHooks('e2e-edit-session');

    const filePath = join(repoPath, 'src', 'config.ts');
    const originalContent = readFileSync(filePath, 'utf-8');

    // Pre: capture before state
    hooks.preToolUse('Edit', {
      file_path: filePath,
      old_string: 'PORT = 3000',
      new_string: 'PORT = 8080',
    }, 'tu-edit-e2e');

    // Simulate the actual edit
    const newContent = originalContent.replace('PORT = 3000', 'PORT = 8080');
    writeFileSync(filePath, newContent);

    // Post: record the mutation
    hooks.postToolUse('Edit', {
      file_path: filePath,
      old_string: 'PORT = 3000',
      new_string: 'PORT = 8080',
    }, 'Edit completed', 'tu-edit-e2e');

    // Verify file_versions: there should be a version for this file
    const versions = gad.getFileHistory('src/config.ts');
    expect(versions.length).toBeGreaterThanOrEqual(1);
    const latestVersion = versions[versions.length - 1];
    expect(latestVersion.sessionId).toBe('e2e-edit-session');

    // Verify the content hash points to the new content
    const storedContent = gad.getFileContent(latestVersion.contentHash);
    expect(storedContent).toBe(newContent);

    // Verify mutations recorded
    const toolCalls = gad.toolCalls.getToolCalls('e2e-edit-session');
    expect(toolCalls).toHaveLength(1);
    const mutations = gad.toolCalls.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].oldString).toBe('PORT = 3000');
    expect(mutations[0].newString).toBe('PORT = 8080');

    // Verify tracked_files updated
    const tracked = gad.query<{ path: string; current_hash: string }>(
      'SELECT path, current_hash FROM tracked_files WHERE path = ?',
      ['src/config.ts'],
    );
    expect(tracked.length).toBeGreaterThanOrEqual(1);
  });

  it('should chain multiple edits on the same file correctly', () => {
    const { gad, repoPath } = testGad;
    const hooks = gad.createClaudeCodeHooks('e2e-chain-session');

    const filePath = join(repoPath, 'src', 'config.ts');

    // First edit: change PORT
    hooks.preToolUse('Edit', {
      file_path: filePath,
      old_string: 'PORT = 3000',
      new_string: 'PORT = 8080',
    }, 'tu-chain-1');

    writeFileSync(filePath, 'export const PORT = 8080;\nexport const HOST = "localhost";');

    hooks.postToolUse('Edit', {
      file_path: filePath,
      old_string: 'PORT = 3000',
      new_string: 'PORT = 8080',
    }, 'done', 'tu-chain-1');

    // Second edit: change HOST
    hooks.preToolUse('Edit', {
      file_path: filePath,
      old_string: 'HOST = "localhost"',
      new_string: 'HOST = "0.0.0.0"',
    }, 'tu-chain-2');

    writeFileSync(filePath, 'export const PORT = 8080;\nexport const HOST = "0.0.0.0";');

    hooks.postToolUse('Edit', {
      file_path: filePath,
      old_string: 'HOST = "localhost"',
      new_string: 'HOST = "0.0.0.0"',
    }, 'done', 'tu-chain-2');

    // Should have 2 tool calls
    const toolCalls = gad.toolCalls.getToolCalls('e2e-chain-session');
    expect(toolCalls).toHaveLength(2);

    // First mutation
    const mut1 = gad.toolCalls.getMutationsForToolCall(toolCalls[0].id);
    expect(mut1).toHaveLength(1);

    // Second mutation
    const mut2 = gad.toolCalls.getMutationsForToolCall(toolCalls[1].id);
    expect(mut2).toHaveLength(1);

    // Second edit's beforeHash should match first edit's afterHash
    expect(mut2[0].beforeHash).toBe(mut1[0].afterHash);

    // File versions should include both edits
    const versions = gad.getFileHistory('src/config.ts');
    expect(versions.length).toBeGreaterThanOrEqual(2);

    // Final content should be the fully edited version
    const finalVersion = versions[versions.length - 1];
    const finalContent = gad.getFileContent(finalVersion.contentHash);
    expect(finalContent).toBe('export const PORT = 8080;\nexport const HOST = "0.0.0.0";');
  });

  it('should track Write of a new file followed by Edit', () => {
    const { gad, repoPath } = testGad;
    const hooks = gad.createClaudeCodeHooks('e2e-write-edit-session');

    const filePath = join(repoPath, 'src', 'new-module.ts');

    // Write a new file
    hooks.preToolUse('Write', { file_path: filePath }, 'tu-write');
    writeFileSync(filePath, 'export function greet() { return "hello"; }');
    hooks.postToolUse('Write', {
      file_path: filePath,
      content: 'export function greet() { return "hello"; }',
    }, 'done', 'tu-write');

    // Edit the new file
    hooks.preToolUse('Edit', {
      file_path: filePath,
      old_string: '"hello"',
      new_string: '"world"',
    }, 'tu-edit');
    writeFileSync(filePath, 'export function greet() { return "world"; }');
    hooks.postToolUse('Edit', {
      file_path: filePath,
      old_string: '"hello"',
      new_string: '"world"',
    }, 'done', 'tu-edit');

    const toolCalls = gad.toolCalls.getToolCalls('e2e-write-edit-session');
    expect(toolCalls).toHaveLength(2);

    // Write mutation
    const writeMut = gad.toolCalls.getMutationsForToolCall(toolCalls[0].id);
    expect(writeMut).toHaveLength(1);
    expect(writeMut[0].mutationType).toBe('create');
    expect(writeMut[0].beforeHash).toBeNull();

    // Edit mutation
    const editMut = gad.toolCalls.getMutationsForToolCall(toolCalls[1].id);
    expect(editMut).toHaveLength(1);
    expect(editMut[0].mutationType).toBe('edit');
    expect(editMut[0].beforeHash).toBe(writeMut[0].afterHash);
  });
});
