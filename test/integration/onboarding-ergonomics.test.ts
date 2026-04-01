import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { Gad } from '../../src/gad.js';
import { getTrackedGitFiles, getClaudeCodeProjectDir } from '../../src/git/context.js';

function setupGitRepo(files?: Record<string, string>): string {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gad-ergo-test-'));
  execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
  execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
  execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });

  if (files) {
    for (const [filePath, content] of Object.entries(files)) {
      const fullPath = join(tmpDir, filePath);
      mkdirSync(join(fullPath, '..'), { recursive: true });
      writeFileSync(fullPath, content);
    }
  }

  execSync('git add -A', { cwd: tmpDir, stdio: 'pipe' });
  execSync('git commit -m "initial" --allow-empty', { cwd: tmpDir, stdio: 'pipe' });

  return tmpDir;
}

describe('Onboarding ergonomics: Gad.init with git ls-files', () => {
  let tmpDir: string;
  let gad: Gad;

  afterEach(() => {
    gad?.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should auto-use git ls-files when in a git repo with default patterns', () => {
    tmpDir = setupGitRepo({
      'src/index.ts': 'export const hello = "world";',
      'src/utils.ts': 'export function add(a: number, b: number) { return a + b; }',
      'README.md': '# Test Project',
    });

    gad = Gad.init(tmpDir);
    const tracked = gad.getTrackedFiles();
    const paths = tracked.map(f => f.path);

    expect(paths).toContain('src/index.ts');
    expect(paths).toContain('src/utils.ts');
    expect(paths).toContain('README.md');
  });

  it('should not track files listed in .gitignore', () => {
    tmpDir = setupGitRepo({
      '.gitignore': 'dist/\n*.log\nnode_modules/\n',
      'src/app.ts': 'const app = true;',
    });

    // Add files that should be ignored (after gitignore is committed)
    // These exist on disk but git ignores them
    mkdirSync(join(tmpDir, 'dist'), { recursive: true });
    writeFileSync(join(tmpDir, 'dist/bundle.js'), 'bundled');
    writeFileSync(join(tmpDir, 'debug.log'), 'log data');
    mkdirSync(join(tmpDir, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(tmpDir, 'node_modules', 'dep', 'index.js'), 'module');

    gad = Gad.init(tmpDir);
    const tracked = gad.getTrackedFiles();
    const paths = tracked.map(f => f.path);

    expect(paths).toContain('src/app.ts');
    expect(paths).toContain('.gitignore');
    expect(paths).not.toContain('dist/bundle.js');
    expect(paths).not.toContain('debug.log');
    expect(paths).not.toContain('node_modules/dep/index.js');
  });

  it('should still use explicit trackPatterns when provided', () => {
    tmpDir = setupGitRepo({
      'src/index.ts': 'ts file',
      'src/style.css': 'css file',
      'README.md': 'readme',
    });

    gad = Gad.init(tmpDir, {
      trackPatterns: ['src/**/*.ts'],
      ignorePatterns: ['.git/**', '.gad/**'],
    });
    const tracked = gad.getTrackedFiles();
    const paths = tracked.map(f => f.path);

    expect(paths).toContain('src/index.ts');
    // CSS and README should NOT be tracked because explicit patterns were given
    expect(paths).not.toContain('src/style.css');
    expect(paths).not.toContain('README.md');
  });
});

describe('Onboarding ergonomics: onboard() method', () => {
  let tmpDir: string;
  let gad: Gad;

  afterEach(() => {
    gad?.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should replay git history during onboard', async () => {
    tmpDir = setupGitRepo({
      'src/app.ts': 'const v = 1;',
    });

    // Create a second commit
    writeFileSync(join(tmpDir, 'src/app.ts'), 'const v = 2;');
    execSync('git add -A && git commit -m "v2"', { cwd: tmpDir, stdio: 'pipe' });

    gad = Gad.init(tmpDir, { snapshotBaseline: true });

    const result = await gad.onboard({
      importSessions: false,
      replayGitHistory: true,
      gitHistoryLimit: 50,
    });

    expect(result.filesTracked).toBeGreaterThanOrEqual(1);
    expect(result.gitVersionsBackfilled).toBeGreaterThanOrEqual(1);
  });

  it('should fire progress callbacks during onboard', async () => {
    tmpDir = setupGitRepo({
      'app.ts': 'const x = 1;',
    });

    gad = Gad.init(tmpDir, { snapshotBaseline: true });

    const progressEvents: Array<{ step: string; detail: string }> = [];
    await gad.onboard({
      importSessions: false,
      replayGitHistory: true,
      gitHistoryLimit: 5,
      onProgress: (step, detail) => {
        progressEvents.push({ step, detail });
      },
    });

    // Should have at least snapshot, git, and parse progress events
    const steps = progressEvents.map(e => e.step);
    expect(steps).toContain('snapshot');
    expect(steps).toContain('git');
    expect(steps).toContain('parse');
  });

  it('should import sessions when Claude Code logs exist', async () => {
    tmpDir = setupGitRepo({
      'app.ts': 'const x = 1;',
    });

    // Create a fake Claude Code project dir
    const home = process.env.HOME || '';
    if (!home) return;

    const projectKey = tmpDir.replace(/\//g, '-');
    const projectDir = join(home, '.claude', 'projects', projectKey);
    mkdirSync(projectDir, { recursive: true });

    try {
      // Write a minimal JSONL session file
      const jsonlContent = JSON.stringify({
        uuid: 'entry-1',
        sessionId: 'test-session-123',
        type: 'assistant',
        timestamp: '2025-06-01T10:00:00Z',
        gitBranch: 'main',
        cwd: tmpDir,
        message: {
          role: 'assistant',
          content: 'Hello from test session',
          model: 'claude-sonnet-4-20250514',
        },
      }) + '\n';
      writeFileSync(join(projectDir, 'test-session.jsonl'), jsonlContent);

      gad = Gad.init(tmpDir, { snapshotBaseline: true });

      const result = await gad.onboard({
        importSessions: true,
        replayGitHistory: false,
      });

      expect(result.sessionsImported).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('should skip import when importSessions is false', async () => {
    tmpDir = setupGitRepo({
      'app.ts': 'const x = 1;',
    });

    gad = Gad.init(tmpDir, { snapshotBaseline: true });

    const result = await gad.onboard({
      importSessions: false,
      replayGitHistory: false,
    });

    expect(result.sessionsImported).toBe(0);
  });

  it('should skip git replay when replayGitHistory is false', async () => {
    tmpDir = setupGitRepo({
      'app.ts': 'const v = 1;',
    });
    writeFileSync(join(tmpDir, 'app.ts'), 'const v = 2;');
    execSync('git add -A && git commit -m "v2"', { cwd: tmpDir, stdio: 'pipe' });

    gad = Gad.init(tmpDir, { snapshotBaseline: true });

    const result = await gad.onboard({
      importSessions: false,
      replayGitHistory: false,
    });

    expect(result.gitVersionsBackfilled).toBe(0);
  });
});

describe('Onboarding ergonomics: getTrackedGitFiles', () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should return files tracked by git', () => {
    tmpDir = setupGitRepo({
      'a.ts': 'a',
      'b.ts': 'b',
      'src/c.ts': 'c',
    });

    const files = getTrackedGitFiles(tmpDir);
    expect(files).toContain('a.ts');
    expect(files).toContain('b.ts');
    expect(files).toContain('src/c.ts');
  });

  it('should not return .gitignored files', () => {
    tmpDir = setupGitRepo({
      '.gitignore': '*.log\nbuild/\n',
      'app.ts': 'code',
    });

    writeFileSync(join(tmpDir, 'error.log'), 'log');
    mkdirSync(join(tmpDir, 'build'), { recursive: true });
    writeFileSync(join(tmpDir, 'build/out.js'), 'built');
    execSync('git add -A && git commit -m "more" --allow-empty', { cwd: tmpDir, stdio: 'pipe' });

    const files = getTrackedGitFiles(tmpDir);
    expect(files).toContain('app.ts');
    expect(files).not.toContain('error.log');
    expect(files).not.toContain('build/out.js');
  });
});

describe('Onboarding ergonomics: getClaudeCodeProjectDir', () => {
  it('should return null for non-existent project', () => {
    const result = getClaudeCodeProjectDir('/nonexistent/path/xyz123');
    expect(result).toBeNull();
  });

  it('should derive correct path from repo path', () => {
    const home = process.env.HOME || '';
    if (!home) return;

    const testPath = '/home/user/my-project';
    const expected = join(home, '.claude', 'projects', '-home-user-my-project');

    // Create the directory temporarily
    mkdirSync(expected, { recursive: true });
    try {
      const result = getClaudeCodeProjectDir(testPath);
      expect(result).toBe(expected);
    } finally {
      rmSync(expected, { recursive: true, force: true });
    }
  });
});
