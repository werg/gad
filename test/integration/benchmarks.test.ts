import { describe, it, expect, afterEach } from 'vitest';
import { createTestGad } from '../helpers/test-gad.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

describe('Performance benchmarks', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => cleanup?.());

  it('should snapshot 1000 files in under 10 seconds', () => {
    // Generate 1000 small files in a temp repo
    const files: Record<string, string> = {};
    for (let i = 0; i < 1000; i++) {
      files[`src/file-${i}.ts`] = `export const value${i} = ${i};\n`;
    }
    const ctx = createTestGad(files);
    cleanup = ctx.cleanup;

    const start = performance.now();
    const versions = ctx.gad.snapshotAll(Object.keys(files));
    const elapsed = performance.now() - start;

    expect(versions.length).toBe(1000);
    expect(elapsed).toBeLessThan(10000);
    console.log(`  Snapshot 1000 files: ${elapsed.toFixed(0)}ms`);
  });

  it('should query file history with 5000 versions in under 1 second', () => {
    // Create a single file and snapshot it, then create 5000 more versions
    const ctx = createTestGad({ 'src/main.ts': 'initial' });
    cleanup = ctx.cleanup;

    // Snapshot the initial version
    ctx.gad.snapshotFile('src/main.ts');

    const session = ctx.gad.createSession({ source: 'manual' });
    for (let i = 0; i < 5000; i++) {
      const content = `version ${i}`;
      writeFileSync(join(ctx.repoPath, 'src/main.ts'), content);
      ctx.gad.snapshotFile('src/main.ts', { sessionId: session.id });
    }

    const start = performance.now();
    const history = ctx.gad.getFileHistory('src/main.ts');
    const elapsed = performance.now() - start;

    expect(history.length).toBe(5001); // initial + 5000 versions
    expect(elapsed).toBeLessThan(1000);
    console.log(`  Query 5000 versions: ${elapsed.toFixed(0)}ms`);
  });

  it('should walk semantic graph with 1000 chunks in under 2 seconds', () => {
    const ctx = createTestGad({});
    cleanup = ctx.cleanup;

    // Create 1000 chunks with chain relations
    const hashes: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const chunk = ctx.gad.createChunk({
        content: `Goal ${i}: implement feature ${i}`,
        chunkType: 'goal',
      });
      hashes.push(chunk.contentHash);

      // Link each chunk to a shared target
      ctx.gad.relateChunk(chunk.contentHash, 'blob', 'shared-target-hash');
    }

    const start = performance.now();
    const graph = ctx.gad.walkDependencies(hashes[0], { maxDepth: 3 });
    const elapsed = performance.now() - start;

    expect(graph.nodes.size).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(2000);
    console.log(`  Walk 1000-chunk graph: ${elapsed.toFixed(0)}ms`);
  });
});
