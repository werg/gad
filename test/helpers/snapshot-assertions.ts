import { expect } from 'vitest';
import type { Gad } from '../../src/gad.js';

expect.extend({
  toHaveRecordedRead(gad: Gad, filePath: string) {
    const reads = gad.db.query<any>(
      'SELECT * FROM tool_call_reads WHERE file_path = ?',
      [filePath],
    );
    return {
      pass: reads.length > 0,
      message: () => `expected gad to have recorded a read for "${filePath}"`,
    };
  },

  toHaveRecordedMutation(gad: Gad, filePath: string, mutationType?: string) {
    let sql = 'SELECT * FROM tool_call_mutations WHERE file_path = ?';
    const params: unknown[] = [filePath];
    if (mutationType) {
      sql += ' AND mutation_type = ?';
      params.push(mutationType);
    }
    const mutations = gad.db.query<any>(sql, params);
    return {
      pass: mutations.length > 0,
      message: () =>
        `expected gad to have recorded a ${mutationType ?? ''} mutation for "${filePath}"`,
    };
  },

  toHaveFileVersion(gad: Gad, filePath: string, contentHash?: string) {
    let sql = 'SELECT * FROM file_versions WHERE path = ?';
    const params: unknown[] = [filePath];
    if (contentHash) {
      sql += ' AND content_hash = ?';
      params.push(contentHash);
    }
    const versions = gad.db.query<any>(sql, params);
    return {
      pass: versions.length > 0,
      message: () =>
        `expected gad to have a file version for "${filePath}"${contentHash ? ` with hash ${contentHash}` : ''}`,
    };
  },

  toHaveBlobFor(gad: Gad, contentHash: string) {
    const exists = gad.blobs.exists(contentHash);
    const dbRow = gad.db.query<any>('SELECT * FROM blobs WHERE hash = ?', [
      contentHash,
    ]);
    return {
      pass: exists && dbRow.length > 0,
      message: () =>
        `expected blob ${contentHash} to exist in both CAS and DB`,
    };
  },

  toHaveSession(gad: Gad, sessionId: string) {
    const session = gad.sessions.getSession(sessionId);
    return {
      pass: session !== null,
      message: () => `expected session "${sessionId}" to exist`,
    };
  },

  toHaveParsedStructure(gad: Gad, nodeName: string, nodeType?: string) {
    let sql = 'SELECT * FROM parsed_structures WHERE node_name = ?';
    const params: unknown[] = [nodeName];
    if (nodeType) {
      sql += ' AND node_type = ?';
      params.push(nodeType);
    }
    const structures = gad.db.query<any>(sql, params);
    return {
      pass: structures.length > 0,
      message: () =>
        `expected parsed structure with name "${nodeName}"${nodeType ? ` and type "${nodeType}"` : ''}`,
    };
  },

  toHaveSemanticChunk(gad: Gad, chunkType: string, contentSubstring?: string) {
    const sql = 'SELECT * FROM semantic_chunks WHERE chunk_type = ?';
    const params: unknown[] = [chunkType];
    const chunks = gad.db.query<any>(sql, params);
    const matching = contentSubstring
      ? chunks.filter((c: any) => c.content.includes(contentSubstring))
      : chunks;
    return {
      pass: matching.length > 0,
      message: () =>
        `expected semantic chunk of type "${chunkType}"${contentSubstring ? ` containing "${contentSubstring}"` : ''}`,
    };
  },

  toHaveSemanticChunkMention(
    gad: Gad,
    chunkHash: string,
    sessionId?: string,
  ) {
    let sql = 'SELECT * FROM semantic_chunk_mentions WHERE chunk_hash = ?';
    const params: unknown[] = [chunkHash];
    if (sessionId) {
      sql += ' AND source_session_id = ?';
      params.push(sessionId);
    }
    const mentions = gad.db.query<any>(sql, params);
    return {
      pass: mentions.length > 0,
      message: () =>
        `expected mention for chunk ${chunkHash}${sessionId ? ` in session ${sessionId}` : ''}`,
    };
  },
});

// Augment vitest types
declare module 'vitest' {
  interface Assertion<T> {
    toHaveRecordedRead(filePath: string): T;
    toHaveRecordedMutation(filePath: string, mutationType?: string): T;
    toHaveFileVersion(filePath: string, contentHash?: string): T;
    toHaveBlobFor(contentHash: string): T;
    toHaveSession(sessionId: string): T;
    toHaveParsedStructure(nodeName: string, nodeType?: string): T;
    toHaveSemanticChunk(chunkType: string, contentSubstring?: string): T;
    toHaveSemanticChunkMention(chunkHash: string, sessionId?: string): T;
  }
  interface AsymmetricMatchersContaining {
    toHaveRecordedRead(filePath: string): void;
    toHaveRecordedMutation(filePath: string, mutationType?: string): void;
    toHaveFileVersion(filePath: string, contentHash?: string): void;
    toHaveBlobFor(contentHash: string): void;
    toHaveSession(sessionId: string): void;
    toHaveParsedStructure(nodeName: string, nodeType?: string): void;
    toHaveSemanticChunk(chunkType: string, contentSubstring?: string): void;
    toHaveSemanticChunkMention(chunkHash: string, sessionId?: string): void;
  }
}
