import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { BlobStore } from '../../../src/cas/blob-store.js';

describe('BlobStore', () => {
  let tmpDir: string;
  let store: BlobStore;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-blob-test-'));
    store = new BlobStore(join(tmpDir, 'blobs'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('hash', () => {
    it('should return correct SHA-256 hex hash for a string', () => {
      const content = 'hello world';
      const expected = createHash('sha256').update(content).digest('hex');
      expect(store.hash(content)).toBe(expected);
    });

    it('should return correct SHA-256 hex hash for a buffer', () => {
      const content = Buffer.from('hello world');
      const expected = createHash('sha256').update(content).digest('hex');
      expect(store.hash(content)).toBe(expected);
    });

    it('should return the same hash for string and equivalent buffer', () => {
      const text = 'hello world';
      expect(store.hash(text)).toBe(store.hash(Buffer.from(text)));
    });
  });

  describe('store and retrieve', () => {
    it('should roundtrip string content', () => {
      const content = 'function hello() { return "world"; }';
      const hash = store.store(content);
      const retrieved = store.retrieve(hash);
      expect(retrieved).not.toBeNull();
      expect(retrieved!.toString('utf-8')).toBe(content);
    });

    it('should roundtrip buffer content', () => {
      const content = Buffer.from([0x00, 0x01, 0x02, 0xff]);
      const hash = store.store(content);
      const retrieved = store.retrieve(hash);
      expect(retrieved).not.toBeNull();
      expect(Buffer.compare(retrieved!, content)).toBe(0);
    });

    it('should return the content hash on store', () => {
      const content = 'test content';
      const hash = store.store(content);
      const expected = createHash('sha256').update(content).digest('hex');
      expect(hash).toBe(expected);
    });
  });

  describe('idempotent writes', () => {
    it('should return the same hash when storing identical content twice', () => {
      const content = 'duplicate content';
      const hash1 = store.store(content);
      const hash2 = store.store(content);
      expect(hash1).toBe(hash2);
    });

    it('should not corrupt data on repeated writes', () => {
      const content = 'repeated write test';
      store.store(content);
      store.store(content);
      store.store(content);
      const hash = store.hash(content);
      const retrieved = store.retrieveString(hash);
      expect(retrieved).toBe(content);
    });
  });

  describe('retrieve missing blob', () => {
    it('should return null for a non-existent hash', () => {
      const fakeHash = 'a'.repeat(64);
      expect(store.retrieve(fakeHash)).toBeNull();
    });

    it('should return null from retrieveString for a non-existent hash', () => {
      const fakeHash = 'b'.repeat(64);
      expect(store.retrieveString(fakeHash)).toBeNull();
    });
  });

  describe('retrieveString', () => {
    it('should return content as a UTF-8 string', () => {
      const content = 'const x = 42; // unicode: \u00e4\u00f6\u00fc\u00df';
      const hash = store.store(content);
      expect(store.retrieveString(hash)).toBe(content);
    });
  });

  describe('exists', () => {
    it('should return false for a non-existent blob', () => {
      expect(store.exists('c'.repeat(64))).toBe(false);
    });

    it('should return true after storing a blob', () => {
      const hash = store.store('exists test');
      expect(store.exists(hash)).toBe(true);
    });
  });

  describe('storage layout', () => {
    it('should use first two hex chars as directory prefix', () => {
      const content = 'layout test';
      const hash = store.store(content);
      const prefix = hash.slice(0, 2);
      const blobPath = join(tmpDir, 'blobs', prefix, hash);
      const { existsSync } = require('node:fs');
      expect(existsSync(blobPath)).toBe(true);
    });
  });
});
