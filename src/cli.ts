import { resolve, join } from 'node:path';
import { existsSync } from 'node:fs';
import { Gad } from './gad.js';
import { getRepoRoot } from './git/context.js';
import { setupHooks, getGadRepoRoot } from './setup.js';

const args = process.argv.slice(2);
const command = args[0];

// Flags that take a value argument (must be listed here to avoid their values leaking into positional args)
const valuedFlags = ['--repo-path', '--model', '--max-turns', '--limit', '--since'];

function resolveRepoPath(): string {
  const flagIdx = args.indexOf('--repo-path');
  if (flagIdx !== -1 && args[flagIdx + 1]) return resolve(args[flagIdx + 1]);
  return getRepoRoot(process.cwd()) ?? process.cwd();
}

/** Get positional args, stripping out the command name and all flags (including their values). */
function getPositionalArgs(commandName: string): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === commandName) continue;
    if (a.startsWith('-')) {
      // If this flag takes a value, skip the next arg too
      if (valuedFlags.includes(a) && args[i + 1]) i++;
      continue;
    }
    result.push(a);
  }
  return result;
}

async function main() {
  switch (command) {
    case 'init': {
      const repoPath = resolveRepoPath();
      const noSnapshot = args.includes('--no-snapshot');
      const doBootstrap = args.includes('--bootstrap');
      const noImport = args.includes('--no-import');
      const patterns = getPositionalArgs('init');

      console.log(`Initializing gad in ${repoPath}`);

      const gad = Gad.init(repoPath, {
        snapshotBaseline: !noSnapshot,
        trackPatterns: patterns.length > 0 ? patterns : undefined,
      });

      const tracked = gad.getTrackedFiles();
      console.log(`  \u2713 ${tracked.length} files tracked`);

      if (!noSnapshot && !noImport) {
        // Auto-import Claude Code sessions + git history + parse
        const result = await gad.onboard({
          importSessions: true,
          replayGitHistory: true,
          bootstrap: doBootstrap,
          onProgress: (step, detail) => {
            const icons: Record<string, string> = {
              hooks: '\u2713', snapshot: '\u2713', import: '\u2193', git: '\u21BB', parse: '\u2318', bootstrap: '\uD83D\uDD0D',
            };
            console.log(`  ${icons[step] ?? '\u2022'} ${detail}`);
          },
        });

        if (result.sessionsImported > 0) console.log(`  \u2713 ${result.sessionsImported} sessions imported`);
        if (result.gitVersionsBackfilled > 0) console.log(`  \u2713 ${result.gitVersionsBackfilled} git versions backfilled`);
        if (result.chunksCreated > 0) console.log(`  \u2713 ${result.chunksCreated} semantic chunks created`);

        if (result.bootstrapConfig) {
          const cfg = result.bootstrapConfig;
          console.log('');
          console.log('  Project configuration discovered:');
          if (cfg.projectType) console.log(`    Project type: ${cfg.projectType}`);
          if (cfg.primaryLanguages?.length) console.log(`    Languages: ${cfg.primaryLanguages.join(', ')}`);
          if (cfg.claudeInstructions?.length) console.log(`    Claude instructions: ${cfg.claudeInstructions.length}`);
          if (cfg.reviewCriteria?.length) console.log(`    Review criteria: ${cfg.reviewCriteria.length}`);
          if (cfg.preEditChecks?.length) console.log(`    Pre-edit checks: ${cfg.preEditChecks.length}`);
          if (cfg.ignorePatterns?.length) console.log(`    Ignore patterns: ${cfg.ignorePatterns.length}`);
          console.log('    CLAUDE.md updated with project-specific instructions.');
        }
      }

      // Summary
      const versions = gad.query<{c:number}>('SELECT COUNT(*) as c FROM file_versions')[0]?.c ?? 0;
      const sessions = gad.sessions.getSessions().length;
      console.log('');
      console.log(`  Database: .gad/gad.db`);
      console.log(`  Hooks:    .claude/settings.local.json`);
      console.log(`  Context:  .claude/CLAUDE.md`);
      console.log(`  ${tracked.length} files | ${versions} versions | ${sessions} sessions`);

      if (!doBootstrap) {
        console.log('');
        console.log('  Run `gad init --bootstrap` to also populate the semantic graph.');
      }

      console.log('');
      console.log('  Optional: install the plugin for slash commands:');
      console.log(`    /plugin marketplace add ${getGadRepoRoot()}`);
      console.log('    /plugin install gad');

      gad.close();
      break;
    }

    case 'status': {
      const repoPath = resolveRepoPath();
      const gadDir = join(repoPath, '.gad');
      if (!existsSync(gadDir)) {
        console.log('gad not initialized. Run: gad init');
        process.exit(1);
      }

      const gad = Gad.open(repoPath);

      const tracked = gad.getTrackedFiles();
      const sessions = gad.sessions.getSessions();
      const chunks = gad.getActiveChunks();
      const branch = gad.getCurrentBranch() ?? '(not a git repo)';

      // Count tool calls
      const toolCallCount = gad.query<{ count: number }>('SELECT COUNT(*) as count FROM tool_calls')[0]?.count ?? 0;
      // Count file versions
      const versionCount = gad.query<{ count: number }>('SELECT COUNT(*) as count FROM file_versions')[0]?.count ?? 0;
      // Count parsed structures
      const structCount = gad.query<{ count: number }>('SELECT COUNT(*) as count FROM parsed_structures')[0]?.count ?? 0;
      // Count plans
      const planCount = gad.query<{ count: number }>('SELECT COUNT(*) as count FROM plans')[0]?.count ?? 0;

      console.log(`gad status for ${repoPath}`);
      console.log(`  Branch: ${branch}`);
      console.log(`  Tracked files: ${tracked.length}`);
      console.log(`  File versions: ${versionCount}`);
      console.log(`  Sessions: ${sessions.length}`);
      console.log(`  Tool calls: ${toolCallCount}`);
      console.log(`  Parsed structures: ${structCount}`);
      console.log(`  Active semantic chunks: ${chunks.length}`);
      console.log(`  Plans: ${planCount}`);

      // Show daemon status
      const { DaemonClient } = await import('./daemon/client.js');
      const sockPath = join(repoPath, '.gad', 'gad.sock');
      const daemonClient = new DaemonClient(sockPath);
      const daemonRunning = await daemonClient.ping();
      console.log(`  Daemon: ${daemonRunning ? 'running' : 'not running'}`);

      gad.close();
      break;
    }

    case 'snapshot': {
      const repoPath = resolveRepoPath();
      const gad = Gad.open(repoPath);
      const patterns = getPositionalArgs('snapshot');
      const usePatterns = patterns.length > 0 ? patterns : gad.getConfig().trackPatterns;

      console.log(`Snapshotting files matching: ${usePatterns.join(', ')}...`);
      const versions = gad.snapshotAll(usePatterns);
      console.log(`  Snapshotted ${versions.length} files.`);

      gad.close();
      break;
    }

    case 'parse': {
      const repoPath = resolveRepoPath();
      const gad = Gad.open(repoPath);

      // Parse all tracked files that haven't been parsed yet
      const tracked = gad.getTrackedFiles();
      let parsed = 0;
      let skipped = 0;

      console.log(`Parsing ${tracked.length} tracked files with tree-sitter...`);
      for (const file of tracked) {
        if (!file.currentHash) { skipped++; continue; }

        // Check if already parsed
        const existing = gad.getStructures(file.currentHash);
        if (existing.length > 0) { skipped++; continue; }

        const content = gad.getFileContent(file.currentHash);
        if (!content) { skipped++; continue; }

        const structures = await gad.parseFileVersion({
          filePath: file.path,
          contentHash: file.currentHash,
          content,
        });

        if (structures.length > 0) parsed++;
        else skipped++;
      }

      console.log(`  Parsed: ${parsed} files`);
      console.log(`  Skipped: ${skipped} (already parsed, no grammar, or binary)`);

      gad.close();
      break;
    }

    case 'import': {
      const repoPath = resolveRepoPath();
      const gad = Gad.open(repoPath);

      // Determine what to import
      const subcommand = args[1];

      if (subcommand === 'sessions' || !subcommand) {
        // Auto-detect Claude Code project dir
        const home = process.env.HOME || '';
        const projectKey = repoPath.replace(/\//g, '-').replace(/^-/, '');
        const claudeProjectDir = join(home, '.claude', 'projects', projectKey);

        if (existsSync(claudeProjectDir)) {
          console.log(`Importing sessions from ${claudeProjectDir}...`);
          const sessions = gad.importProjectSessions(claudeProjectDir);
          console.log(`  Imported ${sessions.length} sessions.`);
        } else {
          console.log(`No Claude Code project found at ${claudeProjectDir}`);
          console.log(`  Looked for: ${claudeProjectDir}`);
        }
      } else if (subcommand === 'git-history') {
        const limitIdx = args.indexOf('--limit');
        const limit = limitIdx !== -1 && args[limitIdx + 1] ? parseInt(args[limitIdx + 1], 10) : 50;
        const sinceIdx = args.indexOf('--since');
        const since = sinceIdx !== -1 && args[sinceIdx + 1] ? args[sinceIdx + 1] : undefined;

        console.log('Replaying git history...');
        const count = await gad.replayGitHistory({ limit, since });
        console.log(`  Backfilled ${count} file versions.`);
      } else {
        console.error(`Unknown import subcommand: ${subcommand}`);
        console.error('Usage: gad import <sessions|git-history>');
        process.exit(1);
      }

      gad.close();
      break;
    }

    case 'bootstrap': {
      const repoPath = resolveRepoPath();
      const gadDir = join(repoPath, '.gad');
      if (!existsSync(gadDir)) {
        console.log('gad not initialized. Run: gad init');
        process.exit(1);
      }

      const gad = Gad.open(repoPath);

      // Parse optional flags
      const modelIdx = args.indexOf('--model');
      const model = modelIdx !== -1 && args[modelIdx + 1] ? args[modelIdx + 1] : undefined;
      const turnsIdx = args.indexOf('--max-turns');
      const maxTurns = turnsIdx !== -1 && args[turnsIdx + 1] ? parseInt(args[turnsIdx + 1], 10) : undefined;
      const additionalFiles = getPositionalArgs('bootstrap');

      console.log('Running semantic bootstrap agent...');
      try {
        const result = await gad.bootstrap({
          model,
          maxTurns,
          additionalFiles: additionalFiles.length > 0 ? additionalFiles : undefined,
          onProgress: (msg) => console.log(`  ${msg}`),
        });

        console.log(`  Chunks created: ${result.chunks.length}`);
        console.log(`  Files analyzed: ${result.filesAnalyzed}`);
        console.log(`  Cost: $${result.cost.toFixed(4)}`);

        if (result.config) {
          console.log('');
          console.log('  Project configuration discovered:');
          if (result.config.projectType) console.log(`    Project type: ${result.config.projectType}`);
          if (result.config.primaryLanguages?.length) console.log(`    Languages: ${result.config.primaryLanguages.join(', ')}`);
          if (result.config.claudeInstructions?.length) console.log(`    Claude instructions: ${result.config.claudeInstructions.length}`);
          if (result.config.reviewCriteria?.length) console.log(`    Review criteria: ${result.config.reviewCriteria.length}`);
          if (result.config.preEditChecks?.length) console.log(`    Pre-edit checks: ${result.config.preEditChecks.length}`);
          if (result.config.ignorePatterns?.length) console.log(`    Ignore patterns: ${result.config.ignorePatterns.length}`);
          console.log('    CLAUDE.md updated with project-specific instructions.');
        }

        console.log('Done.');
      } catch (err) {
        console.error('Bootstrap failed:', err instanceof Error ? err.message : String(err));
        process.exit(1);
      }

      gad.close();
      break;
    }

    case 'query': {
      const repoPath = resolveRepoPath();
      const gad = Gad.open(repoPath);

      // Join positional args as SQL (excludes flags like --repo-path)
      const sql = getPositionalArgs('query').join(' ');
      if (!sql) {
        console.error('Usage: gad query "SELECT * FROM sessions"');
        process.exit(1);
      }

      try {
        const rows = gad.query(sql);
        console.log(JSON.stringify(rows, null, 2));
      } catch (err) {
        console.error('Query error:', err instanceof Error ? err.message : String(err));
        process.exit(1);
      }

      gad.close();
      break;
    }

    case 'setup-hooks': {
      console.log('Setting up Claude Code hooks...');
      const repoPath = resolveRepoPath();
      const result = setupHooks({ projectPath: repoPath });

      if (result.hooksInstalled) {
        console.log(`  \u2713 Hooks installed: ${result.settingsPath}`);
      } else {
        console.log(`  \u2713 Hooks already configured: ${result.settingsPath}`);
      }

      if (result.claudeMdUpdated) {
        console.log(`  \u2713 gad context added to .claude/CLAUDE.md`);
      }

      for (const w of result.warnings) {
        console.log(`  \u26A0 ${w}`);
      }

      if (result.pluginPath) {
        console.log('');
        console.log(`  Optional: install the plugin for slash commands:`);
        console.log(`    /plugin marketplace add ${getGadRepoRoot()}`);
        console.log(`    /plugin install gad`);
      }

      console.log('');
      console.log('  Claude Code will now track tool calls via gad.');
      break;
    }

    case 'help':
    default: {
      console.log(`gad -- track agentic file modifications

Install:
  git clone https://github.com/werg/gad.git <dir> && cd <dir> && npm install && npm link

Commands:
  gad init [patterns...]       Initialize tracking + install hooks
    --no-snapshot              Skip initial file snapshot
    --no-import                Skip session import, git replay, and parsing
    --bootstrap                Also populate semantic graph
    --repo-path <path>         Override repo path

  gad status                   Show tracking status
  gad snapshot [patterns...]   Snapshot files
  gad parse                    Parse files with tree-sitter

  gad import sessions          Import Claude Code session logs
  gad import git-history       Backfill from git history

  gad bootstrap [files...]     Populate semantic graph via agent
    --model <model>            Model to use (default: claude-haiku-4-5-20251001)
    --max-turns <n>            Max agent turns (default: 15)

  gad query "SQL"              Query the gad database
  gad setup-hooks              Install hooks in current project
  gad help                     Show this help
`);
      if (command && command !== 'help') process.exit(1);
      break;
    }
  }
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
