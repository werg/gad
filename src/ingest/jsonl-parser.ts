import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { SessionTracker } from '../tracking/session-tracker.js';
import { ToolCallTracker } from '../tracking/tool-call-tracker.js';
import { BlobStore } from '../cas/blob-store.js';
import type { Session } from '../types.js';

interface JsonlEntry {
  uuid: string;
  parentUuid?: string;
  sessionId: string;
  type: string; // 'user' | 'assistant'
  timestamp: string;
  gitBranch?: string;
  cwd?: string;
  message: {
    role: string;
    content: unknown; // string or array of content blocks
    model?: string;
    usage?: { input_tokens?: number; output_tokens?: number };
    stop_reason?: string;
  };
}

export class JsonlParser {
  constructor(
    private sessionTracker: SessionTracker,
    private toolCallTracker: ToolCallTracker,
    private blobs: BlobStore,
  ) {}

  parseFile(filePath: string): JsonlEntry[] {
    const content = readFileSync(filePath, 'utf-8');
    const entries: JsonlEntry[] = [];
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch { /* skip malformed lines */ }
    }
    return entries;
  }

  importSession(filePath: string, opts?: { parentSessionId?: string }): Session {
    const entries = this.parseFile(filePath);
    if (entries.length === 0) {
      throw new Error(`No valid entries in ${filePath}`);
    }

    const first = entries[0];
    const session = this.sessionTracker.createSession({
      id: first.sessionId,
      parentSessionId: opts?.parentSessionId,
      source: 'claude_code',
      projectPath: first.cwd,
      gitBranch: first.gitBranch,
      metadata: { importedFrom: filePath },
    });

    let turnIndex = 0;
    for (const entry of entries) {
      // Record turn
      const content = typeof entry.message.content === 'string'
        ? entry.message.content
        : JSON.stringify(entry.message.content);
      const contentFormat = typeof entry.message.content === 'string' ? 'text' : 'json';

      this.sessionTracker.recordTurn({
        sessionId: session.id,
        role: entry.message.role,
        content,
        contentFormat,
        turnIndex: turnIndex++,
        tokenCount: entry.message.usage?.output_tokens,
      });

      // Extract tool calls from content blocks
      if (Array.isArray(entry.message.content)) {
        for (const block of entry.message.content) {
          if (block && typeof block === 'object' && 'type' in block) {
            if (block.type === 'tool_use') {
              const handle = this.toolCallTracker.beginToolCall({
                sessionId: session.id,
                toolName: block.name as string,
                parameters: block.input as Record<string, unknown>,
              });
              handle.complete();
            }
          }
        }
      }
    }

    this.sessionTracker.endSession(session.id);
    return this.sessionTracker.getSession(session.id)!;
  }

  importProjectSessions(projectDir: string): Session[] {
    const sessions: Session[] = [];
    if (!existsSync(projectDir)) return sessions;

    // Scan for session directories: {projectDir}/{session-uuid}/subagents/*.jsonl
    for (const sessionDir of readdirSync(projectDir, { withFileTypes: true })) {
      if (!sessionDir.isDirectory()) continue;
      const subagentsDir = join(projectDir, sessionDir.name, 'subagents');
      if (!existsSync(subagentsDir)) continue;

      let parentSessionId: string | undefined;
      for (const file of readdirSync(subagentsDir, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
        try {
          const session = this.importSession(
            join(subagentsDir, file.name),
            { parentSessionId },
          );
          // First JSONL in a session dir becomes the parent for subsequent ones
          if (!parentSessionId) parentSessionId = session.id;
          sessions.push(session);
        } catch {
          // Skip files that can't be parsed
        }
      }
    }
    return sessions;
  }
}
