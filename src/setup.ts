import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

// ── Embedded file contents ──────────────────────────────────────────────

function getHooksJson(): string {
  return JSON.stringify(
    {
      description: 'gad — track agentic file modifications',
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/hook.mjs pre',
                timeout: 30,
              },
            ],
            matcher: 'Edit|Write|Read|Bash|Grep|Glob|Agent',
          },
        ],
        PostToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/hook.mjs post',
                timeout: 30,
              },
            ],
          },
        ],
      },
    },
    null,
    2,
  );
}

function getHookMjs(): string {
  // Built as an array of lines to avoid template literal escaping issues
  // with backticks and ${} in the output JavaScript
  const lines = [
    '#!/usr/bin/env node',
    '// gad hook script — forwards tool events to the gad daemon',
    "import { connect } from 'node:net';",
    "import { execSync, spawn } from 'node:child_process';",
    "import { existsSync } from 'node:fs';",
    "import { join } from 'node:path';",
    '',
    "const phase = process.argv[2]; // 'pre' or 'post'",
    '',
    '// Read stdin',
    'const chunks = [];',
    'for await (const chunk of process.stdin) chunks.push(chunk);',
    "const input = JSON.parse(Buffer.concat(chunks).toString('utf-8'));",
    '',
    '// Find repo root',
    'let repoRoot;',
    'try {',
    "  repoRoot = execSync('git rev-parse --show-toplevel', {",
    '    cwd: input.cwd || process.cwd(),',
    "    encoding: 'utf-8',",
    "    stdio: ['pipe', 'pipe', 'pipe'],",
    '  }).trim();',
    '} catch {',
    '  // Not in a git repo — skip silently',
    "  process.stdout.write('{}');",
    '  process.exit(0);',
    '}',
    '',
    "const gadDir = join(repoRoot, '.gad');",
    "const sockPath = join(gadDir, 'gad.sock');",
    '',
    '// Check if gad is initialized',
    'if (!existsSync(gadDir)) {',
    "  process.stdout.write('{}');",
    '  process.exit(0);',
    '}',
    '',
    '// Auto-start daemon if needed',
    'async function ensureDaemon() {',
    '  if (existsSync(sockPath)) {',
    '    try {',
    "      await sendRequest({ method: 'ping', params: {} });",
    '      return;',
    '    } catch { /* stale socket */ }',
    '  }',
    '',
    '  // Start daemon in background',
    '  try {',
    "    const gadDaemon = join(import.meta.dirname, '..', '..', '..', 'gad', 'node_modules', '.bin', 'gad-daemon');",
    '    // Try local gad-daemon first, then global',
    "    const cmd = existsSync(gadDaemon) ? gadDaemon : 'gad-daemon';",
    "    const child = spawn(cmd, ['start', '--repo-path', repoRoot], {",
    '      detached: true,',
    "      stdio: 'ignore',",
    '    });',
    '    child.unref();',
    '    // Wait for socket',
    '    for (let i = 0; i < 20; i++) {',
    '      await new Promise(r => setTimeout(r, 250));',
    '      if (existsSync(sockPath)) return;',
    '    }',
    '  } catch { /* daemon start failed — continue without tracking */ }',
    '}',
    '',
    'function sendRequest(request) {',
    '  return new Promise((resolve, reject) => {',
    '    const socket = connect(sockPath);',
    "    const timer = setTimeout(() => { socket.destroy(); reject(new Error('timeout')); }, 10000);",
    '',
    "    let buffer = '';",
    "    socket.on('connect', () => socket.write(JSON.stringify(request) + '\\n'));",
    "    socket.on('data', (data) => {",
    '      buffer += data.toString();',
    "      if (buffer.includes('\\n')) {",
    '        clearTimeout(timer);',
    '        socket.end();',
    "        try { resolve(JSON.parse(buffer.split('\\n')[0])); }",
    '        catch (e) { reject(e); }',
    '      }',
    '    });',
    "    socket.on('error', (err) => { clearTimeout(timer); reject(err); });",
    '  });',
    '}',
    '',
    'try {',
    '  await ensureDaemon();',
    '',
    "  const method = phase === 'pre' ? 'preToolUse' : 'postToolUse';",
    '  const response = await sendRequest({',
    '    method,',
    '    params: {',
    "      sessionId: input.session_id || 'unknown',",
    '      toolName: input.tool_name,',
    '      toolUseId: input.tool_use_id || String(Date.now()),',
    '      toolInput: input.tool_input || {},',
    '      toolResponse: input.tool_response,',
    '      cwd: input.cwd || process.cwd(),',
    '      gitBranch: input.git_branch,',
    '    },',
    '  });',
    '',
    "  process.stdout.write(JSON.stringify(response?.hookOutput || {}) + '\\n');",
    '} catch {',
    '  // Tracking failure should never block the agent',
    "  process.stdout.write('{}');",
    '}',
    '',
  ];
  return lines.join('\n');
}

function getSkillGadContext(): string {
  return `---
name: gad-context
description: >-
  This skill should be used when the user asks about "change history",
  "what changed", "why was this changed", "assumptions behind this code",
  "who modified this", "track changes", or when the user mentions "gad".
  Provides SQL queries and gad API patterns for exploring tracked file
  modifications, tool calls, session history, and semantic chunks.
version: 1.0.0
---

# gad Context Skill

gad tracks all agentic file modifications in a SQLite database at \`.gad/gad.db\`. Use this skill to answer questions about code history, change provenance, and semantic context.

## Quick Reference

### Check if gad is initialized
\`\`\`bash
ls .gad/gad.db
\`\`\`

### Query gad database
All queries run via Bash:
\`\`\`bash
sqlite3 .gad/gad.db "SELECT ..."
\`\`\`

### Common Queries

**What files have been tracked?**
\`\`\`sql
SELECT path, current_hash, is_deleted FROM tracked_files ORDER BY path;
\`\`\`

**What sessions exist?**
\`\`\`sql
SELECT id, source, started_at, ended_at FROM sessions ORDER BY started_at DESC LIMIT 10;
\`\`\`

**What tool calls happened in the most recent session?**
\`\`\`sql
SELECT tc.tool_name, tc.started_at, tc.is_mutation
FROM tool_calls tc
JOIN sessions s ON tc.session_id = s.id
ORDER BY s.started_at DESC, tc.id
LIMIT 20;
\`\`\`

**What was read before the last edit?**
\`\`\`sql
SELECT tcr.file_path, tcr.read_type, tcr.start_line, tcr.end_line
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id = (SELECT id FROM sessions ORDER BY started_at DESC LIMIT 1)
  AND tc.id < (SELECT id FROM tool_calls WHERE is_mutation = 1 ORDER BY id DESC LIMIT 1)
ORDER BY tc.id;
\`\`\`

**What mutations were made to a specific file?**
\`\`\`sql
SELECT tcm.mutation_type, tcm.old_string, tcm.new_string, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'PATH_HERE'
ORDER BY tc.started_at;
\`\`\`

**Show all versions of a file**
\`\`\`sql
SELECT fv.id, fv.content_hash, fv.git_commit, fv.recorded_at
FROM file_versions fv
WHERE fv.path = 'PATH_HERE'
ORDER BY fv.recorded_at;
\`\`\`

**What semantic chunks (goals, constraints, facts) exist?**
\`\`\`sql
SELECT content_hash, chunk_type, content FROM semantic_chunks ORDER BY first_seen_at;
\`\`\`

**What chunks relate to a specific file?**
\`\`\`sql
SELECT sc.chunk_type, sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sr.target_type = 'blob'
  AND sr.target_hash IN (SELECT content_hash FROM file_versions WHERE path = 'PATH_HERE');
\`\`\`

**What parsed structures exist for a file?**
\`\`\`sql
SELECT ps.node_type, ps.node_name, ps.start_row, ps.end_row
FROM parsed_structures ps
WHERE ps.file_path = 'PATH_HERE'
ORDER BY ps.start_row;
\`\`\`

## When to Use

- Before modifying code that was previously changed by another agent session
- When the user asks "why was this changed?" or "what assumptions went into this?"
- To find related semantic chunks (goals, constraints) for a file being modified
- To check if a function was moved or renamed across versions
`;
}

function getCmdGadStatus(): string {
  return `---
description: Show gad tracking status for the current project
allowed-tools: [Bash]
---

# gad Status

Show the current gad tracking status. Run:

\`\`\`bash
sqlite3 .gad/gad.db "
SELECT 'Tracked files' as metric, COUNT(*) as value FROM tracked_files
UNION ALL SELECT 'File versions', COUNT(*) FROM file_versions
UNION ALL SELECT 'Sessions', COUNT(*) FROM sessions
UNION ALL SELECT 'Tool calls', COUNT(*) FROM tool_calls
UNION ALL SELECT 'Semantic chunks', COUNT(*) FROM semantic_chunks
UNION ALL SELECT 'Parsed structures', COUNT(*) FROM parsed_structures
UNION ALL SELECT 'Plans', COUNT(*) FROM plans;
"
\`\`\`

Report the results to the user.
`;
}

function getCmdGadHistory(): string {
  return `---
description: Show change history for a file
argument-hint: <file-path>
allowed-tools: [Bash]
---

# gad File History

Show the change history for the file: $ARGUMENTS

\`\`\`bash
sqlite3 -header -column .gad/gad.db "
SELECT fv.recorded_at, fv.content_hash, fv.git_commit,
       tc.tool_name, tcm.mutation_type
FROM file_versions fv
LEFT JOIN tool_calls tc ON fv.tool_call_id = tc.id
LEFT JOIN tool_call_mutations tcm ON tc.id = tcm.tool_call_id AND tcm.file_path = fv.path
WHERE fv.path = '$ARGUMENTS'
ORDER BY fv.recorded_at;
"
\`\`\`

Report the file's version history to the user, highlighting key changes.
`;
}

function getCmdGadContext(): string {
  return `---
description: Show what the agent read before making a change to a file
argument-hint: <file-path>
allowed-tools: [Bash]
---

# gad Change Context

Show what information went into changes to: $ARGUMENTS

\`\`\`bash
sqlite3 -header -column .gad/gad.db "
SELECT tc.tool_name, tcr.read_type, tcr.file_path, tcr.start_line, tcr.end_line
FROM tool_call_reads tcr
JOIN tool_calls tc ON tcr.tool_call_id = tc.id
WHERE tc.session_id IN (
  SELECT DISTINCT tc2.session_id FROM tool_calls tc2
  JOIN tool_call_mutations tcm ON tc2.id = tcm.tool_call_id
  WHERE tcm.file_path = '$ARGUMENTS'
)
ORDER BY tc.started_at;
"
\`\`\`

Explain what information the agent consumed before modifying this file.
`;
}

// ── Main export ─────────────────────────────────────────────────────────

export function setupHooks(opts?: { pluginDir?: string }): string {
  const pluginDir = opts?.pluginDir ?? join(homedir(), '.claude', 'plugins', 'gad');

  // Create directory structure
  const dirs = ['hooks', 'skills/gad-context', 'commands'];
  for (const dir of dirs) mkdirSync(join(pluginDir, dir), { recursive: true });

  // Write hooks.json
  writeFileSync(join(pluginDir, 'hooks', 'hooks.json'), getHooksJson());

  // Write hook.mjs (self-contained script)
  writeFileSync(join(pluginDir, 'hooks', 'hook.mjs'), getHookMjs());

  // Write skills
  writeFileSync(join(pluginDir, 'skills', 'gad-context', 'SKILL.md'), getSkillGadContext());

  // Write commands
  writeFileSync(join(pluginDir, 'commands', 'gad-status.md'), getCmdGadStatus());
  writeFileSync(join(pluginDir, 'commands', 'gad-history.md'), getCmdGadHistory());
  writeFileSync(join(pluginDir, 'commands', 'gad-context.md'), getCmdGadContext());

  return pluginDir;
}
