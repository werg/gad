import { FileTracker } from '../tracking/file-tracker.js';
import { SessionTracker } from '../tracking/session-tracker.js';
import { ToolCallTracker } from '../tracking/tool-call-tracker.js';
import { BlobStore } from '../cas/blob-store.js';
import { readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

interface PreState {
  beforeHashes: Map<string, string | null>;
  mtimeSnapshot?: Map<string, number>;
}

interface HookEvent {
  hook_event_name: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_response?: unknown;
}

export interface AgentHooksOptions {
  sessionSource?: string;
  parentSessionId?: string;
  trackStreamEvents?: boolean;
}

export interface AgentHooks {
  sdkHooks: {
    PreToolUse: Array<{ callback: (event: HookEvent, toolUseId: string) => Record<string, unknown> }>;
    PostToolUse: Array<{ callback: (event: HookEvent, toolUseId: string) => Record<string, unknown> }>;
  };
  recordMessage(msg: SDKMessage): void;
  getSessionId(): string | undefined;
  getSessionStack(): string[];
  close(): void;
}

// SDK message types
export interface SDKMessage {
  type: string;
  subtype?: string;
  session_id?: string;
  message?: {
    role?: string;
    content?: unknown;
    usage?: { input_tokens?: number; output_tokens?: number };
    stop_reason?: string;
  };
  total_cost_usd?: number;
  usage?: Record<string, unknown>;
}

export function createAgentHooks(params: {
  fileTracker: FileTracker;
  sessionTracker: SessionTracker;
  toolCallTracker: ToolCallTracker;
  blobs: BlobStore;
  repoPath: string;
  gitBranch?: string;
  options?: AgentHooksOptions;
}): AgentHooks {
  const preStates = new Map<string, PreState>();
  const sessionStack: string[] = [];
  let turnIndex = 0;
  // Track the most recent recorded turn id per session so tool_calls can be linked
  const currentTurnIdBySession = new Map<string, number>();
  let sessionEndedCleanly = false;
  const sessionSource = params.options?.sessionSource ?? 'agents_sdk';

  function currentSessionId(): string | undefined {
    return sessionStack.length > 0 ? sessionStack[sessionStack.length - 1] : undefined;
  }

  function ensureSession(id?: string): string {
    if (currentSessionId()) return currentSessionId()!;

    if (id) {
      // Check if session exists (resume case)
      const existing = params.sessionTracker.getSession(id);
      if (existing) {
        if (existing.endedAt) {
          params.sessionTracker.reopenSession(id);
        }
        sessionStack.push(id);
        return id;
      }
    }

    const session = params.sessionTracker.createSession({
      id,
      parentSessionId: params.options?.parentSessionId,
      source: sessionSource,
      projectPath: params.repoPath,
      gitBranch: params.gitBranch,
    });
    sessionStack.push(session.id);
    return session.id;
  }

  const sdkHooks = {
    PreToolUse: [{
      callback: (event: HookEvent, toolUseId: string): Record<string, unknown> => {
        const preState: PreState = { beforeHashes: new Map() };
        const toolName = event.tool_name;
        const toolInput = event.tool_input;

        if (toolName === 'Edit' || toolName === 'Write') {
          const filePath = toolInput.file_path as string;
          if (filePath) {
            try {
              const relPath = relative(params.repoPath, filePath);
              const content = readFileSync(filePath, 'utf-8');
              const hash = params.blobs.hash(content);
              preState.beforeHashes.set(relPath, hash);
            } catch {
              const relPath = relative(params.repoPath, filePath);
              preState.beforeHashes.set(relPath, null);
            }
          }
        } else if (toolName === 'Bash') {
          preState.mtimeSnapshot = new Map();
          try {
            const tracked = params.fileTracker.getTrackedFiles(params.gitBranch);
            for (const tf of tracked) {
              try {
                const fullPath = join(params.repoPath, tf.path);
                const stat = statSync(fullPath);
                preState.mtimeSnapshot.set(tf.path, stat.mtimeMs);
              } catch { /* file may not exist on disk */ }
            }
          } catch { /* no tracked files yet */ }
        }

        if (toolName === 'Agent') {
          // Create child session for the subagent before it runs
          const parentId = currentSessionId() ?? ensureSession();
          const childSession = params.sessionTracker.createSession({
            parentSessionId: parentId,
            source: sessionSource,
            projectPath: params.repoPath,
            gitBranch: params.gitBranch,
          });
          sessionStack.push(childSession.id);
        }

        preStates.set(toolUseId, preState);
        return {};
      }
    }],
    PostToolUse: [{
      callback: (event: HookEvent, toolUseId: string): Record<string, unknown> => {
        const toolName = event.tool_name;

        // Pop child session when Agent tool completes (before recording the tool call)
        if (toolName === 'Agent') {
          const childId = sessionStack.pop();
          if (childId) {
            try {
              const session = params.sessionTracker.getSession(childId);
              if (session && !session.endedAt) {
                params.sessionTracker.endSession(childId);
              }
            } catch { /* child session may already be ended */ }
          }
        }

        const sid = ensureSession();
        const preState = preStates.get(toolUseId);
        preStates.delete(toolUseId);

        const toolInput = event.tool_input;
        const toolResponse = event.tool_response;
        const isMutation = ['Edit', 'Write'].includes(toolName);

        const handle = params.toolCallTracker.beginToolCall({
          sessionId: sid,
          turnId: currentTurnIdBySession.get(sid),
          toolName,
          parameters: toolInput,
          isMutation,
          gitBranch: params.gitBranch,
        });

        if (toolName === 'Edit') {
          const filePath = toolInput.file_path as string;
          if (filePath) {
            const relPath = relative(params.repoPath, filePath);
            const beforeHash = preState?.beforeHashes.get(relPath) ?? null;
            try {
              const content = readFileSync(filePath, 'utf-8');
              const afterHash = params.blobs.store(content);
              handle.recordMutation({
                filePath: relPath,
                beforeHash,
                afterHash,
                mutationType: 'edit',
                oldString: toolInput.old_string as string,
                newString: toolInput.new_string as string,
              });
            } catch { /* file may not exist after edit */ }
          }
        } else if (toolName === 'Write') {
          const filePath = toolInput.file_path as string;
          if (filePath) {
            const relPath = relative(params.repoPath, filePath);
            const beforeHash = preState?.beforeHashes.get(relPath) ?? null;
            try {
              const content = readFileSync(filePath, 'utf-8');
              const afterHash = params.blobs.store(content);
              handle.recordMutation({
                filePath: relPath,
                beforeHash,
                afterHash,
                mutationType: beforeHash ? 'write' : 'create',
              });
            } catch { /* file may not exist after write */ }
          }
        } else if (toolName === 'Read') {
          const filePath = toolInput.file_path as string;
          if (filePath) {
            const relPath = relative(params.repoPath, filePath);
            const responseStr = typeof toolResponse === 'string' ? toolResponse : JSON.stringify(toolResponse);
            const contentHash = params.blobs.store(responseStr);
            let sourceBlobHash: string | undefined;
            try {
              const fullContent = readFileSync(filePath, 'utf-8');
              sourceBlobHash = params.blobs.store(fullContent);
            } catch { /* file may not be readable */ }
            handle.recordRead({
              readType: 'file',
              filePath: relPath,
              contentHash,
              sourceBlobHash,
              startLine: toolInput.offset as number | undefined,
              endLine: toolInput.limit ? ((toolInput.offset as number ?? 0) + (toolInput.limit as number)) : undefined,
            });
          }
        } else if (toolName === 'Grep') {
          const responseStr = typeof toolResponse === 'string' ? toolResponse : JSON.stringify(toolResponse);
          const contentHash = params.blobs.store(responseStr);
          handle.recordRead({
            readType: 'grep_match',
            contentHash,
            metadata: { pattern: toolInput.pattern },
          });
        } else if (toolName === 'Glob') {
          const responseStr = typeof toolResponse === 'string' ? toolResponse : JSON.stringify(toolResponse);
          const contentHash = params.blobs.store(responseStr);
          handle.recordRead({
            readType: 'glob_result',
            contentHash,
            metadata: { pattern: toolInput.pattern },
          });
        } else if (toolName === 'Bash') {
          if (preState?.mtimeSnapshot) {
            for (const [relPath, oldMtime] of preState.mtimeSnapshot) {
              try {
                const fullPath = join(params.repoPath, relPath);
                const stat = statSync(fullPath);
                if (stat.mtimeMs !== oldMtime) {
                  const content = readFileSync(fullPath, 'utf-8');
                  const afterHash = params.blobs.store(content);
                  const tracked = params.fileTracker.getTrackedFile(relPath, params.gitBranch);
                  handle.recordMutation({
                    filePath: relPath,
                    beforeHash: tracked?.currentHash ?? null,
                    afterHash,
                    mutationType: 'bash',
                    description: 'File changed during Bash execution',
                  });
                }
              } catch { /* file may have been deleted */ }
            }
          }
        }

        const resultStr = typeof toolResponse === 'string' ? toolResponse : JSON.stringify(toolResponse);
        handle.complete(resultStr?.slice(0, 500));
        return {};
      }
    }],
  };

  function recordMessage(msg: SDKMessage): void {
    if (msg.type === 'system' && msg.subtype === 'init') {
      ensureSession(msg.session_id);
    } else if (msg.type === 'assistant' && msg.message) {
      const sid = ensureSession();
      const content = typeof msg.message.content === 'string'
        ? msg.message.content
        : JSON.stringify(msg.message.content);
      const contentFormat = typeof msg.message.content === 'string' ? 'text' : 'json';
      const turn = params.sessionTracker.recordTurn({
        sessionId: sid,
        role: 'assistant',
        content,
        contentFormat,
        turnIndex: turnIndex++,
        tokenCount: msg.message.usage?.output_tokens,
      });
      currentTurnIdBySession.set(sid, turn.id);
    } else if (msg.type === 'user' && msg.message) {
      const sid = ensureSession();
      const content = typeof msg.message.content === 'string'
        ? msg.message.content
        : JSON.stringify(msg.message.content);

      // Detect role: if all blocks are tool_result, use 'tool_result'
      let role = 'user';
      if (Array.isArray(msg.message.content)) {
        const allToolResult = (msg.message.content as Array<Record<string, unknown>>).every(
          (b) => b && typeof b === 'object' && b.type === 'tool_result'
        );
        if (allToolResult) role = 'tool_result';
      }

      const contentFormat = typeof msg.message.content === 'string' ? 'text' : 'json';
      const turn = params.sessionTracker.recordTurn({
        sessionId: sid,
        role,
        content,
        contentFormat,
        turnIndex: turnIndex++,
      });
      currentTurnIdBySession.set(sid, turn.id);
    } else if (msg.type === 'result') {
      sessionEndedCleanly = true;
      const sid = currentSessionId();
      if (sid) {
        params.sessionTracker.endSession(sid);
      }
    }
    // Unknown message types: ignore (forward-compatible)
  }

  function close(): void {
    while (sessionStack.length > 0) {
      const id = sessionStack.pop()!;
      try {
        const session = params.sessionTracker.getSession(id);
        if (session && !session.endedAt) {
          params.sessionTracker.endSession(id);
        }
      } catch { /* session may already be closed */ }
    }
  }

  return {
    sdkHooks,
    recordMessage,
    getSessionId: () => currentSessionId(),
    getSessionStack: () => [...sessionStack],
    close,
  };
}
