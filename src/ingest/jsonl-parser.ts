import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SessionTracker } from '../tracking/session-tracker.js';
import { ToolCallTracker } from '../tracking/tool-call-tracker.js';
import { BlobStore } from '../cas/blob-store.js';
import { Database } from '../db/database.js';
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
    private db: Database,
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
    // Check if already imported by looking at session metadata
    const existing = this.db.query<{ id: string }>(
      `SELECT id FROM sessions WHERE metadata LIKE ?`,
      [`%"importedFrom":${JSON.stringify(filePath)}%`],
    );
    if (existing.length > 0) {
      return this.sessionTracker.getSession(existing[0].id)!;
    }

    const entries = this.parseFile(filePath);
    if (entries.length === 0) {
      throw new Error(`No valid entries in ${filePath}`);
    }

    const first = entries[0];
    const gadSessionId = randomUUID(); // Always unique — avoids collisions

    const session = this.sessionTracker.createSession({
      id: gadSessionId,
      parentSessionId: opts?.parentSessionId,
      source: 'claude_code',
      projectPath: first.cwd,
      gitBranch: first.gitBranch,
      metadata: {
        importedFrom: filePath,
        claudeCodeSessionId: first.sessionId,
      },
    });

    // Build a map of tool_use_id -> ToolCallHandle for matching tool_result blocks
    const toolHandles = new Map<string, ReturnType<ToolCallTracker['beginToolCall']>>();
    // Track tool_use_id -> the entry timestamp of the tool_result (for completedAt)
    const toolStartTimestamps = new Map<string, string>();

    let turnIndex = 0;
    for (const entry of entries) {
      // Record turn with timestamp from entry
      const content = typeof entry.message.content === 'string'
        ? entry.message.content
        : JSON.stringify(entry.message.content);
      const contentFormat = typeof entry.message.content === 'string' ? 'text' : 'json';

      // Build token count from usage
      const tokenCount = entry.message.usage
        ? (entry.message.usage.input_tokens ?? 0) + (entry.message.usage.output_tokens ?? 0)
        : undefined;

      const turn = this.sessionTracker.recordTurn({
        sessionId: session.id,
        role: entry.message.role,
        content,
        contentFormat,
        turnIndex: turnIndex++,
        tokenCount: tokenCount || undefined,
      });

      // Extract tool_use and tool_result blocks from content arrays
      if (Array.isArray(entry.message.content)) {
        for (const block of entry.message.content) {
          if (!block || typeof block !== 'object' || !('type' in block)) continue;

          if (block.type === 'tool_use') {
            const handle = this.toolCallTracker.beginToolCall({
              sessionId: session.id,
              turnId: turn.id,
              toolName: block.name as string,
              parameters: block.input as Record<string, unknown>,
              startedAt: entry.timestamp,
            });
            // Store handle keyed by tool_use id for matching results
            if (block.id) {
              toolHandles.set(block.id as string, handle);
              toolStartTimestamps.set(block.id as string, entry.timestamp);
            }
          }

          if (block.type === 'tool_result') {
            const toolUseId = (block as Record<string, unknown>).tool_use_id as string | undefined;
            if (toolUseId) {
              const handle = toolHandles.get(toolUseId);
              if (handle) {
                // Extract result content for the summary
                const resultContent = (block as Record<string, unknown>).content;
                const summary = typeof resultContent === 'string'
                  ? resultContent
                  : resultContent != null
                    ? JSON.stringify(resultContent)
                    : undefined;
                handle.complete(summary, entry.timestamp);
                toolHandles.delete(toolUseId);
                toolStartTimestamps.delete(toolUseId);
              }
            }
          }
        }
      }
    }

    // Complete any remaining unmatched tool calls
    for (const handle of toolHandles.values()) {
      handle.complete();
    }

    this.sessionTracker.endSession(session.id);
    return this.sessionTracker.getSession(session.id)!;
  }

  importProjectSessions(projectDir: string): Session[] {
    const sessions: Session[] = [];
    if (!existsSync(projectDir)) return sessions;

    // Newer format: {projectDir}/{session-uuid}.jsonl
    for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const session = this.importSession(join(projectDir, entry.name));
          sessions.push(session);
        } catch { /* skip unparseable */ }
      }
    }

    // Older format: {projectDir}/{session-uuid}/subagents/*.jsonl
    for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const subagentsDir = join(projectDir, entry.name, 'subagents');
      if (!existsSync(subagentsDir)) continue;

      // Find parent session if we imported the top-level JSONL
      const parentSession = sessions.find(s => {
        try {
          const meta = s.metadata ? JSON.parse(s.metadata) : {};
          return meta.claudeCodeSessionId === entry.name;
        } catch { return false; }
      });

      for (const file of readdirSync(subagentsDir, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
        try {
          const session = this.importSession(
            join(subagentsDir, file.name),
            { parentSessionId: parentSession?.id },
          );
          sessions.push(session);
        } catch { /* skip */ }
      }
    }

    return sessions;
  }
}
