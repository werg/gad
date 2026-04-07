import { createServer, Server, Socket } from 'node:net';
import { writeFileSync, unlinkSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface ToolUseParams {
  sessionId: string;
  toolName: string;
  toolUseId: string;
  toolInput: Record<string, unknown>;
  toolResponse?: unknown;
  cwd: string;
  gitBranch?: string;
}

export interface UserPromptSubmitParams {
  sessionId: string;
  prompt: string;
  cwd: string;
  gitBranch?: string;
  timestamp?: string;
}

export type DaemonRequest =
  | { method: 'preToolUse'; params: ToolUseParams }
  | { method: 'postToolUse'; params: ToolUseParams }
  | { method: 'userPromptSubmit'; params: UserPromptSubmitParams }
  | { method: 'ping'; params: Record<string, never> }
  | { method: 'shutdown'; params: Record<string, never> };

export interface DaemonResponse {
  ok: boolean;
  error?: string;
}

export class DaemonServer {
  private server: Server | null = null;
  private socketPath: string;
  private pidPath: string;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private handler: ((req: DaemonRequest) => DaemonResponse) | null = null;

  constructor(
    private gadDir: string,
    private idleTimeoutMs: number = 30 * 60 * 1000,
  ) {
    this.socketPath = join(gadDir, 'gad.sock');
    this.pidPath = join(gadDir, 'gad.pid');
  }

  setHandler(handler: (req: DaemonRequest) => DaemonResponse): void {
    this.handler = handler;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      // Clean up stale socket
      if (existsSync(this.socketPath)) {
        try { unlinkSync(this.socketPath); } catch { /* ignore */ }
      }

      const MAX_BUFFER = 1024 * 1024; // 1MB limit per connection

      this.server = createServer((socket: Socket) => {
        this.resetIdleTimer();
        let buffer = '';
        socket.on('data', (data) => {
          buffer += data.toString();
          if (buffer.length > MAX_BUFFER) {
            socket.write(JSON.stringify({ ok: false, error: 'Request too large' }) + '\n');
            socket.destroy();
            return;
          }
          const lines = buffer.split('\n');
          buffer = lines.pop()!;
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const req = JSON.parse(line) as DaemonRequest;
              if (req.method === 'shutdown') {
                socket.write(JSON.stringify({ ok: true }) + '\n');
                this.stop();
                return;
              }
              if (req.method === 'ping') {
                socket.write(JSON.stringify({ ok: true }) + '\n');
                return;
              }
              const response = this.handler?.(req) ?? { ok: false, error: 'No handler' };
              socket.write(JSON.stringify(response) + '\n');
            } catch (err) {
              socket.write(JSON.stringify({ ok: false, error: String(err) }) + '\n');
            }
          }
        });
      });

      this.server.listen(this.socketPath, () => {
        writeFileSync(this.pidPath, String(process.pid));
        this.resetIdleTimer();
        resolve();
      });

      this.server.on('error', reject);
    });
  }

  stop(exitProcess = false): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.server?.close();
    try { unlinkSync(this.socketPath); } catch { /* ignore */ }
    try { unlinkSync(this.pidPath); } catch { /* ignore */ }
    if (exitProcess) process.exit(0);
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(true), this.idleTimeoutMs);
  }

  get socket(): string { return this.socketPath; }
}
