import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';
import { Gad } from '../../src/gad.js';

describe('Gad', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-main-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('Gad.init', () => {
    it('should create .gad directory', () => {
      const gad = Gad.init(tmpDir);
      try {
        expect(existsSync(join(tmpDir, '.gad'))).toBe(true);
        expect(existsSync(join(tmpDir, '.gad', 'gad.db'))).toBe(true);
      } finally {
        gad.close();
      }
    });

    it('should create config.json with correct defaults', () => {
      const gad = Gad.init(tmpDir);
      try {
        const configPath = join(tmpDir, '.gad', 'config.json');
        expect(existsSync(configPath)).toBe(true);

        const config = JSON.parse(readFileSync(configPath, 'utf-8'));
        expect(config.version).toBe(1);
        expect(config.repoRoot).toBe(tmpDir);
        expect(config.trackPatterns).toEqual(['**/*']);
        expect(config.respectGitignore).toBe(true);
        expect(config.ignorePatterns).toEqual(['.git/**', '.gad/**']);
        expect(config.treeSitter.enabled).toBe(true);
        expect(config.sqlite.walMode).toBe(true);
      } finally {
        gad.close();
      }
    });

    it('should apply custom options to config', () => {
      const gad = Gad.init(tmpDir, {
        trackPatterns: ['src/**/*.ts'],
        ignorePatterns: ['node_modules/**'],
        parseLanguages: ['typescript', 'javascript'],
      });
      try {
        const config = gad.getConfig();
        expect(config.trackPatterns).toEqual(['src/**/*.ts']);
        expect(config.ignorePatterns).toEqual(['node_modules/**']);
        expect(config.treeSitter.languages).toEqual(['typescript', 'javascript']);
      } finally {
        gad.close();
      }
    });

    it('should expose all subsystem modules', () => {
      const gad = Gad.init(tmpDir);
      try {
        expect(gad.blobs).toBeDefined();
        expect(gad.db).toBeDefined();
        expect(gad.files).toBeDefined();
        expect(gad.sessions).toBeDefined();
        expect(gad.toolCalls).toBeDefined();
        expect(gad.plans).toBeDefined();
        expect(gad.parser).toBeDefined();
        expect(gad.chunks).toBeDefined();
        expect(gad.semantic).toBeDefined();
        expect(gad.jsonl).toBeDefined();
      } finally {
        gad.close();
      }
    });
  });

  describe('Gad.open', () => {
    it('should open an existing .gad directory', () => {
      const gad1 = Gad.init(tmpDir);
      gad1.close();

      const gad2 = Gad.open(tmpDir);
      try {
        expect(gad2.getRepoPath()).toBe(tmpDir);
        expect(gad2.getGadDir()).toBe(join(tmpDir, '.gad'));
      } finally {
        gad2.close();
      }
    });

    it('should throw if no .gad directory exists', () => {
      expect(() => Gad.open(tmpDir)).toThrow('No .gad directory found');
    });

    it('should load config from config.json', () => {
      const gad1 = Gad.init(tmpDir, {
        trackPatterns: ['*.ts'],
      });
      gad1.close();

      const gad2 = Gad.open(tmpDir);
      try {
        const config = gad2.getConfig();
        expect(config.trackPatterns).toEqual(['*.ts']);
      } finally {
        gad2.close();
      }
    });

    it('should use defaults when config.json is missing', () => {
      // Init, then delete config.json
      const gad1 = Gad.init(tmpDir);
      gad1.close();

      const configPath = join(tmpDir, '.gad', 'config.json');
      rmSync(configPath);
      expect(existsSync(configPath)).toBe(false);

      const gad2 = Gad.open(tmpDir);
      try {
        const config = gad2.getConfig();
        expect(config.version).toBe(1);
        expect(config.trackPatterns).toEqual(['**/*']);
      } finally {
        gad2.close();
      }
    });
  });

  describe('snapshotFile', () => {
    it('should snapshot a file through the Gad class', () => {
      const gad = Gad.init(tmpDir);
      try {
        const filePath = 'hello.txt';
        writeFileSync(join(tmpDir, filePath), 'Hello, world!');

        const version = gad.snapshotFile(filePath);
        expect(version.path).toBe(filePath);
        expect(version.contentHash).toBeDefined();
        expect(version.contentHash.length).toBeGreaterThan(0);

        // Retrieve content via convenience method
        const content = gad.getFileContent(version.contentHash);
        expect(content).toBe('Hello, world!');
      } finally {
        gad.close();
      }
    });

    it('should track files after snapshot', () => {
      const gad = Gad.init(tmpDir);
      try {
        writeFileSync(join(tmpDir, 'a.txt'), 'aaa');
        writeFileSync(join(tmpDir, 'b.txt'), 'bbb');

        gad.snapshotFile('a.txt');
        gad.snapshotFile('b.txt');

        const tracked = gad.getTrackedFiles();
        expect(tracked.length).toBe(2);
        const paths = tracked.map((t) => t.path).sort();
        expect(paths).toEqual(['a.txt', 'b.txt']);
      } finally {
        gad.close();
      }
    });
  });

  describe('session + turn flow', () => {
    it('should create a session, record turns, and end it', () => {
      const gad = Gad.init(tmpDir);
      try {
        const session = gad.createSession({ source: 'test' });
        expect(session.id).toBeDefined();
        expect(session.source).toBe('test');
        expect(session.endedAt).toBeNull();

        const turn1 = gad.recordTurn({
          sessionId: session.id,
          role: 'user',
          content: 'Hello',
          turnIndex: 0,
        });
        expect(turn1.role).toBe('user');
        expect(turn1.content).toBe('Hello');

        const turn2 = gad.recordTurn({
          sessionId: session.id,
          role: 'assistant',
          content: 'Hi there!',
          turnIndex: 1,
        });
        expect(turn2.role).toBe('assistant');

        gad.endSession(session.id);

        const ended = gad.sessions.getSession(session.id);
        expect(ended).not.toBeNull();
        expect(ended!.endedAt).not.toBeNull();
      } finally {
        gad.close();
      }
    });
  });

  describe('tool call tracking', () => {
    it('should begin a tool call and record reads/mutations', () => {
      const gad = Gad.init(tmpDir);
      try {
        const session = gad.createSession({ source: 'test' });

        const handle = gad.beginToolCall({
          sessionId: session.id,
          toolName: 'Read',
        });
        expect(handle.id).toBeDefined();

        const contentHash = gad.blobs.store('file content');
        handle.recordRead({
          readType: 'file',
          filePath: 'src/index.ts',
          contentHash,
        });
        handle.complete('Read src/index.ts');

        const reads = gad.toolCalls.getReadsForToolCall(handle.id);
        expect(reads).toHaveLength(1);
        expect(reads[0].filePath).toBe('src/index.ts');
      } finally {
        gad.close();
      }
    });
  });

  describe('plan tracking', () => {
    it('should record and retrieve active plans', () => {
      const gad = Gad.init(tmpDir);
      try {
        const plan1 = gad.recordPlan({ content: 'Plan A', title: 'First plan' });
        const plan2 = gad.recordPlan({ content: 'Plan B', title: 'Second plan' });

        const active = gad.getActivePlans();
        expect(active.length).toBe(2);

        gad.supersedePlan(plan1.id, plan2.id);

        const activeAfter = gad.getActivePlans();
        expect(activeAfter.length).toBe(1);
        expect(activeAfter[0].title).toBe('Second plan');

        const chain = gad.getPlanChain(plan2.id);
        expect(chain.length).toBe(2);
      } finally {
        gad.close();
      }
    });
  });

  describe('semantic chunks + graph', () => {
    it('should create chunks and relate them', () => {
      const gad = Gad.init(tmpDir);
      try {
        const chunk1 = gad.createChunk({ content: 'chunk alpha', chunkType: 'decision' });
        const chunk2 = gad.createChunk({ content: 'chunk beta', chunkType: 'rationale' });

        gad.relateChunk(chunk1.contentHash, 'chunk', chunk2.contentHash);

        const graph = gad.walkDependencies(chunk1.contentHash);
        expect(graph.nodes.size).toBeGreaterThan(0);
        expect(graph.edges.length).toBeGreaterThan(0);
      } finally {
        gad.close();
      }
    });

    it('should supersede chunks', () => {
      const gad = Gad.init(tmpDir);
      try {
        const chunk1 = gad.createChunk({ content: 'old idea' });
        const chunk2 = gad.createChunk({ content: 'new idea' });
        gad.supersedeChunk(chunk1.contentHash, chunk2.contentHash);

        const active = gad.getActiveChunks();
        const hashes = active.map((c) => c.contentHash);
        expect(hashes).toContain(chunk2.contentHash);
        expect(hashes).not.toContain(chunk1.contentHash);
      } finally {
        gad.close();
      }
    });
  });

  describe('git context', () => {
    it('should return branch/commit in a git repo', () => {
      // Init a git repo in the temp dir
      execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
      execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
      execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });
      writeFileSync(join(tmpDir, 'README.md'), 'test');
      execSync('git add . && git commit -m "initial"', { cwd: tmpDir, stdio: 'pipe' });

      const gad = Gad.init(tmpDir);
      try {
        const branch = gad.getCurrentBranch();
        expect(branch).toBeDefined();
        expect(typeof branch).toBe('string');
        // Branch should be 'main' or 'master' depending on git config
        expect(['main', 'master']).toContain(branch);

        const commit = gad.getCurrentCommit();
        expect(commit).toBeDefined();
        expect(commit!.length).toBe(40); // full SHA
      } finally {
        gad.close();
      }
    });

    it('should return null for branch/commit outside a git repo', () => {
      const gad = Gad.init(tmpDir);
      try {
        // tmpDir is not a git repo (unless git init was run)
        const branch = gad.getCurrentBranch();
        const commit = gad.getCurrentCommit();
        // In a non-git dir, these should return null
        expect(branch).toBeNull();
        expect(commit).toBeNull();
      } finally {
        gad.close();
      }
    });
  });

  describe('raw SQL', () => {
    it('should execute raw queries via query()', () => {
      const gad = Gad.init(tmpDir);
      try {
        const result = gad.query<{ count: number }>('SELECT count(*) as count FROM sessions');
        expect(result).toHaveLength(1);
        expect(result[0].count).toBe(0);

        // Create a session and verify
        gad.createSession({ source: 'test' });
        const result2 = gad.query<{ count: number }>('SELECT count(*) as count FROM sessions');
        expect(result2[0].count).toBe(1);
      } finally {
        gad.close();
      }
    });

    it('should execute raw SQL via execute()', () => {
      const gad = Gad.init(tmpDir);
      try {
        // Use execute to verify it works
        const session = gad.createSession({ source: 'test' });
        const result = gad.execute(
          'UPDATE sessions SET metadata = ? WHERE id = ?',
          [JSON.stringify({ custom: true }), session.id],
        );
        expect(result.changes).toBe(1);
      } finally {
        gad.close();
      }
    });
  });

  describe('transaction', () => {
    it('should wrap operations in a transaction', () => {
      const gad = Gad.init(tmpDir);
      try {
        const session = gad.transaction((g) => {
          return g.createSession({ source: 'transactional' });
        });
        expect(session.source).toBe('transactional');

        // Verify it persisted
        const fetched = gad.sessions.getSession(session.id);
        expect(fetched).not.toBeNull();
      } finally {
        gad.close();
      }
    });
  });

  describe('close', () => {
    it('should close the database', () => {
      const gad = Gad.init(tmpDir);
      gad.close();

      // After close, queries should throw
      expect(() => gad.query('SELECT 1')).toThrow();
    });
  });

  describe('createClaudeCodeHooks', () => {
    it('should return a hooks object with preToolUse and postToolUse', () => {
      const gad = Gad.init(tmpDir);
      try {
        const session = gad.createSession({ source: 'claude_code' });
        const hooks = gad.createClaudeCodeHooks(session.id);
        expect(hooks).toBeDefined();
        expect(typeof hooks.preToolUse).toBe('function');
        expect(typeof hooks.postToolUse).toBe('function');
      } finally {
        gad.close();
      }
    });
  });

  describe('createAgentHooks', () => {
    it('should return a hooks object with sdkHooks and recordMessage', () => {
      const gad = Gad.init(tmpDir);
      try {
        const hooks = gad.createAgentHooks();
        expect(hooks).toBeDefined();
        expect(hooks.sdkHooks).toBeDefined();
        expect(hooks.sdkHooks.PreToolUse).toHaveLength(1);
        expect(hooks.sdkHooks.PostToolUse).toHaveLength(1);
        expect(typeof hooks.recordMessage).toBe('function');
        expect(typeof hooks.getSessionId).toBe('function');
        expect(typeof hooks.close).toBe('function');
      } finally {
        gad.close();
      }
    });
  });

  describe('getRepoPath and getGadDir', () => {
    it('should return correct paths', () => {
      const gad = Gad.init(tmpDir);
      try {
        expect(gad.getRepoPath()).toBe(tmpDir);
        expect(gad.getGadDir()).toBe(join(tmpDir, '.gad'));
      } finally {
        gad.close();
      }
    });
  });

  describe('diffVersions', () => {
    it('should produce a diff between two file versions', () => {
      const gad = Gad.init(tmpDir);
      try {
        writeFileSync(join(tmpDir, 'diff.txt'), 'version 1\n');
        const v1 = gad.snapshotFile('diff.txt');

        writeFileSync(join(tmpDir, 'diff.txt'), 'version 2\n');
        const v2 = gad.snapshotFile('diff.txt');

        const diff = gad.diffVersions(v1.contentHash, v2.contentHash);
        expect(diff).toContain('version 1');
        expect(diff).toContain('version 2');
      } finally {
        gad.close();
      }
    });
  });
});
