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
});
