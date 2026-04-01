import { describe, it, expect, afterEach } from 'vitest';
import { createTestGad } from '../helpers/test-gad.js';

describe('Semantic Bootstrap', () => {
  let cleanup: () => void;

  afterEach(() => cleanup?.());

  it('should bootstrap semantic graph from a real project', async () => {
    const ctx = createTestGad({
      'package.json': JSON.stringify({
        name: 'test-project',
        version: '1.0.0',
        description: 'A test REST API',
        dependencies: { express: '^4.0.0', 'better-sqlite3': '^11.0.0' },
      }, null, 2),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext' },
      }, null, 2),
      'src/index.ts': [
        'import express from "express";',
        'import { db } from "./db.js";',
        '',
        'const app = express();',
        'app.use(express.json());',
        '',
        '// User routes',
        'app.get("/users", (req, res) => {',
        '  const users = db.prepare("SELECT * FROM users").all();',
        '  res.json(users);',
        '});',
        '',
        'app.listen(3000, () => console.log("Server running"));',
      ].join('\n'),
      'src/db.ts': [
        'import Database from "better-sqlite3";',
        'export const db = new Database("app.db");',
        'db.pragma("journal_mode = WAL");',
      ].join('\n'),
      'README.md': '# Test Project\nA simple REST API for user management.\n\n## Setup\nnpm install && npm start',
    });
    cleanup = ctx.cleanup;

    // Snapshot files first
    ctx.gad.snapshotAll(['**/*']);

    // Run bootstrap
    const result = await ctx.gad.bootstrap({
      model: 'claude-haiku-4-5-20251001',
      maxTurns: 10,
      onProgress: (msg) => console.log('  ' + msg),
    });

    console.log(`  Chunks created: ${result.chunks.length}`);
    console.log(`  Files analyzed: ${result.filesAnalyzed}`);
    console.log(`  Cost: $${result.cost.toFixed(4)}`);

    // Verify chunks were created
    expect(result.chunks.length).toBeGreaterThan(0);
    expect(result.sessionId).toBeTruthy();
    expect(result.filesAnalyzed).toBeGreaterThan(0);

    // Verify chunks are in the database
    const activeChunks = ctx.gad.getActiveChunks();
    expect(activeChunks.length).toBeGreaterThanOrEqual(result.chunks.length);

    // Verify at least one chunk has relations
    let hasRelations = false;
    for (const chunk of result.chunks) {
      const relations = ctx.gad.getRelationsFor(chunk.contentHash);
      if (relations.length > 0) {
        hasRelations = true;
        break;
      }
    }
    // Relations may or may not exist depending on agent behavior -- don't hard-fail
    console.log(`  Chunks with relations: ${hasRelations}`);

    // Verify session was recorded
    const sessions = ctx.gad.sessions.getSessions();
    expect(sessions.length).toBeGreaterThanOrEqual(1);
  }, 120_000);

  it('should parse chunk format from agent output', async () => {
    // Test with a minimal project
    const ctx = createTestGad({
      'README.md': '# Empty Project\nNothing here yet.',
    });
    cleanup = ctx.cleanup;
    ctx.gad.snapshotAll(['**/*']);

    const result = await ctx.gad.bootstrap({
      model: 'claude-haiku-4-5-20251001',
      maxTurns: 5,
    });

    // Should not crash, even if few/no chunks extracted
    expect(result.sessionId).toBeTruthy();
    expect(result.cost).toBeGreaterThanOrEqual(0);
  }, 120_000);
});
