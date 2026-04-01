import { execFileSync, execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function getCurrentBranch(repoPath: string): string | null {
  try {
    const result = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoPath,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.trim() || null;
  } catch {
    return null;
  }
}

export function getCurrentCommit(repoPath: string): string | null {
  try {
    const result = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoPath,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.trim() || null;
  } catch {
    return null;
  }
}

export function isGitRepo(path: string): boolean {
  try {
    const result = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: path,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.trim() === 'true';
  } catch {
    return false;
  }
}

export function getRepoRoot(path: string): string | null {
  try {
    const result = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: path,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.trim() || null;
  } catch {
    return null;
  }
}

export interface GitLogEntry {
  hash: string;
  author: string;
  date: string;
  message: string;
  files: string[]; // changed files
}

export function getGitLog(repoPath: string, opts?: { limit?: number; since?: string }): GitLogEntry[] {
  try {
    const args = ['log', '--pretty=format:%H|%an|%aI|%s', '--name-only'];
    if (opts?.limit) args.push(`-${opts.limit}`);
    if (opts?.since) args.push(`--since=${opts.since}`);

    const result = execFileSync('git', args, {
      cwd: repoPath,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 10 * 1024 * 1024,
    });

    const entries: GitLogEntry[] = [];
    const blocks = result.trim().split('\n\n');

    for (const block of blocks) {
      const lines = block.split('\n');
      if (!lines[0]) continue;
      const [hash, author, date, ...messageParts] = lines[0].split('|');
      const message = messageParts.join('|');
      const files = lines.slice(1).filter(Boolean);
      entries.push({ hash, author, date, message, files });
    }

    return entries;
  } catch {
    return [];
  }
}

/**
 * Get all tracked (non-ignored) files in a git repo using git ls-files.
 * This respects .gitignore automatically.
 */
export function getTrackedGitFiles(repoPath: string): string[] {
  try {
    const result = execSync('git ls-files', {
      cwd: repoPath,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 50 * 1024 * 1024,
    });
    return result.trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Derive the Claude Code project directory from a repo path.
 * Claude Code stores logs at ~/.claude/projects/-{path-with-dashes}/
 */
export function getClaudeCodeProjectDir(repoPath: string): string | null {
  const home = process.env.HOME || '';
  if (!home) return null;

  // Claude Code uses the absolute path with / replaced by - (leading dash preserved)
  const projectKey = repoPath.replace(/\//g, '-');
  const projectDir = join(home, '.claude', 'projects', projectKey);

  if (existsSync(projectDir)) return projectDir;
  return null;
}

export function getChangedFilesSince(repoPath: string, commit: string): string[] {
  try {
    const result = execFileSync('git', ['diff', '--name-only', commit], {
      cwd: repoPath,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}
