import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function getGadRepoRoot(): string {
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
      `gad-daemon not found on PATH. Run \`cd ${gadRepoRoot} && npm link\` to fix this.`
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

  // 2. Update .claude/CLAUDE.md with the gad section. Idempotent:
  //    replaces an existing gad section if present, else appends a new one;
  //    repeated runs against the same content produce byte-identical output.
  //    If the user has gad already mentioned in their root CLAUDE.md, we
  //    leave everything alone to avoid clobbering manual setup.
  const claudeMdPath = join(claudeDir, 'CLAUDE.md');
  const rootClaudeMd = join(projectPath, 'CLAUDE.md');
  let claudeMdUpdated = false;

  const rootHasGad =
    existsSync(rootClaudeMd) &&
    /## gad -- /.test(readFileSync(rootClaudeMd, 'utf-8'));

  if (rootHasGad) {
    warnings.push(
      `Root CLAUDE.md mentions gad — leaving it untouched. If you want gad to manage the section, move it to .claude/CLAUDE.md.`
    );
  } else {
    const gadSection = getGadClaudeMdSection().trimEnd();
    const gadSectionRegex = /## gad -- File Modification Tracking[\s\S]*?(?=\n## |$)/;

    const existing = existsSync(claudeMdPath) ? readFileSync(claudeMdPath, 'utf-8') : '';

    let newContent: string;
    if (gadSectionRegex.test(existing)) {
      newContent = existing.replace(gadSectionRegex, gadSection).trimEnd();
    } else if (existing.trim()) {
      newContent = `${existing.trimEnd()}\n\n${gadSection}`;
    } else {
      newContent = gadSection;
    }

    if (newContent !== existing) {
      writeFileSync(claudeMdPath, newContent);
      claudeMdUpdated = true;
    }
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

This project uses gad to track all agentic file modifications in \`.gad/gad.db\`
(SQLite). All sessions, conversation turns, tool calls, reads, and mutations
are recorded automatically. The tracked graph lets you trace any artifact
back toward the user statements that justify it.

### Mental model

User turns (\`conversation_turns\` rows where \`role = 'user'\`) are the only
literal ground truth in this project. Everything else — code, plans,
extracted summaries, agent claims — is a derivation. When you are about to
change something, or reviewing something that just changed, your job is to
walk the tracked graph in pursuit of one question:

> Does this trace back to a statement the user actually made, and does
> anything in scope contradict any user statement?

This is a search, not a checklist. The schema gives you expansion operators
(SQL hops); your semantic understanding is the heuristic. There is no
"constraint" type to consult and no rules to enforce — judgments are made
at traversal time, in your head, not stored in any table.

### Before non-trivial changes, before review

Use the **gad-review** skill (or the \`/gad-review\` and \`/plan-review\`
slash commands if the gad plugin is installed). Both surface the same
walk; the only difference is whether mutations already exist on your
frontier.

If you have to start from scratch without the skill, the minimum useful
hops are:

\`\`\`bash
# From a file you're about to touch: most recent mutations and the turns behind them
sqlite3 -header -column .gad/gad.db "
SELECT tcm.mutation_type, tc.id AS tool_call_id, tc.turn_id,
       tc.session_id, tc.started_at,
       SUBSTR(tcm.old_string, 1, 200) AS old_preview,
       SUBSTR(tcm.new_string, 1, 200) AS new_preview
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'PATH'
ORDER BY tc.started_at DESC LIMIT 20;"

# From a tool call: the turn that produced it (your proximate context)
sqlite3 -header -column .gad/gad.db "
SELECT ct.id, ct.turn_index, ct.role, ct.content
FROM conversation_turns ct
WHERE ct.id = (SELECT turn_id FROM tool_calls WHERE id = TOOL_CALL_ID);"

# From a turn: the prior turns you walk back through to find user statements
sqlite3 -header -column .gad/gad.db "
SELECT id, turn_index, role, SUBSTR(content, 1, 400) AS preview
FROM conversation_turns
WHERE session_id = 'SESSION_ID' AND turn_index < TURN_INDEX
ORDER BY turn_index DESC LIMIT 20;"
\`\`\`

The chain should bottom out in a \`role = 'user'\` turn that *concretely*
asks for what the mutation does. If the closest user turn is vague ("fix
the bug", "go ahead"), the agent filled in the rest — note it. If a prior
user turn conflicts with the change, that is a contradiction and the
highest-priority finding.

### Quick reference

\`\`\`bash
# Tracked files
sqlite3 .gad/gad.db "SELECT path, current_hash FROM tracked_files ORDER BY path;"

# Recent sessions
sqlite3 .gad/gad.db "SELECT id, source, started_at FROM sessions ORDER BY started_at DESC LIMIT 5;"

# Mutations to a file (with the producing turn ids)
sqlite3 -header -column .gad/gad.db "
SELECT tcm.mutation_type, tc.turn_id, tc.session_id, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'PATH'
ORDER BY tc.started_at DESC LIMIT 10;"

# All turns from a session
sqlite3 -header -column .gad/gad.db "
SELECT id, turn_index, role, SUBSTR(content, 1, 300) AS preview
FROM conversation_turns
WHERE session_id = 'SESSION_ID'
ORDER BY turn_index;"

# File version history
sqlite3 .gad/gad.db "
SELECT content_hash, git_commit, recorded_at
FROM file_versions WHERE path = 'PATH'
ORDER BY recorded_at DESC LIMIT 10;"
\`\`\`

### Plugin

Install the gad plugin (\`/plugin marketplace add ${getGadRepoRoot()}\` then
\`/plugin install gad\`) for:

- \`/gad-review [session|files|description]\` -- agenda search over the
  tracked graph; trace artifacts back to user statements
- \`/plan-review [files|description]\` -- same walk, before mutations exist
- \`/gad-status\` -- tracking summary
- \`/gad-history <file>\` -- version history
- \`/gad-context <file>\` -- what was read before changes
`;
}
