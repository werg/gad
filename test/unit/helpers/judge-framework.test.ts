import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';
import { extractState, defaultExtractionQueries, evaluate, type ExtractionQuery } from '../../helpers/judge-framework.js';
import type { RubricCriterion } from '../../helpers/rubric.js';

describe('judge-framework', () => {
  let ctx: TestGad;

  beforeEach(() => {
    ctx = createTestGad({
      'src/app.ts': 'export const app = "hello";',
    });
  });

  afterEach(() => ctx.cleanup());

  describe('extractState', () => {
    it('runs SQL queries against a real gad DB and returns results', () => {
      const { gad } = ctx;
      const session = gad.createSession({ source: 'test' });

      const queries: ExtractionQuery[] = [
        { name: 'sessions', sql: 'SELECT * FROM sessions WHERE id = ?', params: [session.id] },
        { name: 'tool_calls', sql: 'SELECT * FROM tool_calls' },
      ];

      const state = extractState(gad, queries);

      expect(state.sessions).toHaveLength(1);
      expect((state.sessions[0] as { id: string }).id).toBe(session.id);
      expect(state.tool_calls).toHaveLength(0);
    });

    it('returns empty array for queries that fail', () => {
      const { gad } = ctx;

      const queries: ExtractionQuery[] = [
        { name: 'bad_query', sql: 'SELECT * FROM nonexistent_table' },
      ];

      const state = extractState(gad, queries);

      expect(state.bad_query).toEqual([]);
    });
  });

  describe('defaultExtractionQueries', () => {
    it('returns queries covering all expected table names', () => {
      const queries = defaultExtractionQueries();

      const expectedNames = [
        'sessions', 'tool_calls', 'reads', 'mutations',
        'file_versions', 'tracked_files', 'parsed_structures',
        'semantic_chunks', 'semantic_chunk_mentions',
        'semantic_relations', 'plans', 'conversation_turns',
      ];

      const queryNames = queries.map(q => q.name);
      for (const name of expectedNames) {
        expect(queryNames).toContain(name);
      }
    });

    it('filters sessions by id when sessionId is provided', () => {
      const queries = defaultExtractionQueries('test-session-123');
      const sessionQuery = queries.find(q => q.name === 'sessions');

      expect(sessionQuery).toBeDefined();
      expect(sessionQuery!.sql).toContain('WHERE id = ?');
      expect(sessionQuery!.params).toEqual(['test-session-123']);
    });
  });

  describe('evaluate', () => {
    it('returns both state and verdict', () => {
      const { gad } = ctx;
      gad.createSession({ source: 'test' });

      const rubric: RubricCriterion[] = [
        { id: 'has-session', name: 'Has Session', description: 'A session exists', weight: 1.0, passingScore: 3, evaluationHint: '' },
      ];

      const scenario = {
        name: 'test-scenario',
        description: 'Test',
        files: { 'src/app.ts': 'export const app = "hello";' },
        taskPrompt: 'Test prompt',
        extractionQueries: defaultExtractionQueries(),
        rubric,
      };

      const scorers = {
        'has-session': () => 5,
      };

      const result = evaluate(gad, scenario, scorers);

      expect(result.state).toBeDefined();
      expect(result.state.sessions).toBeDefined();
      expect((result.state.sessions as unknown[]).length).toBeGreaterThan(0);
      expect(result.verdict).toBeDefined();
      expect(result.verdict.overallPass).toBe(true);
      expect(result.verdict.overallScore).toBe(5);
    });
  });
});
