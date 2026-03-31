import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Database } from '../db/database.js';
import { BlobStore } from '../cas/blob-store.js';
import type { ParsedStructure } from '../types.js';
import { detectLanguage } from './languages.js';
import { extractName } from './name-extractor.js';

/**
 * Determine the package root directory, with a CJS fallback for bundled
 * environments where `import.meta.url` is not available.
 */
function getPackageRoot(): string {
  try {
    return join(fileURLToPath(import.meta.url), '..', '..', '..');
  } catch {
    // CJS fallback
    return join(__dirname, '..', '..');
  }
}

/**
 * Tree-sitter based source code parser that stores AST structures in the
 * gad database.  Designed to degrade gracefully: if web-tree-sitter or a
 * specific language grammar WASM file is not available, methods return
 * empty results instead of throwing.
 */
export class TreeSitterParser {
  private initialized = false;
  private Parser: any = null;
  private grammars: Map<string, any> = new Map();
  private treeSitter: any = null;
  private treeCache: Map<string, any> = new Map(); // contentHash → parsed tree
  private maxTreeCacheSize = 100;

  constructor(
    private db: Database,
    private blobs: BlobStore,
  ) {}

  // ---------------------------------------------------------------------------
  // Initialisation helpers
  // ---------------------------------------------------------------------------

  /** Lazily initialise web-tree-sitter.  Returns true if ready. */
  private async init(): Promise<boolean> {
    if (this.initialized) return this.Parser !== null;
    this.initialized = true;
    try {
      const TreeSitter = await import('web-tree-sitter');
      await TreeSitter.default.init();
      this.treeSitter = TreeSitter.default;
      this.Parser = new this.treeSitter();
      return true;
    } catch {
      return false;
    }
  }

  /** Try to load a WASM grammar for `language`.  Returns true on success. */
  private async loadGrammar(language: string): Promise<boolean> {
    if (this.grammars.has(language)) return true;
    if (!this.treeSitter) return false;

    const packageRoot = getPackageRoot();

    const possiblePaths = [
      // Environment variable override
      ...(process.env.GAD_GRAMMAR_DIR
        ? [join(process.env.GAD_GRAMMAR_DIR, `tree-sitter-${language}.wasm`)]
        : []),
      // Grammars directory relative to package root
      join(packageRoot, 'grammars', `tree-sitter-${language}.wasm`),
      // node_modules variations
      join('node_modules', `tree-sitter-${language}`, `tree-sitter-${language}.wasm`),
      join('node_modules', 'tree-sitter-wasms', `tree-sitter-${language}.wasm`),
      // Absolute from cwd
      join(process.cwd(), 'grammars', `tree-sitter-${language}.wasm`),
      // Direct name (might be in PATH)
      `tree-sitter-${language}.wasm`,
    ];

    for (const p of possiblePaths) {
      try {
        if (!existsSync(p)) continue;
        const absPath = resolve(p);
        const lang = await this.treeSitter.Language.load(absPath);
        this.grammars.set(language, lang);
        return true;
      } catch {
        continue;
      }
    }

    // Try downloading from the CDN
    const downloaded = await this.downloadGrammar(language);
    if (downloaded) {
      try {
        const lang = await this.treeSitter.Language.load(downloaded);
        this.grammars.set(language, lang);
        return true;
      } catch { /* download was bad */ }
    }

    return false;
  }

  /**
   * Attempt to download a grammar WASM from the tree-sitter GitHub Pages CDN.
   * Returns the local file path on success, or null on failure.
   */
  private async downloadGrammar(language: string): Promise<string | null> {
    // Map language to repo name (some languages live in different repos)
    const repoMap: Record<string, string> = {
      'tsx': 'typescript',
      'c_sharp': 'c-sharp',
      'cpp': 'cpp',
    };

    const repoLang = repoMap[language] ?? language;
    const filename = `tree-sitter-${language}.wasm`;

    // Determine grammars directory
    const grammarsDir = join(getPackageRoot(), 'grammars');
    mkdirSync(grammarsDir, { recursive: true });
    const outPath = join(grammarsDir, filename);

    // Try CDN URLs
    const urls = [
      `https://tree-sitter.github.io/tree-sitter-${repoLang}/${filename}`,
    ];

    for (const url of urls) {
      try {
        const resp = await fetch(url);
        if (!resp.ok) continue;
        const buffer = Buffer.from(await resp.arrayBuffer());
        if (buffer.length < 1000) continue; // too small, probably an error page
        writeFileSync(outPath, buffer);
        return outPath;
      } catch { continue; }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Parsing
  // ---------------------------------------------------------------------------

  /**
   * Parse a file's content with tree-sitter and persist every qualifying AST
   * node into the `parsed_structures` table.
   *
   * Returns the inserted structures, or an empty array on any failure (missing
   * grammar, init error, etc.).
   */
  async parseFileVersion(params: {
    filePath: string;
    contentHash: string;
    content: string;
    language?: string;
    includeLeaves?: boolean;
  }): Promise<ParsedStructure[]> {
    // If we already have parsed structures in the DB for this content, reuse them
    const existing = this.getStructures(params.contentHash);
    if (existing.length > 0) return existing;

    const language = params.language ?? detectLanguage(params.filePath);
    if (!language) return [];

    const ready = await this.init();
    if (!ready) return [];

    const grammarLoaded = await this.loadGrammar(language);
    if (!grammarLoaded) return [];

    // Ensure the grammar is set on the parser (may have been changed by a
    // previous call for a different language).
    const grammar = this.grammars.get(language)!;
    this.Parser.setLanguage(grammar);

    // Check in-memory tree cache before parsing
    let tree: any;
    if (this.treeCache.has(params.contentHash)) {
      tree = this.treeCache.get(params.contentHash);
    } else {
      tree = this.Parser.parse(params.content);
      // Store in cache, evicting oldest entry if full
      if (this.treeCache.size >= this.maxTreeCacheSize) {
        const firstKey = this.treeCache.keys().next().value;
        if (firstKey !== undefined) this.treeCache.delete(firstKey);
      }
      this.treeCache.set(params.contentHash, tree);
    }
    const results: ParsedStructure[] = [];

    const walk = (
      node: any,
      depth: number,
      parentDbId: number | null,
    ): void => {
      if (!node.isNamed) return;

      const isLeaf = node.namedChildCount === 0;
      if (isLeaf && !params.includeLeaves) return;

      const nodeText: string = node.text;
      const nodeContentHash = createHash('sha256')
        .update(nodeText)
        .digest('hex');
      const nodeName = extractName(node, language);

      const result = this.db.execute(
        `INSERT INTO parsed_structures
           (file_content_hash, file_path, language, node_type, node_name,
            content_hash, content_size, start_byte, end_byte,
            start_row, start_col, end_row, end_col,
            parent_node_id, depth)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          params.contentHash,
          params.filePath,
          language,
          node.type,
          nodeName,
          nodeContentHash,
          nodeText.length,
          node.startIndex,
          node.endIndex,
          node.startPosition.row,
          node.startPosition.column,
          node.endPosition.row,
          node.endPosition.column,
          parentDbId,
          depth,
        ],
      );

      const dbId = Number(result.lastInsertRowid);

      results.push({
        id: dbId,
        fileContentHash: params.contentHash,
        filePath: params.filePath,
        language,
        nodeType: node.type,
        nodeName,
        contentHash: nodeContentHash,
        contentSize: nodeText.length,
        startByte: node.startIndex,
        endByte: node.endIndex,
        startRow: node.startPosition.row,
        startCol: node.startPosition.column,
        endRow: node.endPosition.row,
        endCol: node.endPosition.column,
        parentNodeId: parentDbId,
        depth,
      });

      for (let i = 0; i < node.namedChildCount; i++) {
        walk(node.namedChild(i), depth + 1, dbId);
      }
    };

    walk(tree.rootNode, 0, null);

    return results;
  }

  // ---------------------------------------------------------------------------
  // Query helpers
  // ---------------------------------------------------------------------------

  /**
   * Retrieve previously-parsed structures for a given file content hash.
   * Optional filters: nodeTypes, minDepth, maxDepth.
   */
  getStructures(
    contentHash: string,
    opts?: {
      nodeTypes?: string[];
      minDepth?: number;
      maxDepth?: number;
    },
  ): ParsedStructure[] {
    const clauses = ['file_content_hash = ?'];
    const params: unknown[] = [contentHash];

    if (opts?.nodeTypes && opts.nodeTypes.length > 0) {
      const placeholders = opts.nodeTypes.map(() => '?').join(', ');
      clauses.push(`node_type IN (${placeholders})`);
      params.push(...opts.nodeTypes);
    }
    if (opts?.minDepth !== undefined) {
      clauses.push('depth >= ?');
      params.push(opts.minDepth);
    }
    if (opts?.maxDepth !== undefined) {
      clauses.push('depth <= ?');
      params.push(opts.maxDepth);
    }

    const sql = `SELECT * FROM parsed_structures WHERE ${clauses.join(' AND ')} ORDER BY id`;
    return this.mapRows(this.db.query(sql, params));
  }

  /**
   * Search parsed structures by node name.
   */
  findByName(
    name: string,
    opts?: {
      nodeType?: string;
      filePath?: string;
    },
  ): ParsedStructure[] {
    const clauses = ['node_name = ?'];
    const params: unknown[] = [name];

    if (opts?.nodeType) {
      clauses.push('node_type = ?');
      params.push(opts.nodeType);
    }
    if (opts?.filePath) {
      clauses.push('file_path = ?');
      params.push(opts.filePath);
    }

    const sql = `SELECT * FROM parsed_structures WHERE ${clauses.join(' AND ')} ORDER BY id`;
    return this.mapRows(this.db.query(sql, params));
  }

  /**
   * Find structures with identical content across file versions.
   */
  findByContentHash(hash: string): ParsedStructure[] {
    const sql = `SELECT * FROM parsed_structures WHERE content_hash = ? ORDER BY id`;
    return this.mapRows(this.db.query(sql, [hash]));
  }

  /**
   * Return all structures whose line range overlaps [startLine, endLine].
   */
  getStructuresInRange(
    fileHash: string,
    startLine: number,
    endLine: number,
  ): ParsedStructure[] {
    const sql = `
      SELECT * FROM parsed_structures
      WHERE file_content_hash = ?
        AND start_row <= ?
        AND end_row >= ?
      ORDER BY id
    `;
    return this.mapRows(this.db.query(sql, [fileHash, endLine, startLine]));
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /** Map DB rows (snake_case) to ParsedStructure (camelCase). */
  private mapRows(rows: Record<string, unknown>[]): ParsedStructure[] {
    return rows.map((r) => ({
      id: r.id as number,
      fileContentHash: r.file_content_hash as string,
      filePath: r.file_path as string,
      language: r.language as string,
      nodeType: r.node_type as string,
      nodeName: (r.node_name as string) ?? null,
      contentHash: r.content_hash as string,
      contentSize: r.content_size as number,
      startByte: r.start_byte as number,
      endByte: r.end_byte as number,
      startRow: r.start_row as number,
      startCol: r.start_col as number,
      endRow: r.end_row as number,
      endCol: r.end_col as number,
      parentNodeId: (r.parent_node_id as number) ?? null,
      depth: r.depth as number,
    }));
  }
}
