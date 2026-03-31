/**
 * Minimal tree-sitter node shape needed for name extraction.
 * Compatible with web-tree-sitter's SyntaxNode but does not depend on it.
 */
export interface NameExtractableNode {
  type: string;
  childForFieldName?: (name: string) => { text?: string } | null;
  namedChildren?: Array<{ type: string; text?: string }>;
}

/** Child types that commonly hold a declaration's name. */
const NAME_CHILD_TYPES = ['identifier', 'type_identifier', 'property_identifier'];

/**
 * Try to extract a human-readable name from a tree-sitter AST node.
 *
 * Strategy:
 *  1. Try the "name" field (works for function_declaration, class_declaration, etc.)
 *  2. Fall back to the first named child whose type is a known identifier kind.
 *  3. Return null if nothing is found.
 */
export function extractName(
  node: NameExtractableNode,
  _language: string,
): string | null {
  // 1. Field-based lookup
  if (node.childForFieldName) {
    const nameNode = node.childForFieldName('name');
    if (nameNode?.text) {
      return nameNode.text;
    }
  }

  // 2. Scan named children for an identifier-like node
  if (node.namedChildren) {
    for (const child of node.namedChildren) {
      if (NAME_CHILD_TYPES.includes(child.type) && child.text) {
        return child.text;
      }
    }
  }

  return null;
}
