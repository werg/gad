import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Gad } from '../../src/gad.js';
import {
  parseSignpostsFromText,
  classifyEvidence,
  parseConfigFromText,
  buildProjectSpecificClaudeMd,
  applyBootstrapConfig,
  groundSignpostEvidence,
} from '../../src/bootstrap.js';

describe('parseSignpostsFromText', () => {
  it('should parse TOPIC + EVIDENCE pairs', () => {
    const text = `Here is the analysis:

TOPIC: SQL parameterization across the database layer
EVIDENCE: src/db/queries.ts, src/db/database.ts:40-90

TOPIC: Custom test runner with parallel projects
EVIDENCE: vitest.config.ts, vitest.workspace.ts, test/helpers/test-gad.ts`;

    const signposts = parseSignpostsFromText(text);
    expect(signposts).toHaveLength(2);

    expect(signposts[0].topic).toBe('SQL parameterization across the database layer');
    expect(signposts[0].evidence).toEqual(['src/db/queries.ts', 'src/db/database.ts:40-90']);

    expect(signposts[1].topic).toBe('Custom test runner with parallel projects');
    expect(signposts[1].evidence).toEqual([
      'vitest.config.ts',
      'vitest.workspace.ts',
      'test/helpers/test-gad.ts',
    ]);
  });

  it('should handle signposts without EVIDENCE lines', () => {
    const text = `TOPIC: Project has no tests yet
TOPIC: Single-file CLI architecture`;

    const signposts = parseSignpostsFromText(text);
    expect(signposts).toHaveLength(2);
    expect(signposts[0].topic).toBe('Project has no tests yet');
    expect(signposts[0].evidence).toEqual([]);
    expect(signposts[1].topic).toBe('Single-file CLI architecture');
    expect(signposts[1].evidence).toEqual([]);
  });

  it('should ignore agent preamble and commentary between signposts', () => {
    const text = `I read the following files and discovered several topics.

TOPIC: Entry point and CLI wiring
EVIDENCE: src/cli.ts

Here's another topic I noticed while reading:

TOPIC: Tree-sitter parser integration
EVIDENCE: src/parsing/parser.ts, src/parsing/languages.ts`;

    const signposts = parseSignpostsFromText(text);
    expect(signposts).toHaveLength(2);
    expect(signposts[0].topic).toBe('Entry point and CLI wiring');
    expect(signposts[1].topic).toBe('Tree-sitter parser integration');
  });

  it('should accept case-insensitive TOPIC / EVIDENCE labels', () => {
    const text = `topic: A topic
evidence: foo.ts

Topic: Another topic
Evidence: bar.ts`;

    const signposts = parseSignpostsFromText(text);
    expect(signposts).toHaveLength(2);
    expect(signposts[0].evidence).toEqual(['foo.ts']);
    expect(signposts[1].evidence).toEqual(['bar.ts']);
  });

  it('should return an empty array on empty input', () => {
    expect(parseSignpostsFromText('')).toEqual([]);
  });

  it('should return an empty array on text with no TOPIC lines', () => {
    expect(
      parseSignpostsFromText('Just some prose with no signposts.\nNothing tagged.'),
    ).toEqual([]);
  });

  it('should skip TOPIC lines with empty bodies', () => {
    const text = `TOPIC:
EVIDENCE: src/foo.ts

TOPIC: A valid topic
EVIDENCE: src/bar.ts`;
    const signposts = parseSignpostsFromText(text);
    expect(signposts).toHaveLength(1);
    expect(signposts[0].topic).toBe('A valid topic');
  });

  it('should allow blank lines between TOPIC and EVIDENCE', () => {
    const text = `TOPIC: Architecture overview

EVIDENCE: README.md, DESIGN.md`;
    const signposts = parseSignpostsFromText(text);
    expect(signposts).toHaveLength(1);
    expect(signposts[0].evidence).toEqual(['README.md', 'DESIGN.md']);
  });

  it('should not carry evidence across signposts', () => {
    const text = `TOPIC: First
EVIDENCE: one.ts

TOPIC: Second`;
    const signposts = parseSignpostsFromText(text);
    expect(signposts).toHaveLength(2);
    expect(signposts[0].evidence).toEqual(['one.ts']);
    expect(signposts[1].evidence).toEqual([]);
  });
});

describe('classifyEvidence', () => {
  it('classifies a bare file path', () => {
    const r = classifyEvidence('src/foo.ts');
    expect(r.kind).toBe('file');
    if (r.kind === 'file') {
      expect(r.path).toBe('src/foo.ts');
      expect(r.startLine).toBeUndefined();
      expect(r.endLine).toBeUndefined();
    }
  });

  it('classifies a file with a line range', () => {
    const r = classifyEvidence('src/foo.ts:12-45');
    expect(r.kind).toBe('file');
    if (r.kind === 'file') {
      expect(r.path).toBe('src/foo.ts');
      expect(r.startLine).toBe(12);
      expect(r.endLine).toBe(45);
    }
  });

  it('classifies a file with a single line number', () => {
    const r = classifyEvidence('src/foo.ts:42');
    expect(r.kind).toBe('file');
    if (r.kind === 'file') {
      expect(r.path).toBe('src/foo.ts');
      expect(r.startLine).toBe(42);
      expect(r.endLine).toBeUndefined();
    }
  });

  it('classifies a turn reference', () => {
    const r = classifyEvidence('turn:42');
    expect(r.kind).toBe('turn');
    if (r.kind === 'turn') {
      expect(r.turnId).toBe(42);
    }
  });

  it('classifies a nested path', () => {
    const r = classifyEvidence('test/integration/foo-bar.test.ts');
    expect(r.kind).toBe('file');
    if (r.kind === 'file') {
      expect(r.path).toBe('test/integration/foo-bar.test.ts');
    }
  });

  it('returns unknown for obvious non-paths', () => {
    // A string with spaces and no slash is treated as unknown.
    const r = classifyEvidence('this is not a path');
    expect(r.kind).toBe('unknown');
  });

  it('returns unknown for empty input', () => {
    expect(classifyEvidence('').kind).toBe('unknown');
    expect(classifyEvidence('   ').kind).toBe('unknown');
  });
});

describe('groundSignpostEvidence', () => {
  let tmpDir: string;
  let gad: Gad;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-bootstrap-grounding-'));
    writeFileSync(join(tmpDir, 'README.md'), '# Test repo\n');
    gad = Gad.init(tmpDir, { snapshotBaseline: false });
    gad.snapshotFile('README.md');
  });

  afterEach(() => {
    gad.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('grounds signposts to cited turns in the bootstrap session', () => {
    const session = gad.createSession({
      id: 'bootstrap-session',
      source: 'test',
    });
    const firstTurn = gad.recordTurn({
      sessionId: session.id,
      role: 'user',
      content: 'Track user-grounded signposts.',
      turnIndex: 0,
    });
    gad.recordTurn({
      sessionId: session.id,
      role: 'assistant',
      content: 'I will analyze the repo.',
      turnIndex: 1,
    });

    const chunk = gad.createChunk({
      content: 'README-driven project overview',
      topicLabel: 'README-driven project overview',
      attribution: 'agent',
      sourceSessionId: session.id,
    });

    groundSignpostEvidence(gad, {
      chunkHash: chunk.contentHash,
      sourceSessionId: session.id,
      evidence: ['README.md', `turn:${firstTurn.id}`, 'turn:999999', 'not a path'],
    });

    const relations = gad.getRelationsFor(chunk.contentHash);
    expect(relations).toHaveLength(1);
    expect(relations[0].targetType).toBe('blob');
    expect(relations[0].targetHash).toBe(gad.getTrackedFile('README.md')!.currentHash);

    const mentions = gad.getChunkMentions(chunk.contentHash);
    const groundingMentions = mentions.filter((m) => m.attribution === 'grounding');
    expect(groundingMentions).toHaveLength(1);
    expect(groundingMentions[0].sourceSessionId).toBe(session.id);
    expect(groundingMentions[0].sourceTurnId).toBe(firstTurn.id);
  });
});

describe('parseConfigFromText', () => {
  it('should extract valid JSON from a [CONFIG] block', () => {
    const text = `Some preamble text

[GOAL] Something
FILES: foo.ts

[CONFIG]
{
  "projectType": "typescript-library",
  "primaryLanguages": ["typescript"],
  "ignorePatterns": ["dist/**", "coverage/**"],
  "planDirectories": [".claude/plans"],
  "gitHistoryDepth": 100,
  "claudeInstructions": [
    "Run npm test after changes",
    "Check migrations are consistent"
  ],
  "reviewCriteria": [
    "All SQL must use parameterized statements"
  ],
  "preEditChecks": [
    "Check semantic chunks for constraints on the target file"
  ]
}

Some trailing text`;

    const config = parseConfigFromText(text);
    expect(config).not.toBeNull();
    expect(config!.projectType).toBe('typescript-library');
    expect(config!.primaryLanguages).toEqual(['typescript']);
    expect(config!.ignorePatterns).toEqual(['dist/**', 'coverage/**']);
    expect(config!.planDirectories).toEqual(['.claude/plans']);
    expect(config!.gitHistoryDepth).toBe(100);
    expect(config!.claudeInstructions).toHaveLength(2);
    expect(config!.reviewCriteria).toHaveLength(1);
    expect(config!.preEditChecks).toHaveLength(1);
  });

  it('should return null when no [CONFIG] block is present', () => {
    const text = `[GOAL] Something
FILES: foo.ts

Just regular text with no config block.`;

    const config = parseConfigFromText(text);
    expect(config).toBeNull();
  });

  it('should return null for malformed JSON in [CONFIG] block', () => {
    const text = `[CONFIG]
{
  "projectType": "typescript-library",
  INVALID JSON HERE
}`;

    const config = parseConfigFromText(text);
    expect(config).toBeNull();
  });

  it('should return null when [CONFIG] is present but no JSON follows', () => {
    const text = `[CONFIG]
Not json at all, just text.`;

    const config = parseConfigFromText(text);
    expect(config).toBeNull();
  });

  it('should handle minimal config', () => {
    const text = `[CONFIG]
{
  "projectType": "python-web-app"
}`;

    const config = parseConfigFromText(text);
    expect(config).not.toBeNull();
    expect(config!.projectType).toBe('python-web-app');
  });
});

describe('buildProjectSpecificClaudeMd', () => {
  it('should use the project-specific heading, not the main tracking heading', () => {
    const md = buildProjectSpecificClaudeMd({});
    expect(md).toContain('## gad -- Project-specific instructions');
    // It must NOT write the main gad-tracking section — that's owned by setup.ts.
    expect(md).not.toContain('## gad -- File Modification Tracking');
  });

  it('should include pre-edit checks', () => {
    const config = {
      preEditChecks: [
        'Check gad semantic chunks for constraints',
        'Review assumptions behind the last change',
      ],
    };

    const md = buildProjectSpecificClaudeMd(config);
    expect(md).toContain('### Before modifying code');
    expect(md).toContain('- Check gad semantic chunks for constraints');
    expect(md).toContain('- Review assumptions behind the last change');
  });

  it('should include claude instructions', () => {
    const config = {
      claudeInstructions: [
        'Run npm test after making changes',
        'Check QUERY_COOKBOOK.md for SQL consistency',
      ],
    };

    const md = buildProjectSpecificClaudeMd(config);
    expect(md).toContain('### Project-specific rules');
    expect(md).toContain('- Run npm test after making changes');
    expect(md).toContain('- Check QUERY_COOKBOOK.md for SQL consistency');
  });

  it('should include review criteria', () => {
    const config = {
      reviewCriteria: [
        'All SQL queries must use parameterized statements',
        'Hook errors must never block the agent',
      ],
    };

    const md = buildProjectSpecificClaudeMd(config);
    expect(md).toContain('### Review criteria');
    expect(md).toContain('When reviewing changes in this project, check:');
    expect(md).toContain('- All SQL queries must use parameterized statements');
    expect(md).toContain('- Hook errors must never block the agent');
  });

  it('should include all project-specific sections when all config fields are present', () => {
    const config = {
      preEditChecks: ['Check constraints'],
      claudeInstructions: ['Run tests'],
      reviewCriteria: ['Check SQL'],
    };

    const md = buildProjectSpecificClaudeMd(config);
    expect(md).toContain('## gad -- Project-specific instructions');
    expect(md).toContain('### Before modifying code');
    expect(md).toContain('### Project-specific rules');
    expect(md).toContain('### Review criteria');
  });

  it('should NOT include narrative guide / quick reference / plugin sections', () => {
    // Those belong to setup.ts:getGadClaudeMdSection() (the main gad section).
    // bootstrap is additive and should never duplicate them.
    const md = buildProjectSpecificClaudeMd({
      preEditChecks: ['x'],
      claudeInstructions: ['y'],
      reviewCriteria: ['z'],
    });
    expect(md).not.toContain('### When planning changes');
    expect(md).not.toContain('### When reviewing changes');
    expect(md).not.toContain('### Quick reference');
    expect(md).not.toContain('### Plugin');
    expect(md).not.toContain('/plugin install gad');
  });

  it('should omit optional sections when config fields are empty', () => {
    const config = {
      preEditChecks: [],
      claudeInstructions: [],
      reviewCriteria: [],
    };

    const md = buildProjectSpecificClaudeMd(config);
    expect(md).not.toContain('### Before modifying code');
    expect(md).not.toContain('### Project-specific rules');
    expect(md).not.toContain('### Review criteria');
  });

  it('should be idempotent when running the same config repeatedly', () => {
    const config = {
      preEditChecks: ['Check constraints'],
      claudeInstructions: ['Run tests'],
      reviewCriteria: ['Check SQL'],
    };
    const md1 = buildProjectSpecificClaudeMd(config);
    const md2 = buildProjectSpecificClaudeMd(config);
    expect(md1).toBe(md2);
  });
});

describe('applyBootstrapConfig (additive CLAUDE.md updates)', () => {
  let tmpDir: string;
  let projectPath: string;
  let claudeMdPath: string;
  // Stub Gad with the minimum surface applyBootstrapConfig touches.
  // It only reads/writes .claude/CLAUDE.md and .gad/config.json, so the
  // Gad value itself is unused.
  const stubGad = {} as never;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-bootstrap-claudemd-'));
    projectPath = tmpDir;
    mkdirSync(join(projectPath, '.claude'), { recursive: true });
    claudeMdPath = join(projectPath, '.claude', 'CLAUDE.md');
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should append a new project-specific section when CLAUDE.md is empty', () => {
    applyBootstrapConfig(stubGad, { preEditChecks: ['x'] }, projectPath);
    const content = readFileSync(claudeMdPath, 'utf-8');
    expect(content).toContain('## gad -- Project-specific instructions');
    expect(content).toContain('- x');
  });

  it('should preserve a pre-existing main gad-tracking section', () => {
    const mainSection = `## gad -- File Modification Tracking

This is the canonical tracking section, owned by setup.ts. It must not be
touched by bootstrap.

### Quick reference
some queries here
`;
    writeFileSync(claudeMdPath, mainSection);

    applyBootstrapConfig(stubGad, { preEditChecks: ['x'] }, projectPath);

    const content = readFileSync(claudeMdPath, 'utf-8');
    // The main section is intact, including its body.
    expect(content).toContain('## gad -- File Modification Tracking');
    expect(content).toContain('This is the canonical tracking section');
    expect(content).toContain('### Quick reference');
    expect(content).toContain('some queries here');
    // The project-specific section is appended after.
    expect(content).toContain('## gad -- Project-specific instructions');
    expect(content).toContain('- x');
    // Order: main section before project-specific section.
    expect(content.indexOf('## gad -- File Modification Tracking'))
      .toBeLessThan(content.indexOf('## gad -- Project-specific instructions'));
  });

  it('should replace an existing project-specific section without touching the main section', () => {
    const initial = `## gad -- File Modification Tracking

main section body
nothing should change here

## gad -- Project-specific instructions

### Before modifying code

- old check
`;
    writeFileSync(claudeMdPath, initial);

    applyBootstrapConfig(stubGad, { preEditChecks: ['new check'] }, projectPath);

    const content = readFileSync(claudeMdPath, 'utf-8');
    expect(content).toContain('main section body');
    expect(content).toContain('nothing should change here');
    expect(content).toContain('- new check');
    expect(content).not.toContain('- old check');
    // Only one project-specific section, not duplicated.
    const matches = content.match(/## gad -- Project-specific instructions/g);
    expect(matches).toHaveLength(1);
  });

  it('should preserve user content surrounding the gad sections', () => {
    const initial = `# My Project

Some user notes.

## My own section

Stuff I wrote myself.

## gad -- File Modification Tracking

(canonical body)
`;
    writeFileSync(claudeMdPath, initial);

    applyBootstrapConfig(stubGad, { preEditChecks: ['x'] }, projectPath);

    const content = readFileSync(claudeMdPath, 'utf-8');
    expect(content).toContain('# My Project');
    expect(content).toContain('Some user notes.');
    expect(content).toContain('## My own section');
    expect(content).toContain('Stuff I wrote myself.');
    expect(content).toContain('## gad -- File Modification Tracking');
    expect(content).toContain('(canonical body)');
    expect(content).toContain('## gad -- Project-specific instructions');
  });

  it('should be idempotent — running the same config twice produces identical bytes', () => {
    const config = {
      preEditChecks: ['check 1', 'check 2'],
      claudeInstructions: ['rule 1'],
      reviewCriteria: ['criterion 1'],
    };
    applyBootstrapConfig(stubGad, config, projectPath);
    const after1 = readFileSync(claudeMdPath, 'utf-8');
    applyBootstrapConfig(stubGad, config, projectPath);
    const after2 = readFileSync(claudeMdPath, 'utf-8');
    expect(after2).toBe(after1);
  });

  it('should be idempotent across the full sequence (init then bootstrap then bootstrap)', () => {
    // Simulate gad init writing the main section first.
    const mainSection = `## gad -- File Modification Tracking\n\ncanonical content here\n`;
    writeFileSync(claudeMdPath, mainSection);
    const config = { preEditChecks: ['x'] };

    applyBootstrapConfig(stubGad, config, projectPath);
    const after1 = readFileSync(claudeMdPath, 'utf-8');
    applyBootstrapConfig(stubGad, config, projectPath);
    const after2 = readFileSync(claudeMdPath, 'utf-8');
    expect(after2).toBe(after1);
    // And the main section is still there.
    expect(after2).toContain('canonical content here');
  });
});
