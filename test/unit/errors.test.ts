import { describe, it, expect } from 'vitest';
import {
  GadError,
  BlobNotFoundError,
  DatabaseError,
  MigrationError,
  FileNotFoundError,
  SessionNotFoundError,
  ToolCallNotFoundError,
} from '../../src/errors.js';

describe('Error classes', () => {
  it('GadError has correct name and message', () => {
    const err = new GadError('test message');
    expect(err.message).toBe('test message');
    expect(err.name).toBe('GadError');
    expect(err).toBeInstanceOf(Error);
  });

  it('BlobNotFoundError includes hash in message', () => {
    const err = new BlobNotFoundError('abc123');
    expect(err.message).toContain('abc123');
    expect(err.name).toBe('BlobNotFoundError');
    expect(err).toBeInstanceOf(GadError);
    expect(err).toBeInstanceOf(Error);
  });

  it('DatabaseError has message and cause', () => {
    const cause = new Error('underlying error');
    const err = new DatabaseError('db failed', cause);
    expect(err.message).toBe('db failed');
    expect(err.name).toBe('DatabaseError');
    expect(err.cause).toBe(cause);
    expect(err).toBeInstanceOf(GadError);
  });

  it('DatabaseError works without cause', () => {
    const err = new DatabaseError('db failed');
    expect(err.message).toBe('db failed');
    expect(err.cause).toBeUndefined();
    expect(err).toBeInstanceOf(GadError);
  });

  it('MigrationError has message and version', () => {
    const err = new MigrationError('migration failed', 3);
    expect(err.message).toBe('migration failed');
    expect(err.name).toBe('MigrationError');
    expect(err.version).toBe(3);
    expect(err).toBeInstanceOf(GadError);
  });

  it('MigrationError works without version', () => {
    const err = new MigrationError('migration failed');
    expect(err.message).toBe('migration failed');
    expect(err.version).toBeUndefined();
    expect(err).toBeInstanceOf(GadError);
  });

  it('FileNotFoundError includes path in message', () => {
    const err = new FileNotFoundError('/some/path.ts');
    expect(err.message).toContain('/some/path.ts');
    expect(err.name).toBe('FileNotFoundError');
    expect(err).toBeInstanceOf(GadError);
  });

  it('SessionNotFoundError includes id in message', () => {
    const err = new SessionNotFoundError('sess-42');
    expect(err.message).toContain('sess-42');
    expect(err.name).toBe('SessionNotFoundError');
    expect(err).toBeInstanceOf(GadError);
  });

  it('ToolCallNotFoundError includes id in message', () => {
    const err = new ToolCallNotFoundError(99);
    expect(err.message).toContain('99');
    expect(err.name).toBe('ToolCallNotFoundError');
    expect(err).toBeInstanceOf(GadError);
  });

  it('all error classes extend GadError', () => {
    const errors = [
      new BlobNotFoundError('h'),
      new DatabaseError('m'),
      new MigrationError('m'),
      new FileNotFoundError('p'),
      new SessionNotFoundError('s'),
      new ToolCallNotFoundError(1),
    ];
    for (const err of errors) {
      expect(err).toBeInstanceOf(GadError);
      expect(err).toBeInstanceOf(Error);
    }
  });
});
