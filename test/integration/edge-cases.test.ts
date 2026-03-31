import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTestGad } from '../helpers/test-gad.js';
import { Gad } from '../../src/gad.js';
import type { TestGad } from '../helpers/test-gad.js';

describe('Edge cases integration', () => {
  let t: TestGad;

  afterEach(() => {
    t?.cleanup();
  });

  it('should store and retrieve a binary blob with non-UTF8 bytes', () => {
    t = createTestGad();
    const { gad } = t;

    // Create a buffer with non-UTF8 bytes (including null bytes and high bytes)
    const binaryData = Buffer.from([
      0x00, 0x01, 0x02, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47, // PNG-like header
      0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x80, 0xab,
    ]);

    // Store directly in blob store
    const hash = gad.blobs.store(binaryData);
    expect(hash).toBeDefined();
    expect(hash.length).toBe(64);

    // Retrieve as buffer
    const retrieved = gad.blobs.retrieve(hash);
    expect(retrieved).not.toBeNull();
    expect(Buffer.compare(retrieved!, binaryData)).toBe(0);

    // Verify blob exists
    expect(gad.blobs.exists(hash)).toBe(true);
  });

  it('should snapshot and retrieve an empty file', () => {
    t = createTestGad({
      'empty.txt': '',
    });
    const { gad } = t;

    const version = gad.snapshotFile('empty.txt');
    expect(version.contentHash).toBeDefined();

    // Retrieve content
    const content = gad.getFileContent(version.contentHash);
    expect(content).toBe('');

    // Blob should exist
    expect(gad.blobs.exists(version.contentHash)).toBe(true);

    // Verify tracked
    const tracked = gad.getTrackedFile('empty.txt');
    expect(tracked).not.toBeNull();
    expect(tracked!.currentHash).toBe(version.contentHash);
  });

  it('should store and retrieve unicode content correctly (emoji + CJK)', () => {
    const unicodeContent = [
      'Hello World!',
      'Emoji: \u{1F680}\u{1F31F}\u{1F4A5}\u{1F389}\u{1F30D}',
      'CJK: \u4F60\u597D\u4E16\u754C \u3053\u3093\u306B\u3061\u306F \uD55C\uAD6D\uC5B4',
      'Arabic: \u0645\u0631\u062D\u0628\u0627 \u0628\u0627\u0644\u0639\u0627\u0644\u0645',
      'Math: \u2200x \u2208 \u211D, x\u00B2 \u2265 0',
      'Combining: e\u0301 a\u030A n\u0303',
      'Zero-width: a\u200Bb\u200Cc\u200Dd\uFEFF',
    ].join('\n');

    t = createTestGad({
      'unicode.txt': unicodeContent,
    });
    const { gad } = t;

    const version = gad.snapshotFile('unicode.txt');
    const retrieved = gad.getFileContent(version.contentHash);
    expect(retrieved).toBe(unicodeContent);

    // Also test storing unicode as a semantic chunk
    const chunk = gad.createChunk({
      content: 'Decision: Use \u4E2D\u6587 for labels \u{1F389}',
      chunkType: 'decision',
    });
    expect(chunk.content).toBe('Decision: Use \u4E2D\u6587 for labels \u{1F389}');

    // Retrieve the chunk's blob content
    const blobContent = gad.blobs.retrieveString(chunk.contentHash);
    expect(blobContent).toBe('Decision: Use \u4E2D\u6587 for labels \u{1F389}');
  });

  it('should return null branch/commit when Gad is outside a git repo', () => {
    // Create a temp dir that is NOT a git repo
    const nonGitDir = mkdtempSync(join(tmpdir(), 'gad-no-git-'));
    let gad: Gad | null = null;

    try {
      gad = Gad.init(nonGitDir);

      const branch = gad.getCurrentBranch();
      const commit = gad.getCurrentCommit();

      expect(branch).toBeNull();
      expect(commit).toBeNull();

      // Session should still be creatable with null branch
      const session = gad.createSession({ source: 'no-git' });
      expect(session.gitBranch).toBeNull();
    } finally {
      gad?.close();
      rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  it('should handle a file with only whitespace', () => {
    t = createTestGad({
      'whitespace.txt': '   \n\t\n  \n',
    });
    const { gad } = t;

    const version = gad.snapshotFile('whitespace.txt');
    const content = gad.getFileContent(version.contentHash);
    expect(content).toBe('   \n\t\n  \n');
  });
});
