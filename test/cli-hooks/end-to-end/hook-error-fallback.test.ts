import { describe, it, expect } from 'vitest';
import { DaemonClient } from '../../../src/daemon/client.js';
import { DaemonServer } from '../../../src/daemon/server.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';

describe('Hook error fallback', () => {
  it('should return false from ping when daemon is not running', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gad-no-daemon-'));
    try {
      const client = new DaemonClient(join(tmpDir, 'nonexistent.sock'));
      const result = await client.ping();
      expect(result).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('should throw on send when daemon is not running', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gad-no-daemon-'));
    try {
      const client = new DaemonClient(join(tmpDir, 'nonexistent.sock'));
      await expect(client.send({
        method: 'ping',
        params: {} as any,
      })).rejects.toThrow();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('should handle daemon crash mid-session gracefully', async () => {
    // Start a daemon, make one successful call, then stop it, then try another call
    const tmpDir = mkdtempSync(join(tmpdir(), 'gad-crash-'));
    mkdirSync(tmpDir, { recursive: true });

    const daemon = new DaemonServer(tmpDir, 60000);
    daemon.setHandler(() => ({ ok: true }));
    await daemon.start();

    const client = new DaemonClient(join(tmpDir, 'gad.sock'));

    // First call succeeds
    const r1 = await client.ping();
    expect(r1).toBe(true);

    // Kill daemon
    daemon.stop();

    // Next call should fail gracefully (ping returns false, not throw)
    const r2 = await client.ping();
    expect(r2).toBe(false);

    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should report isRunning as false when socket does not exist', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gad-no-sock-'));
    try {
      const client = new DaemonClient(join(tmpDir, 'nonexistent.sock'));
      expect(client.isRunning()).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('should throw on send after daemon stops even though socket file existed', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gad-stale-'));
    mkdirSync(tmpDir, { recursive: true });

    const daemon = new DaemonServer(tmpDir, 60000);
    daemon.setHandler(() => ({ ok: true }));
    await daemon.start();

    const client = new DaemonClient(join(tmpDir, 'gad.sock'));

    // Verify it works
    const r1 = await client.send({ method: 'ping', params: {} as any });
    expect(r1.ok).toBe(true);

    // Stop daemon (removes socket file)
    daemon.stop();

    // Send should throw since socket is gone
    await expect(client.send({
      method: 'preToolUse',
      params: {
        sessionId: 'test',
        toolName: 'Read',
        toolUseId: 'tu-1',
        toolInput: {},
        cwd: '/tmp',
      },
    })).rejects.toThrow();

    rmSync(tmpDir, { recursive: true, force: true });
  });
});
