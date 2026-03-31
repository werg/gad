import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DaemonServer } from '../../../src/daemon/server.js';
import { DaemonClient } from '../../../src/daemon/client.js';

describe('Daemon concurrent requests', () => {
  let tmpDir: string;
  let server: DaemonServer | null = null;

  afterEach(async () => {
    if (server) {
      try { server.stop(); } catch { /* ignore */ }
      server = null;
    }
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function createTempGadDir(): string {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-concurrent-test-'));
    const gadDir = join(tmpDir, '.gad');
    mkdirSync(gadDir, { recursive: true });
    return gadDir;
  }

  it('should handle 5 concurrent ping requests', async () => {
    const gadDir = createTempGadDir();
    server = new DaemonServer(gadDir);
    await server.start();

    const socketPath = server.socket;

    // Send 5 pings in parallel
    const results = await Promise.all(
      Array.from({ length: 5 }, () => {
        const client = new DaemonClient(socketPath);
        return client.ping();
      }),
    );

    // All should succeed
    expect(results).toHaveLength(5);
    for (const result of results) {
      expect(result).toBe(true);
    }
  });

  it('should handle concurrent mixed requests', async () => {
    const gadDir = createTempGadDir();
    server = new DaemonServer(gadDir);

    let requestCount = 0;
    server.setHandler(() => {
      requestCount++;
      return { ok: true };
    });

    await server.start();

    const socketPath = server.socket;

    // Send mix of pings and handler requests in parallel
    const promises = Array.from({ length: 5 }, (_, i) => {
      const client = new DaemonClient(socketPath);
      if (i % 2 === 0) {
        return client.ping();
      } else {
        return client.send({
          method: 'preToolUse',
          params: {
            sessionId: 'test',
            toolName: 'Grep',
            toolUseId: `tu-${i}`,
            toolInput: { pattern: 'test' },
            cwd: '/tmp',
          },
        }).then(r => r.ok);
      }
    });

    const results = await Promise.all(promises);
    expect(results).toHaveLength(5);
    for (const result of results) {
      expect(result).toBe(true);
    }
  });
});
