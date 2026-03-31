import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DaemonServer } from '../../../src/daemon/server.js';
import { DaemonClient } from '../../../src/daemon/client.js';

describe('Daemon: multi-repo', () => {
  let tmpDir1: string;
  let tmpDir2: string;
  let server1: DaemonServer | null = null;
  let server2: DaemonServer | null = null;

  afterEach(async () => {
    if (server1) { try { server1.stop(); } catch { /* */ } server1 = null; }
    if (server2) { try { server2.stop(); } catch { /* */ } server2 = null; }
    if (tmpDir1) rmSync(tmpDir1, { recursive: true, force: true });
    if (tmpDir2) rmSync(tmpDir2, { recursive: true, force: true });
  });

  function createTempGadDir(suffix: string): string {
    const tmpDir = mkdtempSync(join(tmpdir(), `gad-multi-repo-${suffix}-`));
    const gadDir = join(tmpDir, '.gad');
    mkdirSync(gadDir, { recursive: true });
    return gadDir;
  }

  it('should run two daemon servers on separate sockets', async () => {
    const gadDir1 = createTempGadDir('a');
    const gadDir2 = createTempGadDir('b');
    tmpDir1 = join(gadDir1, '..');
    tmpDir2 = join(gadDir2, '..');

    server1 = new DaemonServer(gadDir1);
    server2 = new DaemonServer(gadDir2);

    await server1.start();
    await server2.start();

    // Verify separate sockets
    expect(server1.socket).not.toBe(server2.socket);

    // Ping both
    const client1 = new DaemonClient(server1.socket);
    const client2 = new DaemonClient(server2.socket);

    const ok1 = await client1.ping();
    const ok2 = await client2.ping();
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
  });

  it('should stop one daemon without affecting the other', async () => {
    const gadDir1 = createTempGadDir('c');
    const gadDir2 = createTempGadDir('d');
    tmpDir1 = join(gadDir1, '..');
    tmpDir2 = join(gadDir2, '..');

    server1 = new DaemonServer(gadDir1);
    server2 = new DaemonServer(gadDir2);

    await server1.start();
    await server2.start();

    // Stop server1
    const client1 = new DaemonClient(server1.socket);
    await client1.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 100));
    server1 = null;

    // Server2 should still respond
    const client2 = new DaemonClient(server2.socket);
    const ok2 = await client2.ping();
    expect(ok2).toBe(true);
  });
});
