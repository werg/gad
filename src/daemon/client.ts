import { connect } from 'node:net';
import { existsSync } from 'node:fs';
import type { DaemonRequest, DaemonResponse } from './server.js';

export class DaemonClient {
  constructor(private socketPath: string) {}

  isRunning(): boolean {
    return existsSync(this.socketPath);
  }

  async send(request: DaemonRequest, timeoutMs: number = 10000): Promise<DaemonResponse> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.socketPath);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('Daemon request timed out'));
      }, timeoutMs);

      let buffer = '';
      socket.on('connect', () => {
        socket.write(JSON.stringify(request) + '\n');
      });
      socket.on('data', (data) => {
        buffer += data.toString();
        if (buffer.includes('\n')) {
          clearTimeout(timer);
          const line = buffer.split('\n')[0];
          socket.end();
          try {
            resolve(JSON.parse(line));
          } catch (err) {
            reject(err);
          }
        }
      });
      socket.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  async ping(): Promise<boolean> {
    try {
      const resp = await this.send({ method: 'ping', params: {} as DaemonRequest['params'] });
      return resp.ok;
    } catch {
      return false;
    }
  }

  async shutdown(): Promise<void> {
    try {
      await this.send({ method: 'shutdown', params: {} as DaemonRequest['params'] });
    } catch { /* connection closes on shutdown */ }
  }
}
