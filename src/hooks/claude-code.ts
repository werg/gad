import { FileTracker } from '../tracking/file-tracker.js';
import { SessionTracker } from '../tracking/session-tracker.js';
import { ToolCallTracker } from '../tracking/tool-call-tracker.js';
import { PlanTracker } from '../tracking/plan-tracker.js';
import { BlobStore } from '../cas/blob-store.js';
import { readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

interface PreState {
  beforeHashes: Map<string, string | null>; // filePath -> hash or null
  mtimeSnapshot?: Map<string, number>; // filePath -> mtime for bash
}

export interface ClaudeCodeHooks {
  userPromptSubmit(prompt: string, timestamp?: string): void;
  preToolUse(toolName: string, toolInput: Record<string, unknown>, toolUseId: string): void;
  postToolUse(toolName: string, toolInput: Record<string, unknown>, toolResponse: unknown, toolUseId: string): void;
}

export function createClaudeCodeHooks(params: {
  fileTracker: FileTracker;
  sessionTracker: SessionTracker;
  toolCallTracker: ToolCallTracker;
  planTracker: PlanTracker;
  blobs: BlobStore;
  repoPath: string;
  sessionId: string;
  gitBranch?: string;
}): ClaudeCodeHooks {
  const preStates = new Map<string, PreState>();
  // Auto-create gad session if needed
  let gadSessionId: string | undefined;
  // Track the most recent user turn so subsequent tool_calls can be linked to it
  let currentTurnId: number | undefined;
  let nextTurnIndex = 0;

  function hydrateTurnState(sessionId: string): void {
    const turns = params.sessionTracker.getTurns(sessionId);
    nextTurnIndex = turns.reduce(
      (max, turn) => Math.max(max, turn.turnIndex + 1),
      0,
    );
    currentTurnId = [...turns].reverse().find((turn) => turn.role === 'user')?.id;
  }

  function ensureSession(): string {
    if (!gadSessionId) {
      const existing = params.sessionTracker.getSession(params.sessionId);
      if (existing) {
        gadSessionId = existing.id;
        hydrateTurnState(existing.id);
      } else {
        const session = params.sessionTracker.createSession({
          id: params.sessionId,
          source: 'claude_code',
          projectPath: params.repoPath,
          gitBranch: params.gitBranch,
        });
        gadSessionId = session.id;
      }
    }
    return gadSessionId;
  }

  return {
    userPromptSubmit(prompt: string, _timestamp?: string) {
      const sessionId = ensureSession();
      const turn = params.sessionTracker.recordTurn({
        sessionId,
        role: 'user',
        content: prompt,
        contentFormat: 'text',
        turnIndex: nextTurnIndex++,
      });
      currentTurnId = turn.id;
    },

    preToolUse(toolName: string, toolInput: Record<string, unknown>, toolUseId: string) {
      const preState: PreState = { beforeHashes: new Map() };

      if (toolName === 'Edit' || toolName === 'Write') {
        const filePath = toolInput.file_path as string;
        if (filePath) {
          try {
            const relPath = relative(params.repoPath, filePath);
            const content = readFileSync(filePath, 'utf-8');
            const hash = params.blobs.hash(content);
            preState.beforeHashes.set(relPath, hash);
          } catch {
            // File doesn't exist yet (Write creating new file)
            const relPath = relative(params.repoPath, filePath);
            preState.beforeHashes.set(relPath, null);
          }
        }
      } else if (toolName === 'Bash') {
        // Snapshot mtimes of all tracked files for comparison
        preState.mtimeSnapshot = new Map();
        try {
          const tracked = params.fileTracker.getTrackedFiles(params.gitBranch);
          for (const tf of tracked) {
            try {
              const fullPath = join(params.repoPath, tf.path);
              const stat = statSync(fullPath);
              preState.mtimeSnapshot.set(tf.path, stat.mtimeMs);
            } catch { /* file might not exist */ }
          }
        } catch { /* no tracked files yet */ }
      }
      // Read/Grep/Glob: no pre-state needed

      preStates.set(toolUseId, preState);
    },

    postToolUse(toolName: string, toolInput: Record<string, unknown>, toolResponse: unknown, toolUseId: string) {
      const sessionId = ensureSession();
      const preState = preStates.get(toolUseId);
      preStates.delete(toolUseId);

      const isMutation = ['Edit', 'Write'].includes(toolName);
      const handle = params.toolCallTracker.beginToolCall({
        sessionId,
        turnId: currentTurnId,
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
            // Snapshot the file
            try {
              params.fileTracker.snapshotFile(relPath, { sessionId });
            } catch { /* may fail, that's ok */ }
            handle.recordMutation({
              filePath: relPath,
              beforeHash,
              afterHash,
              mutationType: 'edit',
              oldString: toolInput.old_string as string,
              newString: toolInput.new_string as string,
            });
          } catch { /* file read failed */ }
        }
      } else if (toolName === 'Write') {
        const filePath = toolInput.file_path as string;
        if (filePath) {
          const relPath = relative(params.repoPath, filePath);
          const beforeHash = preState?.beforeHashes.get(relPath) ?? null;
          try {
            const content = readFileSync(filePath, 'utf-8');
            const afterHash = params.blobs.store(content);
            try {
              params.fileTracker.snapshotFile(relPath, { sessionId });
            } catch { /* may fail */ }
            handle.recordMutation({
              filePath: relPath,
              beforeHash,
              afterHash,
              mutationType: beforeHash ? 'write' : 'create',
            });
          } catch { /* file read failed */ }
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
          } catch { /* file might not exist */ }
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
        // Check for file mutations via mtime comparison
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
            } catch { /* file might have been deleted */ }
          }
        }
      }

      const resultStr = typeof toolResponse === 'string' ? toolResponse : JSON.stringify(toolResponse);
      handle.complete(resultStr.slice(0, 500)); // truncate result summary
    },
  };
}
