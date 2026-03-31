import type { Gad } from '../../src/gad.js';
import type { RubricCriterion, JudgeVerdict } from './rubric.js';
import { evaluateRubric } from './rubric.js';

export interface EvalScenario {
  name: string;
  description: string;
  files: Record<string, string>;        // pre-populated repo files
  taskPrompt: string;                   // prompt for subject agent (documentation only in mock mode)
  extractionQueries: ExtractionQuery[];
  rubric: RubricCriterion[];
}

export interface ExtractionQuery {
  name: string;
  sql: string;
  params?: unknown[];
}

export interface ExtractedState {
  [queryName: string]: unknown[];
}

/**
 * Extract gad state using SQL queries after a simulated agent run.
 */
export function extractState(gad: Gad, queries: ExtractionQuery[]): ExtractedState {
  const state: ExtractedState = {};
  for (const query of queries) {
    try {
      state[query.name] = gad.query(query.sql, query.params);
    } catch {
      state[query.name] = [];
    }
  }
  return state;
}

/**
 * Default extraction queries that cover all gad tables.
 */
export function defaultExtractionQueries(sessionId?: string): ExtractionQuery[] {
  const queries: ExtractionQuery[] = [
    { name: 'sessions', sql: 'SELECT * FROM sessions' + (sessionId ? ' WHERE id = ?' : ''), params: sessionId ? [sessionId] : undefined },
    { name: 'tool_calls', sql: 'SELECT * FROM tool_calls ORDER BY id' },
    { name: 'reads', sql: 'SELECT tcr.*, tc.tool_name, tc.started_at FROM tool_call_reads tcr JOIN tool_calls tc ON tcr.tool_call_id = tc.id ORDER BY tc.id' },
    { name: 'mutations', sql: 'SELECT tcm.*, tc.tool_name, tc.started_at FROM tool_call_mutations tcm JOIN tool_calls tc ON tcm.tool_call_id = tc.id ORDER BY tc.id' },
    { name: 'file_versions', sql: 'SELECT * FROM file_versions ORDER BY recorded_at' },
    { name: 'tracked_files', sql: 'SELECT * FROM tracked_files' },
    { name: 'parsed_structures', sql: 'SELECT * FROM parsed_structures ORDER BY id' },
    { name: 'semantic_chunks', sql: 'SELECT * FROM semantic_chunks' },
    { name: 'semantic_chunk_mentions', sql: 'SELECT * FROM semantic_chunk_mentions' },
    { name: 'semantic_relations', sql: 'SELECT * FROM semantic_relations' },
    { name: 'plans', sql: 'SELECT * FROM plans ORDER BY created_at' },
    { name: 'conversation_turns', sql: 'SELECT * FROM conversation_turns ORDER BY session_id, turn_index' },
  ];
  return queries;
}

/**
 * Run a full evaluation: extract state, evaluate rubric, return verdict.
 */
export function evaluate(
  gad: Gad,
  scenario: EvalScenario,
  scorers: Record<string, () => number>,
): { state: ExtractedState; verdict: JudgeVerdict } {
  const state = extractState(gad, scenario.extractionQueries);
  const verdict = evaluateRubric(scenario.rubric, scorers);
  return { state, verdict };
}
