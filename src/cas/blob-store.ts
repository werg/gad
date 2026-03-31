import { createHash } from 'node:crypto';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { BlobNotFoundError } from '../errors.js';

export class BlobStore {
  private readonly blobsDir: string;

  constructor(blobsDir: string) {
    this.blobsDir = blobsDir;
    mkdirSync(blobsDir, { recursive: true });
  }

  /**
   * Compute the SHA-256 hex hash of content.
   */
  hash(content: string | Buffer): string {
    const hash = createHash('sha256');
    hash.update(content);
    return hash.digest('hex');
  }

  /**
   * Store content in the blob store. Idempotent — writing the same
   * content twice is a no-op. Returns the content hash.
   */
  store(content: string | Buffer): string {
    const h = this.hash(content);
    const blobPath = this.blobPath(h);

    if (existsSync(blobPath)) {
      return h;
    }

    const dir = join(this.blobsDir, h.slice(0, 2));
    mkdirSync(dir, { recursive: true });

    const buf = typeof content === 'string' ? Buffer.from(content) : content;
    writeFileSync(blobPath, buf);

    return h;
  }

  /**
   * Retrieve a blob by hash. Returns null if not found.
   */
  retrieve(hash: string): Buffer | null {
    const blobPath = this.blobPath(hash);
    if (!existsSync(blobPath)) {
      return null;
    }
    return readFileSync(blobPath);
  }

  /**
   * Retrieve a blob as a UTF-8 string. Returns null if not found.
   */
  retrieveString(hash: string): string | null {
    const buf = this.retrieve(hash);
    if (buf === null) {
      return null;
    }
    return buf.toString('utf-8');
  }

  /**
   * Check if a blob exists in the store.
   */
  exists(hash: string): boolean {
    return existsSync(this.blobPath(hash));
  }

  private blobPath(hash: string): string {
    return join(this.blobsDir, hash.slice(0, 2), hash);
  }
}
