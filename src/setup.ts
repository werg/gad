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

This project uses gad to track all agentic file modifications in \`.gad/gad.db\` (SQLite).

### Before modifying code

Before modifying a file that has prior change history, query gad to understand
what happened and why. Start narrow, then expand:

\`\`\`bash
# 1. What mutations have been made to this file?
sqlite3 -header -column .gad/gad.db "
SELECT tcm.mutation_type, tcm.old_string, tcm.new_string,
       tc.tool_name, tc.session_id, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'PATH'
ORDER BY tc.started_at DESC LIMIT 5;"

# 2. What was read before the last change? (the "assumptions" query)
sqlite3 -header -column .gad/gad.db "
SELECT tcr.file_path, tcr.read_type, tcr.start_line, tcr.end_line, tc.tool_name
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id = 'SESSION_ID_FROM_STEP_1'
  AND tc.id < MUTATION_TOOL_CALL_ID_FROM_STEP_1
ORDER BY tc.id;"

# 3. What goals, constraints, or decisions relate to this file?
sqlite3 -header -column .gad/gad.db "
SELECT sc.chunk_type, sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sr.target_hash IN (SELECT content_hash FROM file_versions WHERE path = 'PATH')
  AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence);"
\`\`\`

Each query result contains IDs and hashes you can use in follow-up queries.
Follow the chain until you understand the *why* behind the changes.

### Quick reference

\`\`\`bash
# Tracked files
sqlite3 .gad/gad.db "SELECT path, current_hash FROM tracked_files ORDER BY path;"

# Recent sessions
sqlite3 .gad/gad.db "SELECT id, source, started_at FROM sessions ORDER BY started_at DESC LIMIT 5;"

# Session timeline (interleaved tool calls and turns)
sqlite3 -header -column .gad/gad.db "
SELECT tc.id, tc.tool_name, tc.is_mutation, tc.started_at
FROM tool_calls tc WHERE tc.session_id = 'SID' ORDER BY tc.id;"

# Active semantic chunks
sqlite3 .gad/gad.db "SELECT chunk_type, content FROM semantic_chunks
WHERE content_hash NOT IN (SELECT old_hash FROM semantic_supersedence);"

# File version history
sqlite3 .gad/gad.db "SELECT content_hash, git_commit, recorded_at
FROM file_versions WHERE path = 'PATH' ORDER BY recorded_at;"
\`\`\`

### Plugin (optional, for slash commands)

\`/plugin install ~/gad/plugin\` adds /gad-status, /gad-history, /gad-context commands.
`;
}
