import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function getGadRepoRoot(): string {
  return resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
}

function isCommandAvailable(cmd: string): boolean {
  try {
    execSync(`which ${cmd}`, { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

export interface SetupResult {
  hooksInstalled: boolean;
  settingsPath: string;
  claudeMdUpdated: boolean;
  pluginPath: string | null;
  warnings: string[];
}

/**
 * Install gad tracking in a project:
 * 1. Write hooks to .claude/settings.local.json (uses gad-daemon from PATH)
 * 2. Add gad context to .claude/CLAUDE.md so the agent knows about gad
 * 3. Note the plugin path for optional manual /plugin install
 */
export function setupHooks(opts?: {
  /** The project repo to install hooks in. Defaults to cwd. */
  projectPath?: string;
  /** Override the gad repo root (where plugin/ lives). */
  gadRepoRoot?: string;
}): SetupResult {
  const gadRepoRoot = opts?.gadRepoRoot ?? getGadRepoRoot();
  const projectPath = opts?.projectPath ?? process.cwd();
  const warnings: string[] = [];

  // Check if gad-daemon is on PATH
  const hasDaemon = isCommandAvailable('gad-daemon');
  if (!hasDaemon) {
    warnings.push(
      'gad-daemon not found on PATH. Run `cd ~/gad && npm link` to fix this.'
    );
  }

  // 1. Install project-level hooks in .claude/settings.local.json
  const claudeDir = join(projectPath, '.claude');
  mkdirSync(claudeDir, { recursive: true });

  const settingsPath = join(claudeDir, 'settings.local.json');
  let settings: Record<string, any> = {};

  if (existsSync(settingsPath)) {
    try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')); } catch {}
  }

  // Use PATH-based command -- portable across machines
  const hookCommand = 'gad-daemon hook';
  const hasGadHooks = JSON.stringify(settings.hooks ?? {}).includes(hookCommand);

  let hooksInstalled = false;
  if (!hasGadHooks) {
    if (!settings.hooks) settings.hooks = {};
    if (!settings.hooks.PreToolUse) settings.hooks.PreToolUse = [];
    if (!settings.hooks.PostToolUse) settings.hooks.PostToolUse = [];

    settings.hooks.PreToolUse.push({
      matcher: 'Edit|Write|Read|Bash|Grep|Glob|Agent',
      hooks: [{
        type: 'command' as const,
        command: `${hookCommand} pre`,
        timeout: 30,
      }],
    });

    settings.hooks.PostToolUse.push({
      hooks: [{
        type: 'command' as const,
        command: `${hookCommand} post`,
        timeout: 30,
      }],
    });

    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    hooksInstalled = true;
  }

  // 2. Add gad context to .claude/CLAUDE.md
  const claudeMdPath = join(claudeDir, 'CLAUDE.md');
  let claudeMdUpdated = false;

  // Check if project root CLAUDE.md or .claude/CLAUDE.md already mentions gad
  const rootClaudeMd = join(projectPath, 'CLAUDE.md');
  const hasGadInClaudeMd =
    (existsSync(rootClaudeMd) && readFileSync(rootClaudeMd, 'utf-8').includes('gad')) ||
    (existsSync(claudeMdPath) && readFileSync(claudeMdPath, 'utf-8').includes('gad'));

  if (!hasGadInClaudeMd) {
    let existing = '';
    if (existsSync(claudeMdPath)) {
      existing = readFileSync(claudeMdPath, 'utf-8');
    }

    const gadSection = getGadClaudeMdSection();
    writeFileSync(claudeMdPath, existing ? `${existing}\n\n${gadSection}` : gadSection);
    claudeMdUpdated = true;
  }

  // 3. Note plugin path for optional /plugin install
  const pluginPath = join(gadRepoRoot, 'plugin');

  return {
    hooksInstalled,
    settingsPath,
    claudeMdUpdated,
    pluginPath: existsSync(pluginPath) ? pluginPath : null,
    warnings,
  };
}

function getGadClaudeMdSection(): string {
  return `## gad -- File Modification Tracking

This project uses gad to track agentic file modifications.

### Querying gad

gad stores all tracking data in \`.gad/gad.db\` (SQLite). You can query it directly:

\`\`\`bash
sqlite3 .gad/gad.db "SELECT path, current_hash FROM tracked_files LIMIT 10;"
\`\`\`

### Useful queries

**What files are tracked?**
\`\`\`sql
SELECT path, current_hash, is_deleted FROM tracked_files ORDER BY path;
\`\`\`

**Recent sessions:**
\`\`\`sql
SELECT id, source, started_at, ended_at FROM sessions ORDER BY started_at DESC LIMIT 5;
\`\`\`

**What was read before the last edit?**
\`\`\`sql
SELECT tcr.file_path, tcr.read_type, tc.tool_name
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id = (SELECT id FROM sessions ORDER BY started_at DESC LIMIT 1)
  AND tc.id < (SELECT id FROM tool_calls WHERE is_mutation = 1 ORDER BY id DESC LIMIT 1)
ORDER BY tc.id;
\`\`\`

**Mutations to a file:**
\`\`\`sql
SELECT tcm.mutation_type, tcm.old_string, tcm.new_string, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'PATH'
ORDER BY tc.started_at;
\`\`\`

**Semantic chunks (goals, constraints, facts):**
\`\`\`sql
SELECT chunk_type, content FROM semantic_chunks ORDER BY first_seen_at;
\`\`\`

### Slash commands (if plugin installed)

- \`/gad-status\` -- tracking summary
- \`/gad-history <file>\` -- version history for a file
- \`/gad-context <file>\` -- what was read before changes

Install the plugin: \`/plugin install ~/gad/plugin\`
`;
}
