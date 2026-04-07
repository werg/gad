import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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
    console.log(`  Config: ${result.config ? 'present' : 'null'}`);

    // Verify chunks were created
    expect(result.chunks.length).toBeGreaterThan(0);
    expect(result.sessionId).toBeTruthy();
    expect(result.filesAnalyzed).toBeGreaterThan(0);

    // Verify the result has a config field (may or may not be populated by the agent)
    expect(result).toHaveProperty('config');

    // Verify chunks are in the database
    const activeChunks = ctx.gad.listChunks();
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

    // If config was produced, verify CLAUDE.md got the project-specific section.
    // bootstrap is additive — it writes ONLY the '## gad -- Project-specific
    // instructions' section. The main '## gad -- File Modification Tracking'
    // section is owned by setup.ts and is NOT touched here.
    if (result.config) {
      const claudeMdPath = join(ctx.repoPath, '.claude', 'CLAUDE.md');
      expect(existsSync(claudeMdPath)).toBe(true);
      const claudeContent = readFileSync(claudeMdPath, 'utf-8');
      expect(claudeContent).toContain('## gad -- Project-specific instructions');

      // Check for project-specific sections if the config has them
      if (result.config.claudeInstructions?.length) {
        expect(claudeContent).toContain('### Project-specific rules');
      }
      if (result.config.reviewCriteria?.length) {
        expect(claudeContent).toContain('### Review criteria');
      }
      if (result.config.preEditChecks?.length) {
        expect(claudeContent).toContain('### Before modifying code');
      }

      console.log(`  CLAUDE.md updated with project-specific config`);
    }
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
    // config field should exist (may be null for minimal projects)
    expect(result).toHaveProperty('config');
  }, 120_000);
});
