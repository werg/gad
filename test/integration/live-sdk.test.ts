import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';
import { Gad } from '../../src/gad.js';

// Helper to collect messages and extract tool calls
interface CollectedSession {
  sessionId: string;
  messages: any[];
  toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }>;
  toolResults: Array<{ tool_use_id: string; content: string }>;
  resultText: string;
  cost: number;
}

async function runAgent(opts: {
  prompt: string;
  cwd: string;
  allowedTools?: string[];
  maxTurns?: number;
}): Promise<CollectedSession> {
  const session: CollectedSession = {
    sessionId: '',
    messages: [],
    toolUses: [],
    toolResults: [],
    resultText: '',
    cost: 0,
  };

  for await (const msg of query({
    prompt: opts.prompt,
    options: {
      cwd: opts.cwd,
      maxTurns: opts.maxTurns ?? 5,
      allowedTools: opts.allowedTools ?? ['Read', 'Edit', 'Write', 'Glob', 'Grep'],
      model: 'claude-haiku-4-5-20251001',
    },
  })) {
    session.messages.push(msg);

    if (msg.type === 'system' && (msg as any).subtype === 'init') {
      session.sessionId = (msg as any).session_id;
    }

    if (msg.type === 'assistant' && (msg as any).message?.content) {
      for (const block of (msg as any).message.content) {
        if (block.type === 'tool_use') {
          session.toolUses.push({ id: block.id, name: block.name, input: block.input });
        }
      }
    }

    if (msg.type === 'user' && (msg as any).message?.content) {
      const content = (msg as any).message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_result') {
            session.toolResults.push({
              tool_use_id: block.tool_use_id,
              content: typeof block.content === 'string' ? block.content : JSON.stringify(block.content),
            });
          }
        }
      }
    }

    if (msg.type === 'result') {
      session.resultText = (msg as any).result || '';
      session.cost = (msg as any).total_cost_usd || 0;
    }
  }

  return session;
}

// Resolve a file_path from tool input to an absolute path on disk.
// The SDK subprocess resolves relative paths against its cwd, so we do the same.
// Also handles paths like "~/..." by ignoring them (return as-is for relative()).
function resolveToolFilePath(inputPath: string, cwd: string): string {
  if (inputPath.startsWith('/')) return inputPath;
  if (inputPath.startsWith('~/')) return join(cwd, inputPath.slice(2));
  return join(cwd, inputPath);
}

// Helper to record a completed SDK session into gad
function recordSessionInGad(gad: Gad, repoDir: string, collected: CollectedSession): void {
  // Record messages for session/turn tracking
  const hooks = gad.createAgentHooks();
  for (const msg of collected.messages) {
    hooks.recordMessage(msg);
  }

  // Now record tool calls from the collected data
  const sid = hooks.getSessionId()!;

  // Match tool_uses with tool_results by id
  for (const tu of collected.toolUses) {
    const result = collected.toolResults.find(tr => tr.tool_use_id === tu.id);
    const isMutation = ['Edit', 'Write'].includes(tu.name);

    const handle = gad.beginToolCall({
      sessionId: sid,
      toolName: tu.name,
      parameters: tu.input,
      isMutation,
    });

    if (tu.name === 'Read' && tu.input.file_path) {
      const absPath = resolveToolFilePath(tu.input.file_path as string, repoDir);
      const relPath = relative(repoDir, absPath);
      const responseContent = result?.content || '';
      const contentHash = gad.blobs.store(responseContent);

      // Try to get source blob
      let sourceBlobHash: string | undefined;
      try {
        const fullContent = readFileSync(absPath, 'utf-8');
        sourceBlobHash = gad.blobs.store(fullContent);
      } catch { /* file may not be readable */ }

      handle.recordRead({
        readType: 'file',
        filePath: relPath,
        contentHash,
        sourceBlobHash,
        startLine: tu.input.offset as number | undefined,
        endLine: tu.input.limit ? ((tu.input.offset as number ?? 0) + (tu.input.limit as number)) : undefined,
      });
    } else if (tu.name === 'Grep') {
      const responseContent = result?.content || '';
      const contentHash = gad.blobs.store(responseContent);
      handle.recordRead({
        readType: 'grep_match',
        contentHash,
        metadata: { pattern: tu.input.pattern },
      });
    } else if (tu.name === 'Glob') {
      const responseContent = result?.content || '';
      const contentHash = gad.blobs.store(responseContent);
      handle.recordRead({
        readType: 'glob_result',
        contentHash,
        metadata: { pattern: tu.input.pattern },
      });
    } else if (tu.name === 'Edit' && tu.input.file_path) {
      const absPath = resolveToolFilePath(tu.input.file_path as string, repoDir);
      const relPath = relative(repoDir, absPath);
      try {
        const afterContent = readFileSync(absPath, 'utf-8');
        const afterHash = gad.blobs.store(afterContent);
        handle.recordMutation({
          filePath: relPath,
          beforeHash: null, // We don't have the before state
          afterHash,
          mutationType: 'edit',
          oldString: tu.input.old_string as string,
          newString: tu.input.new_string as string,
        });
      } catch { /* file may not exist after edit */ }
    } else if (tu.name === 'Write' && tu.input.file_path) {
      const absPath = resolveToolFilePath(tu.input.file_path as string, repoDir);
      const relPath = relative(repoDir, absPath);
      try {
        const afterContent = readFileSync(absPath, 'utf-8');
        const afterHash = gad.blobs.store(afterContent);
        handle.recordMutation({
          filePath: relPath,
          beforeHash: null,
          afterHash,
          mutationType: 'create',
        });
      } catch { /* file may not exist after write */ }
    }

    handle.complete(result?.content?.slice(0, 500));
  }

  hooks.close();
}

describe('Live SDK Integration', () => {
  let repoDir: string;
  let gad: Gad;

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'gad-live-sdk-'));
    execSync('git init', { cwd: repoDir, stdio: 'pipe' });
    execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: 'pipe' });
    execSync('git config user.name "Test"', { cwd: repoDir, stdio: 'pipe' });
  });

  afterEach(() => {
    try { gad?.close(); } catch { /* already closed */ }
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('should track a Read tool call from a live agent session', async () => {
    // Set up repo with a file
    writeFileSync(join(repoDir, 'hello.ts'), 'export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n');
    execSync('git add -A && git commit -m "init"', { cwd: repoDir, stdio: 'pipe' });

    // Init gad
    gad = Gad.init(repoDir);
    gad.snapshotFile('hello.ts');

    // Run real agent
    const collected = await runAgent({
      prompt: 'Use the Read tool to read the file hello.ts in this directory. Then tell me the name of the function it exports. Answer in one sentence.',
      cwd: repoDir,
      allowedTools: ['Read'],
      maxTurns: 3,
    });

    // Verify agent used Read tool
    expect(collected.toolUses.length).toBeGreaterThanOrEqual(1);
    expect(collected.toolUses.some(t => t.name === 'Read')).toBe(true);
    expect(collected.sessionId).toBeTruthy();

    // Record in gad
    recordSessionInGad(gad, repoDir, collected);

    // Verify gad state
    const sessions = gad.sessions.getSessions();
    expect(sessions.length).toBeGreaterThanOrEqual(1);

    const turns = gad.sessions.getTurns(sessions[0].id);
    expect(turns.length).toBeGreaterThanOrEqual(2); // at least assistant + tool_result

    const toolCalls = gad.toolCalls.getToolCalls(sessions[0].id);
    expect(toolCalls.length).toBeGreaterThanOrEqual(1);
    expect(toolCalls.some(tc => tc.toolName === 'Read')).toBe(true);

    // Verify reads were recorded
    const readTc = toolCalls.find(tc => tc.toolName === 'Read')!;
    const reads = gad.toolCalls.getReadsForToolCall(readTc.id);
    expect(reads.length).toBeGreaterThanOrEqual(1);
    expect(reads[0].readType).toBe('file');
  }, 120_000);

  it('should track a Read then Edit sequence from a live agent', async () => {
    writeFileSync(join(repoDir, 'calc.ts'), [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
    ].join('\n'));
    execSync('git add -A && git commit -m "init"', { cwd: repoDir, stdio: 'pipe' });

    gad = Gad.init(repoDir);
    gad.snapshotFile('calc.ts');

    const collected = await runAgent({
      prompt: 'Read calc.ts and then use the Edit tool to add a subtract function below the existing add function. The subtract function should take two numbers (a and b) and return a - b.',
      cwd: repoDir,
      allowedTools: ['Read', 'Edit'],
      maxTurns: 5,
    });

    expect(collected.toolUses.length).toBeGreaterThanOrEqual(1);

    recordSessionInGad(gad, repoDir, collected);

    const sessions = gad.sessions.getSessions();
    const sid = sessions[0].id;
    const toolCalls = gad.toolCalls.getToolCalls(sid);

    // Should have at least a Read
    expect(toolCalls.some(tc => tc.toolName === 'Read')).toBe(true);

    // Check if Edit happened (agent should edit, but be lenient)
    const editCall = toolCalls.find(tc => tc.toolName === 'Edit');
    if (editCall) {
      const mutations = gad.toolCalls.getMutationsForToolCall(editCall.id);
      expect(mutations.length).toBeGreaterThanOrEqual(1);

      // The file should contain subtract after the edit
      const content = readFileSync(join(repoDir, 'calc.ts'), 'utf-8');
      expect(content).toContain('subtract');
    }

    // Verify conversation turns captured
    const turns = gad.sessions.getTurns(sid);
    expect(turns.length).toBeGreaterThanOrEqual(2);
  }, 120_000);

  it('should track Glob and Grep and Read sequence', async () => {
    // Set up multiple files -- create directory FIRST
    mkdirSync(join(repoDir, 'src'), { recursive: true });
    writeFileSync(join(repoDir, 'src', 'foo.ts'), '// TODO: implement foo\nexport function foo() {}\n');
    writeFileSync(join(repoDir, 'src', 'bar.ts'), 'export function bar() { return 1; }\n');
    writeFileSync(join(repoDir, 'src', 'baz.ts'), '// TODO: fix baz\nexport function baz() {}\n');
    execSync('git add -A && git commit -m "init"', { cwd: repoDir, stdio: 'pipe' });

    gad = Gad.init(repoDir);

    const collected = await runAgent({
      prompt: 'First, use Glob to find all .ts files in the src/ directory. Then use Grep to search for "TODO" in the src/ directory. Then use Read to read the first file that contains a TODO comment.',
      cwd: repoDir,
      allowedTools: ['Glob', 'Grep', 'Read'],
      maxTurns: 6,
    });

    recordSessionInGad(gad, repoDir, collected);

    const sessions = gad.sessions.getSessions();
    const sid = sessions[0].id;
    const toolCalls = gad.toolCalls.getToolCalls(sid);

    // Should have used at least some of the tools
    expect(toolCalls.length).toBeGreaterThanOrEqual(1);

    // Verify reads recorded for each tool type used
    for (const tc of toolCalls) {
      if (['Glob', 'Grep', 'Read'].includes(tc.toolName)) {
        const reads = gad.toolCalls.getReadsForToolCall(tc.id);
        expect(reads.length).toBeGreaterThanOrEqual(1);
      }
    }
  }, 120_000);

  it('should track a Write (new file creation) from a live agent', async () => {
    execSync('git commit -m "init" --allow-empty', { cwd: repoDir, stdio: 'pipe' });

    gad = Gad.init(repoDir);

    const collected = await runAgent({
      prompt: `Create a new file at the absolute path ${join(repoDir, 'hello.txt')} using the Write tool. The file should contain exactly "Hello, World!" and nothing else.`,
      cwd: repoDir,
      allowedTools: ['Write'],
      maxTurns: 3,
    });

    expect(collected.toolUses.some(t => t.name === 'Write')).toBe(true);

    recordSessionInGad(gad, repoDir, collected);

    const sessions = gad.sessions.getSessions();
    const sid = sessions[0].id;
    const toolCalls = gad.toolCalls.getToolCalls(sid);
    const writeCall = toolCalls.find(tc => tc.toolName === 'Write');
    expect(writeCall).toBeDefined();

    // File should exist
    expect(existsSync(join(repoDir, 'hello.txt'))).toBe(true);

    const mutations = gad.toolCalls.getMutationsForToolCall(writeCall!.id);
    expect(mutations.length).toBeGreaterThanOrEqual(1);
    expect(mutations[0].mutationType).toBe('create');
  }, 120_000);

  it('should capture full session metadata (cost, turns, timing)', async () => {
    writeFileSync(join(repoDir, 'test.txt'), 'hello world');
    execSync('git add -A && git commit -m "init"', { cwd: repoDir, stdio: 'pipe' });

    gad = Gad.init(repoDir);

    const collected = await runAgent({
      prompt: 'Use Read to read test.txt and tell me its contents in one sentence.',
      cwd: repoDir,
      allowedTools: ['Read'],
      maxTurns: 3,
    });

    recordSessionInGad(gad, repoDir, collected);

    // Verify session has meaningful data
    const sessions = gad.sessions.getSessions();
    expect(sessions.length).toBe(1);

    const session = sessions[0];
    expect(session.source).toBe('agents_sdk');
    expect(session.endedAt).toBeTruthy(); // session was closed

    const turns = gad.sessions.getTurns(session.id);
    expect(turns.length).toBeGreaterThanOrEqual(2);

    // Should have at least an assistant turn
    expect(turns.some(t => t.role === 'assistant')).toBe(true);

    // Cost should have been recorded
    expect(collected.cost).toBeGreaterThan(0);
  }, 120_000);
});
