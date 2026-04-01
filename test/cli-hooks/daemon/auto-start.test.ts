import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DaemonServer } from '../../../src/daemon/server.js';
import { DaemonClient } from '../../../src/daemon/client.js';

describe('Daemon: auto-start components', () => {
  let tmpDir: string;
  let server: DaemonServer | null = null;

  afterEach(async () => {
    if (server) { try { server.stop(); } catch { /* */ } server = null; }
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  function createTempGadDir(): string {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-autostart-test-'));
    const gadDir = join(tmpDir, '.gad');
    mkdirSync(gadDir, { recursive: true });
    return gadDir;
  }

  it('isRunning returns false when no socket file exists', () => {
    const gadDir = createTempGadDir();
    const client = new DaemonClient(join(gadDir, 'gad.sock'));
    expect(client.isRunning()).toBe(false);
  });

  it('ping returns false when no daemon is running', async () => {
    const gadDir = createTempGadDir();
    const client = new DaemonClient(join(gadDir, 'gad.sock'));
    const ok = await client.ping();
    expect(ok).toBe(false);
  });

  it('isRunning returns true after starting a daemon', async () => {
    const gadDir = createTempGadDir();
    server = new DaemonServer(gadDir);
    await server.start();

    const client = new DaemonClient(server.socket);
    expect(client.isRunning()).toBe(true);

    // Also verify ping works
    const ok = await client.ping();
    expect(ok).toBe(true);
  });

  it('retry logic connects to daemon that starts slowly', async () => {
    const gadDir = createTempGadDir();
    const client = new DaemonClient(join(gadDir, 'gad.sock'));

    // Verify daemon is not running yet
    expect(await client.ping()).toBe(false);

    // Simulate a daemon that takes ~300ms to start
    setTimeout(async () => {
      server = new DaemonServer(gadDir);
      await server.start();
    }, 300);

    // Use the same exponential backoff retry logic as in cli.ts hook command
    let ready = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise(r => setTimeout(r, 100 * Math.pow(1.5, attempt)));
      if (await client.ping()) { ready = true; break; }
    }

    expect(ready).toBe(true);
  });

  it('retry logic gives up after max attempts for unreachable daemon', async () => {
    const gadDir = createTempGadDir();
    const client = new DaemonClient(join(gadDir, 'gad.sock'));

    // Don't start any daemon — retry should eventually give up
    let ready = false;
    // Use only 3 attempts with small delays to keep the test fast
    for (let attempt = 0; attempt < 3; attempt++) {
      await new Promise(r => setTimeout(r, 50));
      if (await client.ping()) { ready = true; break; }
    }

    expect(ready).toBe(false);
  });
});
