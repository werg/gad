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
});
