import { resolve, join } from 'node:path';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { DaemonServer } from './server.js';
import { DaemonClient } from './client.js';
import { Gad } from '../gad.js';
import { createClaudeCodeHooks } from '../hooks/claude-code.js';
import { getRepoRoot } from '../git/context.js';

const args = process.argv.slice(2);
const command = args[0];

function resolveRepoPath(): string {
  const flagIdx = args.indexOf('--repo-path');
  if (flagIdx !== -1 && args[flagIdx + 1]) {
    return resolve(args[flagIdx + 1]);
  }
  const root = getRepoRoot(process.cwd());
  if (root) return root;
  return process.cwd();
}

async function main() {
  const repoPath = resolveRepoPath();
  const gadDir = join(repoPath, '.gad');

  switch (command) {
    case 'start': {
      if (!existsSync(gadDir)) {
        console.error(`No .gad directory at ${repoPath}. Run gad init first.`);
        process.exit(1);
      }

      // If --daemon flag, fork to background
      if (args.includes('--daemon')) {
        const startArgs = ['start', '--repo-path', repoPath];
        const child = spawn('node', [process.argv[1], ...startArgs], {
          stdio: 'ignore',
          detached: true,
        });
        child.unref();
        console.log(`Daemon starting in background (PID ${child.pid})`);
        return;
      }

      const client = new DaemonClient(join(gadDir, 'gad.sock'));
      if (await client.ping()) {
        console.log('Daemon already running.');
        return;
      }

      const gad = Gad.open(repoPath);
      const daemon = new DaemonServer(gadDir);

      // Map of sessionId -> ClaudeCodeHooks
      const hookInstances = new Map<string, ReturnType<typeof createClaudeCodeHooks>>();

      function getHooks(sessionId: string, _gitBranch?: string) {
        if (!hookInstances.has(sessionId)) {
          hookInstances.set(sessionId, gad.createClaudeCodeHooks(sessionId));
        }
        return hookInstances.get(sessionId)!;
      }

      daemon.setHandler((req) => {
        try {
          if (req.method === 'userPromptSubmit') {
            const { sessionId, prompt, gitBranch, timestamp } = req.params;
            const hooks = getHooks(sessionId, gitBranch);
            hooks.userPromptSubmit(prompt, timestamp);
            return { ok: true };
          }

          if (req.method === 'preToolUse') {
            const { sessionId, toolName, toolUseId, toolInput, gitBranch } = req.params;
            const hooks = getHooks(sessionId, gitBranch);
            hooks.preToolUse(toolName, toolInput, toolUseId);
            return { ok: true };
          }

          if (req.method === 'postToolUse') {
            const { sessionId, toolName, toolUseId, toolInput, toolResponse, gitBranch } = req.params;
            const hooks = getHooks(sessionId, gitBranch);
            hooks.postToolUse(toolName, toolInput, toolResponse, toolUseId);
            return { ok: true };
          }

          return { ok: false, error: `Unknown method: ${(req as { method: string }).method}` };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      });

      await daemon.start();
      console.log(`Daemon started at ${join(gadDir, 'gad.sock')} (PID ${process.pid})`);

      // Keep process alive
      process.on('SIGTERM', () => { daemon.stop(); gad.close(); process.exit(0); });
      process.on('SIGINT', () => { daemon.stop(); gad.close(); process.exit(0); });
      break;
    }

    case 'stop': {
      const client = new DaemonClient(join(gadDir, 'gad.sock'));
      if (!(await client.ping())) {
        console.log('Daemon not running.');
        return;
      }
      await client.shutdown();
      console.log('Daemon stopped.');
      break;
    }

    case 'status': {
      const client = new DaemonClient(join(gadDir, 'gad.sock'));
      const running = await client.ping();
      if (running) {
        const pidPath = join(gadDir, 'gad.pid');
        const pid = existsSync(pidPath) ? readFileSync(pidPath, 'utf-8').trim() : 'unknown';
        let uptime = '';
        if (existsSync(pidPath)) {
          const started = statSync(pidPath).mtimeMs;
          const elapsed = Date.now() - started;
          const mins = Math.floor(elapsed / 60000);
          const secs = Math.floor((elapsed % 60000) / 1000);
          uptime = ` (uptime: ${mins}m ${secs}s)`;
        }
        console.log(`Daemon running (PID ${pid})${uptime}`);
      } else {
        console.log('Daemon not running.');
      }
      break;
    }

    case 'hook': {
      // Hook script mode: reads JSON from stdin, forwards to daemon
      const subcommand = args[1]; // 'pre' | 'post' | 'userprompt'

      // Read JSON from stdin
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) {
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString('utf-8'));

      // Resolve repo from cwd in input
      const hookCwd = input.cwd || process.cwd();
      const hookRepoRoot = getRepoRoot(hookCwd) || hookCwd;
      const hookGadDir = join(hookRepoRoot, '.gad');
      const sockPath = join(hookGadDir, 'gad.sock');

      const client = new DaemonClient(sockPath);

      // Auto-start daemon if not running
      if (!(await client.ping())) {
        // Start daemon in background (detached, no shell)
        const cliPath = process.argv[1];
        const child = spawn('node', [cliPath, 'start', '--repo-path', hookRepoRoot], {
          stdio: 'ignore',
          cwd: hookRepoRoot,
          detached: true,
        });
        child.unref();

        // Wait for daemon with exponential backoff
        let ready = false;
        for (let attempt = 0; attempt < 10; attempt++) {
          await new Promise(r => setTimeout(r, 100 * Math.pow(1.5, attempt)));
          if (await client.ping()) { ready = true; break; }
        }
        if (!ready) {
          // Daemon didn't start — fail gracefully, don't block the agent
          process.stdout.write('{}\n');
          process.exit(0);
        }
      }

      const sessionId: string = input.session_id || input.sessionId || 'unknown';

      try {
        if (subcommand === 'userprompt') {
          const response = await client.send({
            method: 'userPromptSubmit',
            params: {
              sessionId,
              prompt: input.prompt ?? '',
              cwd: hookCwd,
              gitBranch: input.git_branch,
              timestamp: input.timestamp,
            },
          });
          process.stdout.write(JSON.stringify(response) + '\n');
        } else {
          const method = subcommand === 'pre' ? 'preToolUse' : 'postToolUse';
          const response = await client.send({
            method: method as 'preToolUse' | 'postToolUse',
            params: {
              sessionId,
              toolName: input.tool_name,
              toolUseId: input.tool_use_id || `${Date.now()}`,
              toolInput: input.tool_input,
              toolResponse: input.tool_response,
              cwd: hookCwd,
              gitBranch: input.git_branch,
            },
          });
          process.stdout.write(JSON.stringify(response) + '\n');
        }
      } catch {
        // Daemon communication failed — don't block the agent
        process.stdout.write('{}\n');
      }
      break;
    }

    default:
      console.error('Usage: gad-daemon <start|stop|status|hook> [--repo-path <path>]');
      process.exit(1);
  }
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
