import { describe, it, expect } from 'vitest';
import { extractName } from '../../../src/parsing/name-extractor.js';

describe('extractName', () => {
  describe('field-based extraction (childForFieldName)', () => {
    it('should extract name via childForFieldName', () => {
      const node = {
        type: 'function_declaration',
        childForFieldName: (field: string) =>
          field === 'name' ? { text: 'myFunction' } : null,
        namedChildren: [],
      };
      expect(extractName(node, 'typescript')).toBe('myFunction');
    });

    it('should extract class name via childForFieldName', () => {
      const node = {
        type: 'class_declaration',
        childForFieldName: (field: string) =>
          field === 'name' ? { text: 'MyClass' } : null,
        namedChildren: [],
      };
      expect(extractName(node, 'python')).toBe('MyClass');
    });

    it('should skip childForFieldName when it returns null', () => {
      const node = {
        type: 'function_declaration',
        childForFieldName: (_field: string) => null,
        namedChildren: [
          { type: 'identifier', text: 'fallbackName' },
        ],
      };
      expect(extractName(node, 'javascript')).toBe('fallbackName');
    });

    it('should skip childForFieldName when text is empty', () => {
      const node = {
        type: 'function_declaration',
        childForFieldName: (field: string) =>
          field === 'name' ? { text: '' } : null,
        namedChildren: [
          { type: 'identifier', text: 'fallbackName' },
        ],
      };
      expect(extractName(node, 'go')).toBe('fallbackName');
    });
  });

  describe('child-scanning fallback', () => {
    it('should find first identifier child', () => {
      const node = {
        type: 'variable_declarator',
        namedChildren: [
          { type: 'string', text: '"hello"' },
          { type: 'identifier', text: 'myVar' },
        ],
      };
      expect(extractName(node, 'javascript')).toBe('myVar');
    });

    it('should find type_identifier child', () => {
      const node = {
        type: 'class_declaration',
        namedChildren: [
          { type: 'type_identifier', text: 'MyClass' },
          { type: 'class_body', text: '{}' },
        ],
      };
      expect(extractName(node, 'typescript')).toBe('MyClass');
    });

    it('should find property_identifier child', () => {
      const node = {
        type: 'method_definition',
        namedChildren: [
          { type: 'property_identifier', text: 'render' },
          { type: 'statement_block', text: '{}' },
        ],
      };
      expect(extractName(node, 'javascript')).toBe('render');
    });

    it('should prefer the first matching identifier', () => {
      const node = {
        type: 'some_declaration',
        namedChildren: [
          { type: 'identifier', text: 'first' },
          { type: 'identifier', text: 'second' },
        ],
      };
      expect(extractName(node, 'python')).toBe('first');
    });
  });

  describe('returns null when no name found', () => {
    it('should return null for nodes with no children', () => {
      const node = {
        type: 'expression_statement',
      };
      expect(extractName(node, 'python')).toBeNull();
    });

    it('should return null when no identifier children exist', () => {
      const node = {
        type: 'expression_statement',
        childForFieldName: (_field: string) => null,
        namedChildren: [
          { type: 'string', text: '"hello"' },
          { type: 'number', text: '42' },
        ],
      };
      expect(extractName(node, 'javascript')).toBeNull();
    });

    it('should return null for empty named children', () => {
      const node = {
        type: 'expression_statement',
        childForFieldName: (_field: string) => null,
        namedChildren: [],
      };
      expect(extractName(node, 'rust')).toBeNull();
    });
  });
});
