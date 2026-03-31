import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DaemonServer } from '../../../src/daemon/server.js';
import { DaemonClient } from '../../../src/daemon/client.js';

describe('Daemon lifecycle', () => {
  let tmpDir: string;
  let server: DaemonServer | null = null;

  afterEach(() => {
    if (server) {
      try { server.stop(); } catch { /* ignore */ }
      server = null;
    }
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function createTempGadDir(): string {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-daemon-test-'));
    const gadDir = join(tmpDir, '.gad');
    mkdirSync(gadDir, { recursive: true });
    return gadDir;
  }

  it('should start and create socket file', async () => {
    const gadDir = createTempGadDir();
    server = new DaemonServer(gadDir);

    await server.start();

    const socketPath = server.socket;
    expect(existsSync(socketPath)).toBe(true);
  });

  it('should respond to ping', async () => {
    const gadDir = createTempGadDir();
    server = new DaemonServer(gadDir);

    await server.start();

    const client = new DaemonClient(server.socket);
    const ok = await client.ping();
    expect(ok).toBe(true);
  });

  it('should shutdown cleanly and remove socket file', async () => {
    const gadDir = createTempGadDir();
    server = new DaemonServer(gadDir);

    await server.start();

    const socketPath = server.socket;
    expect(existsSync(socketPath)).toBe(true);

    const client = new DaemonClient(socketPath);
    await client.shutdown();

    // Give a moment for cleanup
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(existsSync(socketPath)).toBe(false);
    server = null; // Already stopped
  });

  it('should handle request with custom handler', async () => {
    const gadDir = createTempGadDir();
    server = new DaemonServer(gadDir);

    server.setHandler((req) => {
      if (req.method === 'preToolUse') {
        return { ok: true };
      }
      return { ok: false, error: 'Unknown method' };
    });

    await server.start();

    const client = new DaemonClient(server.socket);
    const resp = await client.send({
      method: 'preToolUse',
      params: {
        sessionId: 'test-session',
        toolName: 'Edit',
        toolUseId: 'tu-1',
        toolInput: { file_path: '/tmp/test.ts' },
        cwd: '/tmp',
      },
    });

    expect(resp.ok).toBe(true);
  });
});
