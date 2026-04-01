import { describe, it, expect } from 'vitest';
import { parseChunksFromText } from '../../src/bootstrap.js';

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
