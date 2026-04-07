export interface TrackedFile {
  path: string;
  gitBranch: string;
  currentHash: string | null;
  isDeleted: boolean;
  lastModified: string;
  fsMtime: number | null;
}

export interface FileVersion {
  id: number;
  path: string;
  contentHash: string;
  gitBranch: string;
  gitCommit: string | null;
  sessionId: string | null;
  toolCallId: number | null;
  recordedAt: string;
}

export interface Session {
  id: string;
  parentSessionId: string | null;
  source: string;
  projectPath: string | null;
  gitBranch: string | null;
  startedAt: string;
  endedAt: string | null;
  metadata: string | null;
}

export interface ConversationTurn {
  id: number;
  sessionId: string;
  role: string;
  content: string;
  contentFormat: string;
  turnIndex: number;
  tokenCount: number | null;
  timestamp: string;
}

export interface ToolCall {
  id: number;
  sessionId: string;
  turnId: number | null;
  toolName: string;
  parameters: string | null;
  resultSummary: string | null;
  isMutation: boolean;
  startedAt: string;
  completedAt: string | null;
  gitBranch: string | null;
  gitCommit: string | null;
}

export interface ToolCallRead {
  id: number;
  toolCallId: number;
  readType: string;
  filePath: string | null;
  contentHash: string;
  sourceBlobHash: string | null;
  startLine: number | null;
  endLine: number | null;
  byteOffset: number | null;
  byteLength: number | null;
  metadata: string | null;
}

export interface ToolCallMutation {
  id: number;
  toolCallId: number;
  filePath: string;
  renamedFromPath: string | null;
  beforeHash: string | null;
  afterHash: string | null;
  mutationType: string;
  oldString: string | null;
  newString: string | null;
  description: string | null;
}

export interface Plan {
  id: number;
  contentHash: string;
  sourcePath: string | null;
  title: string | null;
  content: string;
  sessionId: string | null;
  toolCallId: number | null;
  createdAt: string;
  supersededBy: number | null;
}

export interface ParsedStructure {
  id: number;
  fileContentHash: string;
  filePath: string;
  language: string;
  nodeType: string;
  nodeName: string | null;
  contentHash: string;
  contentSize: number;
  startByte: number;
  endByte: number;
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
  parentNodeId: number | null;
  depth: number;
}

export interface SemanticChunk {
  contentHash: string;
  content: string;
  topicLabel: string | null;
  firstSeenAt: string;
}

export interface SemanticChunkMention {
  id: number;
  chunkHash: string;
  attribution: string | null;
  sourceSessionId: string | null;
  sourceTurnId: number | null;
  createdAt: string;
}

export interface SemanticRelation {
  id: number;
  chunkHash: string;
  targetType: string;
  targetHash: string;
  createdAt: string;
}

export interface ChunkEmbedding {
  chunkHash: string;
  model: string;
  dim: number;
  vector: Buffer;
  createdAt: string;
}

export interface TurnEmbedding {
  turnId: number;
  model: string;
  dim: number;
  vector: Buffer;
  createdAt: string;
}

export interface DependencyGraph {
  nodes: Map<string, unknown>;
  edges: Array<{ from: string; to: string; relationType: string }>;
}

export interface GadInitOptions {
  snapshotBaseline?: boolean;
  trackPatterns?: string[];
  ignorePatterns?: string[];
  parseLanguages?: string[];
  parseNodeFilter?: (node: unknown) => boolean;
}

export interface GadConfig {
  version: number;
  repoRoot: string;
  trackPatterns: string[];
  respectGitignore: boolean;
  ignorePatterns: string[];
  planDirectories: string[];
  treeSitter: {
    enabled: boolean;
    languages: string[];
    nodeFilter: string | null;
  };
  sqlite: {
    busyTimeout: number;
    walMode: boolean;
  };
}
