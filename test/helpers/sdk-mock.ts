import type { SDKMessage } from '../../src/hooks/agents-sdk.js';

export function createSystemInitMessage(sessionId: string): SDKMessage {
  return { type: 'system', subtype: 'init', session_id: sessionId };
}

export function createAssistantMessage(
  content: string | unknown[],
): SDKMessage {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content,
      usage: { output_tokens: 100 },
    },
  };
}

export function createUserMessage(content: string | unknown[]): SDKMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content,
    },
  };
}

export function createToolResultMessage(
  results: Array<{
    type: 'tool_result';
    tool_use_id: string;
    content: string;
  }>,
): SDKMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: results,
    },
  };
}

export function createResultMessage(opts?: {
  error?: boolean;
  totalCost?: number;
}): SDKMessage {
  return {
    type: 'result',
    subtype: opts?.error ? 'error' : undefined,
    total_cost_usd: opts?.totalCost,
  };
}

export function createBasicConversation(sessionId: string): SDKMessage[] {
  return [
    createSystemInitMessage(sessionId),
    createAssistantMessage('I will help you with that.'),
    createUserMessage('Please read the file.'),
    createAssistantMessage([
      {
        type: 'tool_use',
        id: 'tool1',
        name: 'Read',
        input: { file_path: '/tmp/test.ts' },
      },
    ]),
    createToolResultMessage([
      {
        type: 'tool_result',
        tool_use_id: 'tool1',
        content: 'file contents here',
      },
    ]),
    createAssistantMessage('I have read the file.'),
    createResultMessage(),
  ];
}
