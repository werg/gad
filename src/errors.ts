export class GadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GadError';
  }
}

export class BlobNotFoundError extends GadError {
  constructor(hash: string) {
    super(`Blob not found: ${hash}`);
    this.name = 'BlobNotFoundError';
  }
}

export class DatabaseError extends GadError {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'DatabaseError';
  }
}

export class MigrationError extends GadError {
  constructor(message: string, public readonly version?: number) {
    super(message);
    this.name = 'MigrationError';
  }
}

export class FileNotFoundError extends GadError {
  constructor(path: string) {
    super(`File not found: ${path}`);
    this.name = 'FileNotFoundError';
  }
}

export class SessionNotFoundError extends GadError {
  constructor(id: string) {
    super(`Session not found: ${id}`);
    this.name = 'SessionNotFoundError';
  }
}

export class ToolCallNotFoundError extends GadError {
  constructor(id: number) {
    super(`Tool call not found: ${id}`);
    this.name = 'ToolCallNotFoundError';
  }
}
