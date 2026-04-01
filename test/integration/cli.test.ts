import { describe, it, expect, afterEach } from 'vitest';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createTestRepo } from '../helpers/test-repo.js';
import type { TestRepo } from '../helpers/test-repo.js';

const CLI = join(__dirname, '../../src/cli.ts');

function runCli(args: string, opts?: { cwd?: string; env?: Record<string, string> }): string {
  return execSync(`npx tsx ${CLI} ${args}`, {
    encoding: 'utf-8',
    cwd: opts?.cwd,
    env: { ...process.env, ...opts?.env },
    timeout: 30_000,
  });
}

describe('gad CLI', () => {
  let repo: TestRepo;

  afterEach(() => {
    repo?.cleanup();
  });

  describe('help', () => {
    it('should print usage info with Commands section', () => {
      const output = runCli('help');
      expect(output).toContain('Commands:');
      expect(output).toContain('gad init');
      expect(output).toContain('gad status');
      expect(output).toContain('gad query');
    });

    it('should print help when no command is given', () => {
      const output = runCli('');
      expect(output).toContain('Commands:');
    });
  });

  describe('init', () => {
    it('should create .gad directory with database and config', () => {
      repo = createTestRepo({
        'src/index.ts': 'export const x = 1;',
        'src/utils.ts': 'export function add(a: number, b: number) { return a + b; }',
      });

      const output = runCli(`init --repo-path ${repo.path}`);
      expect(output).toContain('Initializing gad');
      expect(output).toContain('Database: .gad/gad.db');

      expect(existsSync(join(repo.path, '.gad', 'gad.db'))).toBe(true);
      expect(existsSync(join(repo.path, '.gad', 'config.json'))).toBe(true);
    });

    it('should snapshot files by default', () => {
      repo = createTestRepo({
        'hello.ts': 'console.log("hello");',
      });

      const output = runCli(`init --repo-path ${repo.path}`);
      expect(output).toContain('files tracked');
      // Should have at least 1 tracked file
      expect(output).not.toContain('0 files tracked');
    });

    it('should skip snapshot with --no-snapshot', () => {
      repo = createTestRepo({
        'hello.ts': 'console.log("hello");',
      });

      const output = runCli(`init --no-snapshot --repo-path ${repo.path}`);
      expect(output).toContain('0 files tracked');
    });
  });

  describe('status', () => {
    it('should show tracking status for initialized repo', () => {
      repo = createTestRepo({
        'src/app.ts': 'export const app = true;',
        'src/lib.ts': 'export const lib = true;',
      });

      runCli(`init --repo-path ${repo.path}`);
      const output = runCli(`status --repo-path ${repo.path}`);

      expect(output).toContain('gad status for');
      expect(output).toContain('Branch:');
      expect(output).toContain('Tracked files:');
      expect(output).toContain('File versions:');
      expect(output).toContain('Sessions:');
      expect(output).toContain('Tool calls:');
      expect(output).toContain('Plans:');
    });

    it('should show daemon status in gad status output', () => {
      repo = createTestRepo({
        'src/app.ts': 'export const app = true;',
      });

      runCli(`init --repo-path ${repo.path}`);
      const output = runCli(`status --repo-path ${repo.path}`);

      // Daemon line should be present (showing "not running" since no daemon started)
      expect(output).toContain('Daemon:');
      expect(output).toContain('not running');
    });

    it('should fail if gad is not initialized', () => {
      repo = createTestRepo();

      expect(() => {
        runCli(`status --repo-path ${repo.path}`);
      }).toThrow();
    });
  });

  describe('query', () => {
    it('should run SQL and return JSON', () => {
      repo = createTestRepo({
        'file.ts': 'export const val = 42;',
      });

      runCli(`init --repo-path ${repo.path}`);
      const output = runCli(`query "SELECT COUNT(*) as count FROM file_versions" --repo-path ${repo.path}`);
      const parsed = JSON.parse(output);

      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed[0]).toHaveProperty('count');
      expect(parsed[0].count).toBeGreaterThanOrEqual(1);
    });

    it('should report error for invalid SQL', () => {
      repo = createTestRepo();
      runCli(`init --repo-path ${repo.path}`);

      expect(() => {
        runCli(`query "SELECT * FROM nonexistent_table" --repo-path ${repo.path}`);
      }).toThrow();
    });
  });

  describe('snapshot', () => {
    it('should snapshot files in an existing repo', () => {
      repo = createTestRepo({
        'a.ts': 'const a = 1;',
        'b.ts': 'const b = 2;',
      });

      runCli(`init --no-snapshot --repo-path ${repo.path}`);
      const output = runCli(`snapshot --repo-path ${repo.path}`);

      expect(output).toContain('Snapshotting files matching:');
      expect(output).toContain('Snapshotted');
    });
  });
});
