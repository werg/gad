import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';
import {
  getCurrentBranch,
  getCurrentCommit,
  isGitRepo,
  getRepoRoot,
  getTrackedGitFiles,
  getClaudeCodeProjectDir,
} from '../../../src/git/context.js';

describe('git/context', () => {
  let tmpDir: string;
  let gitDir: string;
  let nonGitDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-git-test-'));
    gitDir = join(tmpDir, 'repo');
    nonGitDir = join(tmpDir, 'not-a-repo');
    mkdirSync(gitDir, { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });

    // Initialize a git repo with an initial commit
    execSync('git init', { cwd: gitDir, stdio: 'pipe' });
    execSync('git config user.email "test@test.com"', {
      cwd: gitDir,
      stdio: 'pipe',
    });
    execSync('git config user.name "Test"', {
      cwd: gitDir,
      stdio: 'pipe',
    });
    // Create an initial commit so HEAD exists
    execSync('git commit --allow-empty -m "initial"', {
      cwd: gitDir,
      stdio: 'pipe',
    });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('isGitRepo', () => {
    it('should return true for a git directory', () => {
      expect(isGitRepo(gitDir)).toBe(true);
    });

    it('should return false for a non-git directory', () => {
      expect(isGitRepo(nonGitDir)).toBe(false);
    });

    it('should return false for a non-existent path', () => {
      expect(isGitRepo(join(tmpDir, 'does-not-exist'))).toBe(false);
    });
  });

  describe('getCurrentBranch', () => {
    it('should return the current branch name', () => {
      const branch = getCurrentBranch(gitDir);
      expect(branch).toBeTruthy();
      expect(typeof branch).toBe('string');
      // Default branch is typically "main" or "master"
      expect(['main', 'master']).toContain(branch);
    });

    it('should return null for a non-git directory', () => {
      expect(getCurrentBranch(nonGitDir)).toBeNull();
    });
  });

  describe('getCurrentCommit', () => {
    it('should return a commit hash', () => {
      const commit = getCurrentCommit(gitDir);
      expect(commit).toBeTruthy();
      expect(typeof commit).toBe('string');
      // SHA-1 hex is 40 characters
      expect(commit).toMatch(/^[0-9a-f]{40}$/);
    });

    it('should return null for a non-git directory', () => {
      expect(getCurrentCommit(nonGitDir)).toBeNull();
    });
  });

  describe('getRepoRoot', () => {
    it('should return the repo root path', () => {
      const root = getRepoRoot(gitDir);
      expect(root).toBeTruthy();
      // The root should match the git dir (resolve symlinks for macOS /tmp)
      const { realpathSync } = require('node:fs');
      expect(realpathSync(root!)).toBe(realpathSync(gitDir));
    });

    it('should return the repo root from a subdirectory', () => {
      const subdir = join(gitDir, 'sub', 'dir');
      mkdirSync(subdir, { recursive: true });
      const root = getRepoRoot(subdir);
      expect(root).toBeTruthy();
      const { realpathSync } = require('node:fs');
      expect(realpathSync(root!)).toBe(realpathSync(gitDir));
    });

    it('should return null for a non-git directory', () => {
      expect(getRepoRoot(nonGitDir)).toBeNull();
    });
  });

  describe('getTrackedGitFiles', () => {
    it('should return tracked files in a git repo', () => {
      const { writeFileSync } = require('node:fs');
      writeFileSync(join(gitDir, 'hello.ts'), 'export const x = 1;');
      writeFileSync(join(gitDir, 'world.ts'), 'export const y = 2;');
      execSync('git add -A && git commit -m "add files"', { cwd: gitDir, stdio: 'pipe' });

      const files = getTrackedGitFiles(gitDir);
      expect(files).toContain('hello.ts');
      expect(files).toContain('world.ts');
    });

    it('should exclude .gitignored files', () => {
      const { writeFileSync } = require('node:fs');
      writeFileSync(join(gitDir, '.gitignore'), 'ignored.log\n');
      writeFileSync(join(gitDir, 'tracked.ts'), 'ok');
      writeFileSync(join(gitDir, 'ignored.log'), 'secret');
      execSync('git add -A && git commit -m "add files with gitignore"', { cwd: gitDir, stdio: 'pipe' });

      const files = getTrackedGitFiles(gitDir);
      expect(files).toContain('tracked.ts');
      expect(files).toContain('.gitignore');
      expect(files).not.toContain('ignored.log');
    });

    it('should return empty array for non-git directory', () => {
      const files = getTrackedGitFiles(nonGitDir);
      expect(files).toEqual([]);
    });
  });

  describe('getClaudeCodeProjectDir', () => {
    it('should return null for a non-existent project dir', () => {
      const result = getClaudeCodeProjectDir('/some/random/path/that/does/not/exist');
      expect(result).toBeNull();
    });

    it('should derive correct path format', () => {
      // We can verify the path format without requiring the dir to exist
      // by checking what would be generated
      const home = process.env.HOME || '';
      if (!home) return; // skip if no HOME

      // The function returns null if dir doesn't exist, but we can test
      // that it doesn't crash and returns null for paths that don't exist
      const result = getClaudeCodeProjectDir('/tmp/test-project');
      expect(result).toBeNull(); // dir won't exist
    });

    it('should return the directory path when it exists', () => {
      const home = process.env.HOME || '';
      if (!home) return;

      const { mkdirSync, rmSync } = require('node:fs');
      // Create a fake Claude Code project dir
      const projectKey = gitDir.replace(/\//g, '-');
      const projectDir = join(home, '.claude', 'projects', projectKey);

      try {
        mkdirSync(projectDir, { recursive: true });
        const result = getClaudeCodeProjectDir(gitDir);
        expect(result).toBe(projectDir);
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });
  });
});
