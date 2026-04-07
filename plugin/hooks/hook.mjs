#!/usr/bin/env node
// gad hook script — forwards tool events to the gad daemon
// This file lives in {gad-repo}/plugin/hooks/ and is symlinked
// from ~/.claude/plugins/gad/hooks/hook.mjs
//
// It uses import.meta.dirname to find the gad repo root (../../)
// and locates gad-daemon from there.

import { connect } from 'node:net';
import { execSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const GAD_REPO_ROOT = resolve(__dirname, '..', '..');
const GAD_DAEMON = join(GAD_REPO_ROOT, 'node_modules', '.bin', 'gad-daemon');

const phase = process.argv[2]; // 'pre' | 'post' | 'userprompt'

// Read stdin
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString('utf-8'));

// Find repo root for this project
let repoRoot;
try {
  repoRoot = execSync('git rev-parse --show-toplevel', {
    cwd: input.cwd || process.cwd(),
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
} catch {
  process.stdout.write('{}');
  process.exit(0);
}

const gadDir = join(repoRoot, '.gad');
const sockPath = join(gadDir, 'gad.sock');

if (!existsSync(gadDir)) {
  process.stdout.write('{}');
  process.exit(0);
}

function sendRequest(request) {
  return new Promise((resolve, reject) => {
    const socket = connect(sockPath);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('timeout')); }, 10000);
    let buffer = '';
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', (data) => {
      buffer += data.toString();
      if (buffer.includes('\n')) {
        clearTimeout(timer);
        socket.end();
        try { resolve(JSON.parse(buffer.split('\n')[0])); }
        catch (e) { reject(e); }
      }
    });
    socket.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

async function ensureDaemon() {
  if (existsSync(sockPath)) {
    try { await sendRequest({ method: 'ping', params: {} }); return; }
    catch { /* stale socket */ }
  }

  // Find gad-daemon: prefer the one from the gad repo that owns this plugin
  const candidates = [
    GAD_DAEMON,
    join(GAD_REPO_ROOT, 'dist', 'daemon', 'cli.js'),
    'gad-daemon', // fallback to PATH
  ];

  for (const cmd of candidates) {
    try {
      if (cmd.endsWith('.js')) {
        const child = spawn('node', [cmd, 'start', '--repo-path', repoRoot], {
          detached: true, stdio: 'ignore',
        });
        child.unref();
      } else if (existsSync(cmd)) {
        const child = spawn(cmd, ['start', '--repo-path', repoRoot], {
          detached: true, stdio: 'ignore',
        });
        child.unref();
      } else continue;

      // Wait for socket
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 250));
        if (existsSync(sockPath)) return;
      }
    } catch { continue; }
  }
}

try {
  await ensureDaemon();

  let response;
  if (phase === 'userprompt') {
    response = await sendRequest({
      method: 'userPromptSubmit',
      params: {
        sessionId: input.session_id || 'unknown',
        prompt: input.prompt ?? '',
        cwd: input.cwd || process.cwd(),
        gitBranch: input.git_branch,
        timestamp: input.timestamp,
      },
    });
  } else {
    const method = phase === 'pre' ? 'preToolUse' : 'postToolUse';
    response = await sendRequest({
      method,
      params: {
        sessionId: input.session_id || 'unknown',
        toolName: input.tool_name,
        toolUseId: input.tool_use_id || `${Date.now()}`,
        toolInput: input.tool_input || {},
        toolResponse: input.tool_response,
        cwd: input.cwd || process.cwd(),
        gitBranch: input.git_branch,
      },
    });
  }

  process.stdout.write(JSON.stringify(response?.hookOutput || {}) + '\n');
} catch {
  // Tracking failure should never block the agent
  process.stdout.write('{}');
}
