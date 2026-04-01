import { execSync } from 'node:child_process';

export function getCurrentBranch(repoPath: string): string | null {
  try {
    const result = execSync('git rev-parse --abbrev-ref HEAD', {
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
    const result = execSync('git rev-parse HEAD', {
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
    const result = execSync('git rev-parse --is-inside-work-tree', {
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
    const result = execSync('git rev-parse --show-toplevel', {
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
    let cmd = 'git log --pretty=format:"%H|%an|%aI|%s" --name-only';
    if (opts?.limit) cmd += ` -${opts.limit}`;
    if (opts?.since) cmd += ` --since="${opts.since}"`;

    const result = execSync(cmd, {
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

export function getChangedFilesSince(repoPath: string, commit: string): string[] {
  try {
    const result = execSync(`git diff --name-only ${commit}`, {
      cwd: repoPath,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}
