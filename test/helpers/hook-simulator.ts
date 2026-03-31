export interface HookInput {
  hook_event_name: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_response?: unknown;
  session_id: string;
  cwd: string;
}

export function createPreToolUsePayload(params: {
  toolName: string;
  toolInput: Record<string, unknown>;
  sessionId?: string;
  cwd?: string;
}): HookInput {
  return {
    hook_event_name: 'PreToolUse',
    tool_name: params.toolName,
    tool_input: params.toolInput,
    session_id: params.sessionId ?? 'test-session',
    cwd: params.cwd ?? '/tmp/test',
  };
}

export function createPostToolUsePayload(params: {
  toolName: string;
  toolInput: Record<string, unknown>;
  toolResponse?: unknown;
  sessionId?: string;
  cwd?: string;
}): HookInput {
  return {
    hook_event_name: 'PostToolUse',
    tool_name: params.toolName,
    tool_input: params.toolInput,
    tool_response: params.toolResponse,
    session_id: params.sessionId ?? 'test-session',
    cwd: params.cwd ?? '/tmp/test',
  };
}
