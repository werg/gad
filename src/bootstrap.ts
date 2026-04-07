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

export function groundSignpostEvidence(
  gad: Gad,
  params: {
    chunkHash: string;
    sourceSessionId: string;
    evidence: string[];
  },
): void {
  const validTurnIds = new Set(
    gad.sessions.getTurns(params.sourceSessionId).map((turn) => turn.id),
  );

  for (const ref of params.evidence) {
    const classified = classifyEvidence(ref);
    if (classified.kind === 'file') {
      const tracked = gad.getTrackedFile(classified.path);
      if (tracked?.currentHash) {
        gad.relateChunk(params.chunkHash, 'blob', tracked.currentHash);
      }
      continue;
    }

    if (classified.kind === 'turn' && validTurnIds.has(classified.turnId)) {
      gad.addChunkMention({
        chunkHash: params.chunkHash,
        attribution: 'grounding',
        sourceSessionId: params.sourceSessionId,
        sourceTurnId: classified.turnId,
      });
    }
  }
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
  const collectedSignposts: ParsedSignpost[] = [];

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
          // Parse topical signposts from the agent's text
          const parsed = parseSignpostsFromText(block.text);
          collectedSignposts.push(...parsed);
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

  progress(`Agent finished. Processing ${collectedSignposts.length} signposts...`);

  // Create a topical-signpost chunk for each parsed signpost. The TOPIC line
  // becomes both content and topic_label. Evidence references are translated
  // into blob relations (for files) or grounding mentions (for turns).
  // Unknown / invalid references are silently dropped.
  const createdChunks: SemanticChunk[] = [];

  for (const signpost of collectedSignposts) {
    const created = gad.createChunk({
      content: signpost.topic,
      topicLabel: signpost.topic,
      attribution: 'agent',
      sourceSessionId: gadSessionId,
    });

    groundSignpostEvidence(gad, {
      chunkHash: created.contentHash,
      sourceSessionId: gadSessionId,
      evidence: signpost.evidence,
    });

    createdChunks.push(created);
  }

  progress(`Created ${createdChunks.length} topical signposts.`);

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
  // Summarize what was found in the first pass. Pull the TOPIC lines out of
  // the agent's first-pass output (the signposts) and pass them as context.
  const chunkSummary = firstPassOutput
    .split('\n')
    .filter((l) => /^TOPIC:/i.test(l.trim()))
    .slice(0, 20)
    .join('\n');

  const prompt = `You already analyzed this project and produced these topical signposts:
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
  return `You are analyzing a software project to produce **topical signposts** —
short summaries of what the project is *about*, with explicit citations to the
evidence (files, code regions, conversation turns) that support each topic.

You are NOT producing normative claims like "this code must do X" or "this is
the correct approach". You are producing a navigable index over the project so
that an agent walking the graph later can quickly find the evidence for a
given topic. Think table-of-contents, not requirements doc.

Your task:
1. Use Glob to discover the project structure
2. Read the most important files:
   - README, package.json / pyproject.toml / Cargo.toml / go.mod (whichever exists)
   - CI/CD config (.github/workflows/*.yml, .gitlab-ci.yml, Jenkinsfile, etc.)
   - Linter/formatter config (.eslintrc, ruff.toml, .prettierrc, etc.)
   - Test config (vitest.config, jest.config, pytest.ini, etc.)
   - CLAUDE.md if it exists
   - Any docs/ADR/architecture documents
3. Read whichever source files you need to understand the architecture
${additionalFiles?.length ? `4. Also read: ${additionalFiles.join(', ')}` : ''}

After reading, emit signposts using EXACTLY this format. Each signpost is two
lines: a TOPIC line followed by an EVIDENCE line. Signposts are separated by
blank lines.

TOPIC: <one-sentence description of what this region of the project is about>
EVIDENCE: <comma-separated list of files / regions / turn references>

Examples:

TOPIC: SQL parameterization across the database layer
EVIDENCE: src/db/queries.ts, src/db/database.ts:40-90

TOPIC: Custom test runner with parallel projects
EVIDENCE: vitest.config.ts, vitest.workspace.ts, test/helpers/test-gad.ts

TOPIC: ONNX model loading via dynamic import for optional peer dep
EVIDENCE: src/semantic/embeddings.ts:160-200

Evidence formats:
  - file path:           src/foo.ts
  - file with range:     src/foo.ts:12-45
  - turn reference:      turn:42                    (turn id, in scope of session)

**Do not use any other format.** No markdown headings, no bullet lists, no
numbered lists, no [TAG] prefixes. Just TOPIC / EVIDENCE pairs.

**Do not aim for any particular number of signposts.** If the project has 5
real topics, produce 5. If it has 50, produce 50. Don't pad. Don't omit.

Be specific. Cite actual file paths and (where useful) line ranges. A signpost
that says "TOPIC: code quality" with no specific evidence is useless; one that
says "TOPIC: parameterized SQL on the user query path" with two file:range
citations is valuable.`;
}

export interface ParsedSignpost {
  /** The TOPIC line content (one-sentence summary). Stored as both the chunk's
   * `content` and `topic_label` by the bootstrap orchestrator. */
  topic: string;
  /** Raw evidence references from the EVIDENCE line. Each entry is one of:
   *  - bare file path:      "src/foo.ts"
   *  - file with range:     "src/foo.ts:12-45"
   *  - turn reference:      "turn:42"
   * The orchestrator interprets these into relations and mentions. */
  evidence: string[];
}

/**
 * Parse signposts from agent output. Format: TOPIC + EVIDENCE pairs separated
 * by blank lines. Lines that don't match are silently ignored — agents
 * sometimes include preamble or commentary. Exported for testing.
 */
export function parseSignpostsFromText(text: string): ParsedSignpost[] {
  const signposts: ParsedSignpost[] = [];
  const lines = text.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const topicMatch = line.match(/^TOPIC:\s*(.+)$/i);
    if (!topicMatch) continue;

    const topic = topicMatch[1].trim();
    if (!topic) continue;

    // Look for EVIDENCE on the next non-empty line. Skip blank lines so the
    // agent has some flexibility, but only one non-blank line is consulted.
    let evidence: string[] = [];
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    if (j < lines.length) {
      const evidenceMatch = lines[j].trim().match(/^EVIDENCE:\s*(.+)$/i);
      if (evidenceMatch) {
        evidence = evidenceMatch[1]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        i = j; // advance past the EVIDENCE line
      }
    }

    signposts.push({ topic, evidence });
  }

  return signposts;
}

/** Classify an evidence reference. */
export function classifyEvidence(
  ref: string,
):
  | { kind: 'file'; path: string; startLine?: number; endLine?: number }
  | { kind: 'turn'; turnId: number }
  | { kind: 'unknown'; raw: string } {
  const trimmed = ref.trim();
  if (!trimmed) return { kind: 'unknown', raw: ref };

  // turn:42
  const turnMatch = trimmed.match(/^turn:(\d+)$/i);
  if (turnMatch) {
    return { kind: 'turn', turnId: Number.parseInt(turnMatch[1], 10) };
  }

  // src/foo.ts:12-45 or src/foo.ts:12 or src/foo.ts
  const fileWithRange = trimmed.match(/^(.+?):(\d+)-(\d+)$/);
  if (fileWithRange) {
    return {
      kind: 'file',
      path: fileWithRange[1],
      startLine: Number.parseInt(fileWithRange[2], 10),
      endLine: Number.parseInt(fileWithRange[3], 10),
    };
  }
  const fileWithLine = trimmed.match(/^(.+?):(\d+)$/);
  if (fileWithLine) {
    return {
      kind: 'file',
      path: fileWithLine[1],
      startLine: Number.parseInt(fileWithLine[2], 10),
    };
  }

  // Anything else: treat as a bare file path. Reject obvious non-paths
  // (those containing spaces with no slash) as unknown.
  if (/\s/.test(trimmed) && !trimmed.includes('/') && !trimmed.includes('\\')) {
    return { kind: 'unknown', raw: ref };
  }
  return { kind: 'file', path: trimmed };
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

/** Apply the bootstrap config to the project: append project-specific
 * CLAUDE.md instructions and update gad config. Additive — never touches
 * the main `## gad -- File Modification Tracking` section, which is owned
 * by `setup.ts`. */
export function applyBootstrapConfig(
  gad: Gad,
  config: Record<string, any>,
  projectPath: string,
): void {
  // 1. Append/update the project-specific CLAUDE.md section. Idempotent:
  //    repeated runs with the same config produce byte-identical output.
  const claudeDir = join(projectPath, '.claude');
  const claudeMdPath = join(claudeDir, 'CLAUDE.md');

  const existing = existsSync(claudeMdPath) ? readFileSync(claudeMdPath, 'utf-8') : '';
  const projectSection = buildProjectSpecificClaudeMd(config).trimEnd();

  // Match the heading and consume up to the next `## ` heading or EOF.
  const projectSectionRegex = /## gad -- Project-specific instructions[\s\S]*?(?=\n## |$)/;

  let newContent: string;
  if (projectSectionRegex.test(existing)) {
    newContent = existing.replace(projectSectionRegex, projectSection).trimEnd();
  } else if (existing.trim()) {
    newContent = `${existing.trimEnd()}\n\n${projectSection}`;
  } else {
    newContent = projectSection;
  }

  if (newContent !== existing) {
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(claudeMdPath, newContent);
  }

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

/** Build the project-specific gad section for CLAUDE.md. Additive — only
 * contains the bits the bootstrap agent discovered (preEditChecks,
 * claudeInstructions, reviewCriteria). The main gad-tracking section is
 * owned by `setup.ts:getGadClaudeMdSection()` and never touched here.
 * Exported for testing. */
export function buildProjectSpecificClaudeMd(config: Record<string, any>): string {
  let md = `## gad -- Project-specific instructions

Auto-generated by \`gad bootstrap\`. The main \`## gad -- File Modification
Tracking\` section above (or in another loaded CLAUDE.md) covers the tracking
model and walking primitives.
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

  return md;
}
