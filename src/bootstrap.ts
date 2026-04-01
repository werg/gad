import type { Gad } from './gad.js';
import type { SemanticChunk } from './types.js';

export interface BootstrapOptions {
  /** Model to use (default: claude-haiku-4-5-20251001) */
  model?: string;
  /** Max turns for the agent (default: 15) */
  maxTurns?: number;
  /** Additional files to read beyond auto-detected ones */
  additionalFiles?: string[];
  /** Callback for progress updates */
  onProgress?: (msg: string) => void;
}

export interface BootstrapResult {
  chunks: SemanticChunk[];
  sessionId: string;
  filesAnalyzed: number;
  cost: number;
}

/**
 * Run an agent that reads key project files and bootstraps the semantic graph
 * with goals, constraints, facts, and architectural decisions.
 */
export async function bootstrapSemanticGraph(
  gad: Gad,
  options?: BootstrapOptions,
): Promise<BootstrapResult> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');

  const repoPath = gad.getRepoPath();
  const model = options?.model ?? 'claude-haiku-4-5-20251001';
  const maxTurns = options?.maxTurns ?? 15;
  const progress = options?.onProgress ?? (() => {});

  progress('Starting semantic bootstrap agent...');

  // Build the prompt that instructs the agent to analyze the project
  const prompt = buildBootstrapPrompt(options?.additionalFiles);

  // Run the agent
  const hooks = gad.createAgentHooks();
  const collectedChunks: Array<{
    content: string;
    chunkType: string;
    relatedFiles: string[];
  }> = [];

  let sessionId = '';
  let cost = 0;
  let filesAnalyzed = 0;
  const toolUses: Array<{ id: string; name: string; input: any }> = [];
  const toolResults: Array<{ tool_use_id: string; content: string }> = [];

  for await (const msg of query({
    prompt,
    options: {
      cwd: repoPath,
      maxTurns,
      allowedTools: ['Read', 'Glob', 'Grep'],
      model,
    },
  })) {
    hooks.recordMessage(msg);

    if (msg.type === 'system' && (msg as any).subtype === 'init') {
      sessionId = (msg as any).session_id;
      progress(`Session: ${sessionId}`);
    }

    if (msg.type === 'assistant' && (msg as any).message?.content) {
      for (const block of (msg as any).message.content) {
        if (block.type === 'tool_use') {
          toolUses.push({ id: block.id, name: block.name, input: block.input });
          if (block.name === 'Read') filesAnalyzed++;
        }
        if (block.type === 'text' && block.text) {
          // Parse structured output from the agent's text
          const parsed = parseChunksFromText(block.text);
          collectedChunks.push(...parsed);
        }
      }
    }

    if (msg.type === 'user' && (msg as any).message?.content) {
      const content = (msg as any).message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_result') {
            toolResults.push({
              tool_use_id: block.tool_use_id,
              content: typeof block.content === 'string' ? block.content : JSON.stringify(block.content),
            });
          }
        }
      }
    }

    if (msg.type === 'result') {
      cost = (msg as any).total_cost_usd || 0;
    }
  }

  hooks.close();

  // Record tool calls in gad
  const gadSessionId = hooks.getSessionId() ?? sessionId;
  for (const tu of toolUses) {
    const result = toolResults.find(tr => tr.tool_use_id === tu.id);
    const handle = gad.beginToolCall({
      sessionId: gadSessionId,
      toolName: tu.name,
      parameters: tu.input,
    });

    if (tu.name === 'Read' && result) {
      const contentHash = gad.blobs.store(result.content);
      handle.recordRead({
        readType: 'file',
        filePath: tu.input.file_path,
        contentHash,
      });
    } else if ((tu.name === 'Glob' || tu.name === 'Grep') && result) {
      const contentHash = gad.blobs.store(result.content);
      handle.recordRead({
        readType: tu.name === 'Glob' ? 'glob_result' : 'grep_match',
        contentHash,
      });
    }

    handle.complete(result?.content?.slice(0, 500));
  }

  progress(`Agent finished. Processing ${collectedChunks.length} chunks...`);

  // Create semantic chunks in gad
  const createdChunks: SemanticChunk[] = [];

  for (const chunk of collectedChunks) {
    const created = gad.createChunk({
      content: chunk.content,
      chunkType: chunk.chunkType,
      attribution: 'agent',
      sourceSessionId: gadSessionId,
    });

    // Relate to file content hashes
    for (const filePath of chunk.relatedFiles) {
      const tracked = gad.getTrackedFile(filePath);
      if (tracked?.currentHash) {
        gad.relateChunk(created.contentHash, 'blob', tracked.currentHash);
      }
    }

    createdChunks.push(created);
  }

  progress(`Created ${createdChunks.length} semantic chunks.`);

  return {
    chunks: createdChunks,
    sessionId: gadSessionId,
    filesAnalyzed,
    cost,
  };
}

function buildBootstrapPrompt(additionalFiles?: string[]): string {
  const extraFileInstructions = additionalFiles?.length
    ? `\nAlso read these specific files: ${additionalFiles.join(', ')}`
    : '';

  return `You are analyzing a software project to extract its key goals, constraints, architectural decisions, and facts.

Your task:
1. Use Glob to discover the project structure (find key config files, source directories)
2. Read the most important files: README, package.json (or equivalent), main config files, CLAUDE.md if it exists
3. Read 2-3 key source files to understand the architecture
${extraFileInstructions}

After reading, output a structured analysis using EXACTLY this format. Each chunk must be on its own line, starting with a tag:

[GOAL] <description of a project goal>
[CONSTRAINT] <description of a constraint or requirement>
[FACT] <description of an architectural or technical fact>
[DECISION] <description of a design decision and its rationale>
[RISK] <description of a potential risk or concern>

For each chunk, on the NEXT line, list the related files:
FILES: <comma-separated list of file paths>

Example:
[GOAL] Provide a REST API for user management with CRUD operations
FILES: src/routes/users.ts, src/models/user.ts

[CONSTRAINT] All database queries must use parameterized statements to prevent SQL injection
FILES: src/db/queries.ts

[FACT] The project uses TypeScript with strict mode, targeting ES2022
FILES: tsconfig.json, package.json

Output 10-20 chunks covering the most important aspects of the project. Be specific and reference actual code/config you read.`;
}

/** Exported for testing */
export function parseChunksFromText(text: string): Array<{
  content: string;
  chunkType: string;
  relatedFiles: string[];
}> {
  const chunks: Array<{ content: string; chunkType: string; relatedFiles: string[] }> = [];
  const lines = text.split('\n');

  const tagMap: Record<string, string> = {
    'GOAL': 'goal',
    'CONSTRAINT': 'constraint',
    'FACT': 'fact',
    'DECISION': 'decision',
    'RISK': 'risk',
    'ASSUMPTION': 'assumption',
    'QUESTION': 'question',
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    // Match [TAG] content
    const match = line.match(/^\[([A-Z]+)\]\s*(.+)/);
    if (match) {
      const tag = match[1];
      const content = match[2].trim();
      const chunkType = tagMap[tag];
      if (!chunkType) continue;

      // Look for FILES: on next line
      let relatedFiles: string[] = [];
      if (i + 1 < lines.length) {
        const nextLine = lines[i + 1].trim();
        const filesMatch = nextLine.match(/^FILES?:\s*(.+)/i);
        if (filesMatch) {
          relatedFiles = filesMatch[1].split(',').map(f => f.trim()).filter(Boolean);
          i++; // skip the FILES line
        }
      }

      chunks.push({ content, chunkType, relatedFiles });
    }
  }

  return chunks;
}
