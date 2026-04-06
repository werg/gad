# gad Installation Guide

This document is read by Claude Code during the agentic installation process.
To install gad, run the one-liner from the README in your project directory.

## Installation Steps

Follow these steps in order. After each step, verify it succeeded before
proceeding. If anything fails, explain the error and help the user fix it.

### Step 1: Check prerequisites

Verify these are available:
- `node` (v18+): `node --version`
- `npm`: `npm --version`
- `git`: `git --version`
- `sqlite3` (for querying): `which sqlite3`

If `sqlite3` is missing, note it — gad works without it, but queries in
skills and commands will need it.

### Step 2: Clone gad

Check if gad is already cloned. Look for it in common locations or ask the
user where they'd like it:
```bash
# Check common locations
ls ~/gad/package.json 2>/dev/null || ls ~/.local/share/gad/package.json 2>/dev/null
```

If not found, clone it (let the user choose the location, default to `~/gad`):
```bash
git clone https://github.com/werg/gad.git <chosen-path>
```

If already present, pull latest:
```bash
cd <gad-dir> && git pull
```

### Step 3: Install dependencies and link globally

```bash
cd <gad-dir> && npm install && npm link
```

Verify the CLI is available:
```bash
which gad && which gad-daemon
```

Both should resolve. If not, `npm link` may need `sudo` or the npm global
prefix may not be in PATH.

### Step 4: Initialize gad in the current project

Return to the user's project directory and run:
```bash
gad init
```

This will:
- Create `.gad/` with SQLite database and blob store
- Snapshot all git-tracked files (respects .gitignore)
- Install hooks in `.claude/settings.local.json`
- Add gad context to `.claude/CLAUDE.md`
- Import any Claude Code session logs
- Replay recent git history

Show the user the output. Explain what was created.

### Step 5: Ask about semantic bootstrap

Ask the user:
> "Would you like to run the semantic bootstrap? This uses an agent to
> analyze your project and create a tailored gad configuration:
> - Knowledge graph of goals, constraints, decisions, and risks
> - Project-specific CLAUDE.md instructions (what to check before edits)
> - Custom review criteria for this codebase
> - Tailored ignore patterns for generated/build files
> - Discovery of plan directories and project conventions
> It costs approximately $0.05-0.15 in API usage."

If yes:
```bash
gad init --bootstrap
```

After bootstrap completes, show the user what was customized:
```bash
cat .claude/CLAUDE.md
```

Explain that the CLAUDE.md now contains project-specific instructions that
will guide future agent sessions — constraints to check, review criteria
to follow, and pre-edit checks to run.

(This is idempotent — safe to run even if Step 4 already ran.)

If no, explain they can run `gad bootstrap` later.

### Step 6: Ask about the plugin

Ask the user:
> "Would you like to install the gad plugin for Claude Code? This adds
> `/gad-review`, `/plan-review`, `/gad-status`, `/gad-history`, and
> `/gad-context` slash commands. You can also install it later."

If yes, tell them to type these two commands in Claude Code (the exact
path is printed by `gad init`):
```
/plugin marketplace add <gad-dir>
/plugin install gad
```

The first command registers the gad repo as a plugin marketplace.
The second installs the plugin from it.

Note: these must be run interactively in Claude Code — you cannot run them
as Bash commands.

### Step 7: Verify the setup

Run `gad status` and show the results:
```bash
gad status
```

Summarize what's set up:
- How many files are tracked
- How many sessions were imported
- Whether the daemon is running
- Whether semantic chunks exist
- Whether hooks are configured

### Step 8: Explain what happens next

Tell the user:

"gad is now tracking this project. Here's what happens automatically:

- **Every tool call** (Read, Edit, Write, Bash, Grep, Glob) is recorded
  with before/after content hashes via hooks in `.claude/settings.local.json`
- **The daemon** starts automatically on the first hook call and shuts down
  after 30 minutes of inactivity
- **Semantic context** is available via SQL queries in `.gad/gad.db`

Useful next steps:
- `gad status` — check tracking state
- `gad query 'SELECT ...'` — query the database
- `/gad-review` — review recent changes (if plugin installed)
- `/plan-review file1.ts file2.ts` — plan review before changes (if plugin installed)
- `gad bootstrap` — populate the semantic graph if you skipped it"

### Troubleshooting

**`gad: command not found`**
```bash
# Check npm global prefix
npm prefix -g
# Ensure it's in PATH
export PATH="$(npm prefix -g)/bin:$PATH"
# Or re-link from wherever gad is cloned
cd <gad-dir> && npm link
```

**`gad-daemon hook: command not found` in hook errors**
Same fix — ensure npm global bin is in PATH. The hooks use `gad-daemon`
from PATH.

**`.gad/gad.db` is locked**
The daemon may be running. Check with `gad-daemon status`. SQLite WAL mode
handles concurrent access, but if there's a stale lock:
```bash
gad-daemon stop
```

**Hooks aren't firing**
Check `.claude/settings.local.json` exists and contains gad hooks:
```bash
cat .claude/settings.local.json
```
