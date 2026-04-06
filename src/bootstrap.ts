import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Gad } from './gad.js';
import type { SemanticChunk } from './types.js';
import { getGadRepoRoot } from './setup.js';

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
  config: Record<string, any> | null;
}

/**
 * Run an agent that reads key project files and bootstraps the semantic graph
 * with goals, constraints, facts, and architectural decisions.
 * Also produces a project-specific configuration block.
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

  let fullText = '';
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
          fullText += block.text + '\n';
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

  // Parse config from first pass, or run a second focused pass for config
  let config = parseConfigFromText(fullText);
  if (!config) {
    progress('Running config extraction pass...');
    const configResult = await runConfigExtraction(query, repoPath, model, fullText);
    config = configResult.config;
    cost += configResult.cost;
  }

  if (config) {
    progress('Applying project-specific configuration...');
    applyBootstrapConfig(gad, config, repoPath);
    progress('Project configuration applied.');
  } else {
    progress('Could not extract project config — using defaults.');
  }

  return {
    chunks: createdChunks,
    sessionId: gadSessionId,
    filesAnalyzed,
    cost,
    config,
  };
}

/**
 * Second pass: focused config extraction. Uses the chunks and file reads from
 * the first pass as context, asks only for the CONFIG JSON block.
 */
async function runConfigExtraction(
  query: any,
  repoPath: string,
  model: string,
  firstPassOutput: string,
): Promise<{ config: Record<string, any> | null; cost: number }> {
  // Summarize what was found in the first pass
  const chunkSummary = firstPassOutput
    .split('\n')
    .filter(l => l.match(/^\[(GOAL|CONSTRAINT|FACT|DECISION|RISK)\]/))
    .slice(0, 15)
    .join('\n');

  const prompt = `You already analyzed this project and found these facts:
${chunkSummary}

Now use Glob and Read to check CI config, linter config, test config, and any build files. Then output a JSON configuration for this specific project inside a code fence.

The JSON must have these fields, filled in with specifics from THIS project (not generic advice):

\`\`\`json
{
  "projectType": "e.g. typescript-library",
  "primaryLanguages": ["typescript"],
  "ignorePatterns": ["dist/**", "coverage/**"],
  "planDirectories": [".claude/plans"],
  "gitHistoryDepth": 50,
  "claudeInstructions": [
    "Specific instruction referencing an actual file or tool in this project"
  ],
  "reviewCriteria": [
    "Specific review criterion based on actual project conventions"
  ],
  "preEditChecks": [
    "Specific pre-edit check referencing actual project structure"
  ]
}
\`\`\`

Output ONLY the JSON code fence after reading the files. Be specific — reference actual files.`;

  let configText = '';
  let cost = 0;

  try {
    for await (const msg of query({
      prompt,
      options: {
        cwd: repoPath,
        maxTurns: 10,
        allowedTools: ['Read', 'Glob', 'Grep', 'Bash'],
        model,
      },
    })) {
      if (msg.type === 'assistant' && (msg as any).message?.content) {
        for (const block of (msg as any).message.content) {
          if (block.type === 'text' && block.text) {
            configText += block.text + '\n';
          }
        }
      }
      if (msg.type === 'result') {
        cost = (msg as any).total_cost_usd || 0;
      }
    }
  } catch {
    // Config extraction is best-effort
  }

  return { config: parseConfigFromText(configText), cost };
}

function buildBootstrapPrompt(additionalFiles?: string[]): string {
  return `You are analyzing a software project to extract its key goals, constraints, architectural decisions, and facts.

Your task:
1. Use Glob to discover the project structure
2. Read the most important files:
   - README, package.json / pyproject.toml / Cargo.toml / go.mod (whichever exists)
   - CI/CD config (.github/workflows/*.yml, .gitlab-ci.yml, Jenkinsfile, etc.)
   - Linter/formatter config (.eslintrc, ruff.toml, .prettierrc, etc.)
   - Test config (vitest.config, jest.config, pytest.ini, etc.)
   - CLAUDE.md if it exists
   - Any docs/ADR/architecture documents
3. Read 2-3 key source files to understand the code architecture
${additionalFiles?.length ? `4. Also read: ${additionalFiles.join(', ')}` : ''}

After reading, output knowledge chunks using EXACTLY this format (one per line):

[GOAL] description
FILES: file1, file2

[CONSTRAINT] description
FILES: file1, file2

[FACT] description
FILES: file1

[DECISION] description and rationale
FILES: file1

[RISK] description
FILES: file1

Types: GOAL, CONSTRAINT, FACT, DECISION, RISK, ASSUMPTION

Produce 10-20 chunks. Be specific — reference actual code, configs, and patterns you read. Each chunk on its own line, FILES on the next line.`;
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

/** Parse a JSON config block from agent output. Tries multiple formats. Exported for testing. */
export function parseConfigFromText(text: string): Record<string, any> | null {
  // Try [CONFIG] tag format
  const tagMatch = text.match(/\[CONFIG\]\s*\n(\{[\s\S]*?\n\})/);
  if (tagMatch) {
    try { return JSON.parse(tagMatch[1]); } catch {}
  }

  // Try ```json code fence
  const fenceMatch = text.match(/```json\s*\n(\{[\s\S]*?\})\s*\n```/);
  if (fenceMatch) {
    try { return JSON.parse(fenceMatch[1]); } catch {}
  }

  // Try bare ``` code fence
  const bareFenceMatch = text.match(/```\s*\n(\{[\s\S]*?\})\s*\n```/);
  if (bareFenceMatch) {
    try { return JSON.parse(bareFenceMatch[1]); } catch {}
  }

  // Try finding any JSON object with projectType key
  const jsonMatch = text.match(/(\{[^{}]*"projectType"[\s\S]*?\n\})/);
  if (jsonMatch) {
    try { return JSON.parse(jsonMatch[1]); } catch {}
  }

  return null;
}

/** Apply the bootstrap config to the project: update CLAUDE.md and gad config. */
export function applyBootstrapConfig(
  gad: Gad,
  config: Record<string, any>,
  projectPath: string,
): void {
  // 1. Update .claude/CLAUDE.md with project-specific instructions
  const claudeDir = join(projectPath, '.claude');
  const claudeMdPath = join(claudeDir, 'CLAUDE.md');

  let content = existsSync(claudeMdPath) ? readFileSync(claudeMdPath, 'utf-8') : '';

  // Remove any existing gad section (between ## gad markers)
  content = content.replace(/## gad -- File Modification Tracking[\s\S]*?(?=\n## |\n*$)/, '').trim();

  // Build project-specific section
  const gadSection = buildProjectSpecificClaudeMd(config);
  content = content ? `${content}\n\n${gadSection}` : gadSection;

  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(claudeMdPath, content);

  // 2. Update gad config with discovered ignore patterns
  if (config.ignorePatterns) {
    const gadConfigPath = join(projectPath, '.gad', 'config.json');
    if (existsSync(gadConfigPath)) {
      const gadConfig = JSON.parse(readFileSync(gadConfigPath, 'utf-8'));
      const existingIgnores = new Set(gadConfig.ignorePatterns || []);
      for (const pattern of config.ignorePatterns) {
        existingIgnores.add(pattern);
      }
      gadConfig.ignorePatterns = [...existingIgnores];
      if (config.planDirectories) {
        gadConfig.planDirectories = config.planDirectories;
      }
      writeFileSync(gadConfigPath, JSON.stringify(gadConfig, null, 2));
    }
  }
}

/** Build the project-specific gad section for CLAUDE.md. Exported for testing. */
export function buildProjectSpecificClaudeMd(config: Record<string, any>): string {
  let md = `## gad -- File Modification Tracking

This project uses gad to track all agentic file modifications in \`.gad/gad.db\` (SQLite).
All tool calls, reads, mutations, sessions, and semantic context are recorded automatically.
`;

  // Project-specific pre-edit checks
  if (config.preEditChecks?.length) {
    md += `\n### Before modifying code\n\n`;
    for (const check of config.preEditChecks) {
      md += `- ${check}\n`;
    }
  }

  // Project-specific instructions
  if (config.claudeInstructions?.length) {
    md += `\n### Project-specific rules\n\n`;
    for (const instruction of config.claudeInstructions) {
      md += `- ${instruction}\n`;
    }
  }

  // Review criteria
  if (config.reviewCriteria?.length) {
    md += `\n### Review criteria\n\n`;
    md += `When reviewing changes in this project, check:\n`;
    for (const criterion of config.reviewCriteria) {
      md += `- ${criterion}\n`;
    }
  }

  // Planning guidance
  md += `
### When planning changes

Before implementing non-trivial changes, check gad for constraints and context.
At minimum, run this for each file you intend to modify:

\`\`\`bash
# Active constraints on this file (MUST be respected)
sqlite3 -header -column .gad/gad.db "
SELECT sc.chunk_type, sc.content
FROM semantic_chunks sc
JOIN semantic_relations sr ON sc.content_hash = sr.chunk_hash
WHERE sc.chunk_type = 'constraint'
  AND sc.content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
  AND sr.target_hash IN (SELECT content_hash FROM file_versions WHERE path = 'PATH');"
\`\`\`

If any constraints exist, verify your planned changes respect them.

For comprehensive planning, use \`/plan-review file1.ts file2.ts\` (if the
gad plugin is installed) or follow the iterative expansion method: check
mutation history → check reads/assumptions → check semantic chunks → check
coupled files.

### When reviewing changes

After a group of changes, verify they are correct and complete:

\`\`\`bash
# What was changed in the most recent session?
sqlite3 -header -column .gad/gad.db "
SELECT tcm.file_path, tcm.mutation_type, tc.tool_name, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tc.session_id = (SELECT id FROM sessions ORDER BY started_at DESC LIMIT 1)
ORDER BY tc.id;"

# Were there blind edits (mutations with no prior reads)?
sqlite3 -header -column .gad/gad.db "
SELECT tc.id, tcm.file_path, tcm.mutation_type,
  (SELECT COUNT(*) FROM tool_call_reads tcr
   JOIN tool_calls tr ON tcr.tool_call_id = tr.id
   WHERE tr.session_id = tc.session_id AND tr.id < tc.id) AS reads_before
FROM tool_calls tc
JOIN tool_call_mutations tcm ON tc.id = tcm.tool_call_id
WHERE tc.session_id = (SELECT id FROM sessions ORDER BY started_at DESC LIMIT 1);"
\`\`\`

For comprehensive review, use \`/gad-review\` (if the gad plugin is installed).

### Quick reference

\`\`\`bash
# Tracked files
sqlite3 .gad/gad.db "SELECT path, current_hash FROM tracked_files ORDER BY path;"

# Recent sessions
sqlite3 .gad/gad.db "SELECT id, source, started_at FROM sessions ORDER BY started_at DESC LIMIT 5;"

# Mutations to a file
sqlite3 -header -column .gad/gad.db "
SELECT tcm.mutation_type, tcm.old_string, tcm.new_string, tc.started_at
FROM tool_call_mutations tcm
JOIN tool_calls tc ON tcm.tool_call_id = tc.id
WHERE tcm.file_path = 'PATH' ORDER BY tc.started_at DESC LIMIT 5;"

# Active semantic chunks (goals, constraints, facts, decisions)
sqlite3 .gad/gad.db "SELECT chunk_type, content FROM semantic_chunks
WHERE content_hash NOT IN (SELECT old_hash FROM semantic_supersedence)
ORDER BY chunk_type;"

# File version history
sqlite3 .gad/gad.db "SELECT content_hash, git_commit, recorded_at
FROM file_versions WHERE path = 'PATH' ORDER BY recorded_at DESC LIMIT 10;"
\`\`\`
`;

  // Plugin reference
  md += `
### Plugin

Install the gad plugin (\`/plugin marketplace add ${getGadRepoRoot()}\` then \`/plugin install gad\`) for:
- \`/gad-review [session|files]\` -- review changes against constraints and goals
- \`/plan-review [files|description]\` -- build a constraint map before implementing
- \`/gad-status\` -- tracking summary
- \`/gad-history <file>\` -- version history
- \`/gad-context <file>\` -- what was read before changes
`;

  return md;
}
