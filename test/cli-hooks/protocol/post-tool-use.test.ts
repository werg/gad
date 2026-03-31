import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../../../src/db/database.js';
import { BlobStore } from '../../../src/cas/blob-store.js';
import { MigrationRunner } from '../../../src/db/migrations.js';
import { migration001Initial } from '../../../src/db/migrations/001-initial.js';
import { FileTracker } from '../../../src/tracking/file-tracker.js';
import { SessionTracker } from '../../../src/tracking/session-tracker.js';
import { ToolCallTracker } from '../../../src/tracking/tool-call-tracker.js';
import { PlanTracker } from '../../../src/tracking/plan-tracker.js';
import { createClaudeCodeHooks } from '../../../src/hooks/claude-code.js';

describe('PostToolUse for each tool type', () => {
  let tmpDir: string;
  let repoPath: string;
  let db: Database;
  let blobs: BlobStore;
  let fileTracker: FileTracker;
  let sessionTracker: SessionTracker;
  let toolCallTracker: ToolCallTracker;
  let planTracker: PlanTracker;
  const sessionId = 'post-tool-session';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-post-tool-test-'));
    repoPath = join(tmpDir, 'repo');
    mkdirSync(repoPath, { recursive: true });
    mkdirSync(join(repoPath, 'src'), { recursive: true });

    db = new Database(join(tmpDir, 'test.db'));
    blobs = new BlobStore(join(tmpDir, 'blobs'));
    const runner = new MigrationRunner(db);
    runner.addMigration(migration001Initial);
    runner.runAll();

    fileTracker = new FileTracker(db, blobs, repoPath);
    sessionTracker = new SessionTracker(db);
    toolCallTracker = new ToolCallTracker(db, blobs);
    planTracker = new PlanTracker(db, blobs);

    writeFileSync(join(repoPath, 'src', 'index.ts'), 'export function main() { return 42; }');
  });

  afterEach(() => {
    try { db.close(); } catch { /* already closed */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeHooks() {
    return createClaudeCodeHooks({
      fileTracker,
      sessionTracker,
      toolCallTracker,
      planTracker,
      blobs,
      repoPath,
      sessionId,
      gitBranch: 'main',
    });
  }

  it('Edit: should record mutation with old_string/new_string', () => {
    const hooks = makeHooks();
    const filePath = join(repoPath, 'src', 'index.ts');

    hooks.preToolUse('Edit', {
      file_path: filePath,
      old_string: 'return 42;',
      new_string: 'return 99;',
    }, 'tu-edit');

    writeFileSync(filePath, 'export function main() { return 99; }');

    hooks.postToolUse('Edit', {
      file_path: filePath,
      old_string: 'return 42;',
      new_string: 'return 99;',
    }, 'Edit completed', 'tu-edit');

    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].isMutation).toBe(true);

    const mutations = toolCallTracker.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].mutationType).toBe('edit');
    expect(mutations[0].oldString).toBe('return 42;');
    expect(mutations[0].newString).toBe('return 99;');
    expect(mutations[0].filePath).toBe('src/index.ts');
    expect(mutations[0].beforeHash).not.toBeNull();
    expect(mutations[0].afterHash).not.toBeNull();
    expect(mutations[0].beforeHash).not.toBe(mutations[0].afterHash);
  });

  it('Write (new file): should record create mutation with null beforeHash', () => {
    const hooks = makeHooks();
    const filePath = join(repoPath, 'src', 'utils.ts');

    hooks.preToolUse('Write', { file_path: filePath }, 'tu-write-new');

    const content = 'export function add(a: number, b: number) { return a + b; }';
    writeFileSync(filePath, content);

    hooks.postToolUse('Write', {
      file_path: filePath,
      content,
    }, 'Write completed', 'tu-write-new');

    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].isMutation).toBe(true);

    const mutations = toolCallTracker.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].mutationType).toBe('create');
    expect(mutations[0].beforeHash).toBeNull();
    expect(mutations[0].afterHash).not.toBeNull();
    expect(mutations[0].filePath).toBe('src/utils.ts');

    // Verify the after content is stored in the blob store
    const storedContent = blobs.retrieveString(mutations[0].afterHash!);
    expect(storedContent).toBe(content);
  });

  it('Read: should record file read', () => {
    const hooks = makeHooks();
    const filePath = join(repoPath, 'src', 'index.ts');
    const fileContent = 'export function main() { return 42; }';

    hooks.preToolUse('Read', { file_path: filePath }, 'tu-read');
    hooks.postToolUse('Read', { file_path: filePath }, fileContent, 'tu-read');

    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].isMutation).toBe(false);
    expect(toolCalls[0].toolName).toBe('Read');

    const reads = toolCallTracker.getReadsForToolCall(toolCalls[0].id);
    expect(reads).toHaveLength(1);
    expect(reads[0].readType).toBe('file');
    expect(reads[0].filePath).toBe('src/index.ts');
    expect(reads[0].contentHash).toBeDefined();
    expect(reads[0].sourceBlobHash).toBeDefined();

    // Verify the response content is stored
    const storedContent = blobs.retrieveString(reads[0].contentHash);
    expect(storedContent).toBe(fileContent);
  });

  it('Grep: should record grep_match read', () => {
    const hooks = makeHooks();
    const grepResponse = 'src/index.ts:1:export function main() { return 42; }';

    hooks.preToolUse('Grep', { pattern: 'main' }, 'tu-grep');
    hooks.postToolUse('Grep', { pattern: 'main' }, grepResponse, 'tu-grep');

    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].isMutation).toBe(false);
    expect(toolCalls[0].toolName).toBe('Grep');

    const reads = toolCallTracker.getReadsForToolCall(toolCalls[0].id);
    expect(reads).toHaveLength(1);
    expect(reads[0].readType).toBe('grep_match');
    expect(reads[0].contentHash).toBeDefined();

    // Verify stored content matches the grep response
    const storedContent = blobs.retrieveString(reads[0].contentHash);
    expect(storedContent).toBe(grepResponse);

    // Verify metadata contains the pattern
    expect(reads[0].metadata).toBeDefined();
    const metadata = JSON.parse(reads[0].metadata!);
    expect(metadata.pattern).toBe('main');
  });

  it('Glob: should record glob_result read', () => {
    const hooks = makeHooks();
    const globResponse = ['src/index.ts', 'src/utils.ts'];

    hooks.preToolUse('Glob', { pattern: '**/*.ts' }, 'tu-glob');
    hooks.postToolUse('Glob', { pattern: '**/*.ts' }, globResponse, 'tu-glob');

    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].isMutation).toBe(false);
    expect(toolCalls[0].toolName).toBe('Glob');

    const reads = toolCallTracker.getReadsForToolCall(toolCalls[0].id);
    expect(reads).toHaveLength(1);
    expect(reads[0].readType).toBe('glob_result');
    expect(reads[0].contentHash).toBeDefined();

    // Verify stored content is the JSON-serialized glob response
    const storedContent = blobs.retrieveString(reads[0].contentHash);
    expect(JSON.parse(storedContent!)).toEqual(globResponse);

    // Verify metadata contains the pattern
    expect(reads[0].metadata).toBeDefined();
    const metadata = JSON.parse(reads[0].metadata!);
    expect(metadata.pattern).toBe('**/*.ts');
  });

  it('Write (overwrite existing): should record write mutation with non-null beforeHash', () => {
    const hooks = makeHooks();
    const filePath = join(repoPath, 'src', 'index.ts');

    hooks.preToolUse('Write', { file_path: filePath }, 'tu-write-overwrite');

    const newContent = 'export function main() { return 0; }';
    writeFileSync(filePath, newContent);

    hooks.postToolUse('Write', {
      file_path: filePath,
      content: newContent,
    }, 'Write completed', 'tu-write-overwrite');

    const toolCalls = toolCallTracker.getToolCalls(sessionId);
    const mutations = toolCallTracker.getMutationsForToolCall(toolCalls[0].id);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].mutationType).toBe('write');
    expect(mutations[0].beforeHash).not.toBeNull();
    expect(mutations[0].afterHash).not.toBeNull();
    expect(mutations[0].beforeHash).not.toBe(mutations[0].afterHash);
  });
});
