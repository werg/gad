import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestGad } from '../helpers/test-gad.js';
import type { TestGad } from '../helpers/test-gad.js';

describe('Large file handling integration', () => {
  let t: TestGad;

  afterEach(() => {
    t?.cleanup();
  });

  it('should snapshot and retrieve a file larger than 1MB', () => {
    // Generate a 1.5MB file
    const line = 'x'.repeat(100) + '\n';
    const lineCount = Math.ceil((1.5 * 1024 * 1024) / line.length);
    const largeContent = line.repeat(lineCount);
    expect(Buffer.byteLength(largeContent)).toBeGreaterThan(1024 * 1024);

    t = createTestGad({
      'large-file.txt': largeContent,
    });
    const { gad } = t;

    const version = gad.snapshotFile('large-file.txt');
    expect(version.contentHash).toBeDefined();
    expect(version.contentHash.length).toBe(64); // SHA-256 hex

    // Verify blob store has it
    expect(gad.blobs.exists(version.contentHash)).toBe(true);

    // Retrieve and verify content matches
    const retrieved = gad.getFileContent(version.contentHash);
    expect(retrieved).toBe(largeContent);

    // Verify blob table entry
    const blobRows = gad.query<{ hash: string; size: number }>(
      'SELECT hash, size FROM blobs WHERE hash = ?',
      [version.contentHash],
    );
    expect(blobRows).toHaveLength(1);
    expect(blobRows[0].size).toBe(Buffer.byteLength(largeContent, 'utf-8'));
  });

  it('should create 100 file versions and retrieve full history', () => {
    t = createTestGad({
      'many-versions.txt': 'version 0',
    });
    const { gad, repoPath } = t;

    const session = gad.createSession({ source: 'scale-test' });

    // Baseline snapshot already happened during init, so we have 1 version already.
    // Snapshot 100 different versions on top of the baseline.
    for (let i = 0; i < 100; i++) {
      writeFileSync(join(repoPath, 'many-versions.txt'), `version ${i}`);
      gad.snapshotFile('many-versions.txt', { sessionId: session.id });
    }

    const history = gad.getFileHistory('many-versions.txt');
    // 1 baseline + 99 unique loop snapshots = 100 (iteration 0 is deduplicated against baseline)
    expect(history).toHaveLength(100);

    // First version is the baseline snapshot (same as version 0)
    const firstContent = gad.getFileContent(history[0].contentHash);
    expect(firstContent).toBe('version 0');

    const lastContent = gad.getFileContent(history[99].contentHash);
    expect(lastContent).toBe('version 99');

    // Verify tracked_files points to the latest
    const tracked = gad.getTrackedFile('many-versions.txt');
    expect(tracked).not.toBeNull();
    expect(tracked!.currentHash).toBe(history[99].contentHash);
  });

  it('should handle many blob writes efficiently with deduplication', () => {
    t = createTestGad({
      'dedup.txt': 'same content',
    });
    const { gad, repoPath } = t;

    // Snapshot the same content 50 times (file unchanged on disk)
    const hashes = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const v = gad.snapshotFile('dedup.txt');
      hashes.add(v.contentHash);
    }

    // All 50 snapshots should produce the same hash
    expect(hashes.size).toBe(1);

    // With idempotent snapshots, unchanged re-snapshots are deduplicated
    // Only the baseline version exists since content never changes
    const history = gad.getFileHistory('dedup.txt');
    expect(history).toHaveLength(1);

    // Only 1 blob in the blobs table for this hash
    const [hash] = hashes;
    const blobRows = gad.query<{ hash: string }>(
      'SELECT hash FROM blobs WHERE hash = ?',
      [hash],
    );
    expect(blobRows).toHaveLength(1);
  });
});
