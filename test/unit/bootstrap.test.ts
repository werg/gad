import { describe, it, expect } from 'vitest';
import { parseChunksFromText, parseConfigFromText, buildProjectSpecificClaudeMd } from '../../src/bootstrap.js';

describe('parseChunksFromText', () => {
  it('should parse tagged chunks with FILES lines', () => {
    const text = `Here is my analysis:

[GOAL] Provide a REST API for user management with CRUD operations
FILES: src/routes/users.ts, src/models/user.ts

[CONSTRAINT] All database queries must use parameterized statements to prevent SQL injection
FILES: src/db/queries.ts

[FACT] The project uses TypeScript with strict mode, targeting ES2022
FILES: tsconfig.json, package.json`;

    const chunks = parseChunksFromText(text);
    expect(chunks).toHaveLength(3);

    expect(chunks[0].chunkType).toBe('goal');
    expect(chunks[0].content).toBe('Provide a REST API for user management with CRUD operations');
    expect(chunks[0].relatedFiles).toEqual(['src/routes/users.ts', 'src/models/user.ts']);

    expect(chunks[1].chunkType).toBe('constraint');
    expect(chunks[1].content).toBe('All database queries must use parameterized statements to prevent SQL injection');
    expect(chunks[1].relatedFiles).toEqual(['src/db/queries.ts']);

    expect(chunks[2].chunkType).toBe('fact');
    expect(chunks[2].relatedFiles).toEqual(['tsconfig.json', 'package.json']);
  });

  it('should parse chunks without FILES lines', () => {
    const text = `[DECISION] Use SQLite for embedded storage to minimize deployment complexity
[RISK] No rate limiting on API endpoints`;

    const chunks = parseChunksFromText(text);
    expect(chunks).toHaveLength(2);

    expect(chunks[0].chunkType).toBe('decision');
    expect(chunks[0].relatedFiles).toEqual([]);

    expect(chunks[1].chunkType).toBe('risk');
    expect(chunks[1].relatedFiles).toEqual([]);
  });

  it('should handle mixed chunks with and without FILES', () => {
    const text = `[GOAL] Build a CLI tool for project analysis
FILES: src/cli.ts

[FACT] Written in TypeScript

[CONSTRAINT] Must work offline
FILES: package.json`;

    const chunks = parseChunksFromText(text);
    expect(chunks).toHaveLength(3);

    expect(chunks[0].relatedFiles).toEqual(['src/cli.ts']);
    expect(chunks[1].relatedFiles).toEqual([]);
    expect(chunks[2].relatedFiles).toEqual(['package.json']);
  });

  it('should ignore unknown tags', () => {
    const text = `[GOAL] Valid goal
[UNKNOWN] This should be skipped
[FACT] Valid fact`;

    const chunks = parseChunksFromText(text);
    expect(chunks).toHaveLength(2);
    expect(chunks[0].chunkType).toBe('goal');
    expect(chunks[1].chunkType).toBe('fact');
  });

  it('should handle empty input', () => {
    const chunks = parseChunksFromText('');
    expect(chunks).toEqual([]);
  });

  it('should handle text with no chunks', () => {
    const text = 'This is just regular text\nwith no tagged chunks.';
    const chunks = parseChunksFromText(text);
    expect(chunks).toEqual([]);
  });

  it('should handle ASSUMPTION and QUESTION tags', () => {
    const text = `[ASSUMPTION] The database will be SQLite
FILES: src/db.ts

[QUESTION] Should we support multiple database backends?`;

    const chunks = parseChunksFromText(text);
    expect(chunks).toHaveLength(2);
    expect(chunks[0].chunkType).toBe('assumption');
    expect(chunks[1].chunkType).toBe('question');
  });

  it('should handle FILE (singular) as well as FILES', () => {
    const text = `[FACT] Uses WAL mode for SQLite
FILE: src/db.ts`;

    const chunks = parseChunksFromText(text);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].relatedFiles).toEqual(['src/db.ts']);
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

  it('should include all sections when all config fields are present', () => {
    const config = {
      preEditChecks: ['Check constraints'],
      claudeInstructions: ['Run tests'],
      reviewCriteria: ['Check SQL'],
    };

    const md = buildProjectSpecificClaudeMd(config);
    expect(md).toContain('## gad -- File Modification Tracking');
    expect(md).toContain('### Before modifying code');
    expect(md).toContain('### Project-specific rules');
    expect(md).toContain('### Review criteria');
    expect(md).toContain('### When planning changes');
    expect(md).toContain('### Plugin');
  });

  it('should always include the narrative guide sections', () => {
    const md = buildProjectSpecificClaudeMd({});
    expect(md).toContain('### When planning changes');
    expect(md).toContain('### When reviewing changes');
    expect(md).toContain('### Quick reference');
    expect(md).toContain('sqlite3');
    expect(md).toContain('semantic_chunks');
  });

  it('should always include the plugin section', () => {
    const md = buildProjectSpecificClaudeMd({});
    expect(md).toContain('### Plugin');
    expect(md).toContain('/plugin install gad');
    expect(md).toContain('/gad-review');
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
});
