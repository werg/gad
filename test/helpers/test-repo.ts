import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execSync } from 'node:child_process';

export interface TestRepo {
  path: string;
  cleanup: () => void;
}

export function createTestRepo(files?: Record<string, string>): TestRepo {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gad-test-repo-'));

  // Init git repo
  execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
  execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
  execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });

  // Create files
  if (files) {
    for (const [filePath, content] of Object.entries(files)) {
      const fullPath = join(tmpDir, filePath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
    }
  }

  // Initial commit
  execSync('git add -A', { cwd: tmpDir, stdio: 'pipe' });
  execSync('git commit -m "initial" --allow-empty', { cwd: tmpDir, stdio: 'pipe' });

  return {
    path: tmpDir,
    cleanup: () => rmSync(tmpDir, { recursive: true, force: true }),
  };
}
