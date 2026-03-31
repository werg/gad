import { describe, it, expect } from 'vitest';
import { evaluateRubric, type RubricCriterion } from '../../helpers/rubric.js';

describe('evaluateRubric', () => {
  const baseCriteria: RubricCriterion[] = [
    { id: 'c1', name: 'Criterion 1', description: 'First', weight: 0.5, passingScore: 3, evaluationHint: 'hint 1' },
    { id: 'c2', name: 'Criterion 2', description: 'Second', weight: 0.5, passingScore: 4, evaluationHint: 'hint 2' },
  ];

  it('returns overallPass true when all scorers meet passing thresholds', () => {
    const scorers = {
      c1: () => 5,
      c2: () => 4,
    };

    const verdict = evaluateRubric(baseCriteria, scorers);

    expect(verdict.overallPass).toBe(true);
    expect(verdict.criteria).toHaveLength(2);
    expect(verdict.criteria.every(c => c.pass)).toBe(true);
    expect(verdict.reasoning).toBe('All criteria passed');
  });

  it('returns overallPass false when one scorer is below threshold', () => {
    const scorers = {
      c1: () => 5,
      c2: () => 2, // below passingScore of 4
    };

    const verdict = evaluateRubric(baseCriteria, scorers);

    expect(verdict.overallPass).toBe(false);
    expect(verdict.criteria[0].pass).toBe(true);
    expect(verdict.criteria[1].pass).toBe(false);
    expect(verdict.criteria[1].reasoning).toContain('Score 2 below threshold 4');
    expect(verdict.reasoning).toContain('c2');
  });

  it('computes correct weighted overall score', () => {
    const criteria: RubricCriterion[] = [
      { id: 'a', name: 'A', description: 'A', weight: 0.3, passingScore: 1, evaluationHint: '' },
      { id: 'b', name: 'B', description: 'B', weight: 0.7, passingScore: 1, evaluationHint: '' },
    ];
    const scorers = {
      a: () => 2,
      b: () => 4,
    };

    const verdict = evaluateRubric(criteria, scorers);

    // weighted: (2*0.3 + 4*0.7) / (0.3 + 0.7) = (0.6 + 2.8) / 1.0 = 3.4
    expect(verdict.overallScore).toBeCloseTo(3.4, 5);
  });

  it('clamps scores to 1-5 range', () => {
    const criteria: RubricCriterion[] = [
      { id: 'low', name: 'Low', description: 'Low', weight: 0.5, passingScore: 1, evaluationHint: '' },
      { id: 'high', name: 'High', description: 'High', weight: 0.5, passingScore: 1, evaluationHint: '' },
    ];
    const scorers = {
      low: () => -10,  // should clamp to 1
      high: () => 100, // should clamp to 5
    };

    const verdict = evaluateRubric(criteria, scorers);

    expect(verdict.criteria[0].score).toBe(1);
    expect(verdict.criteria[1].score).toBe(5);
    // weighted: (1*0.5 + 5*0.5) / 1.0 = 3.0
    expect(verdict.overallScore).toBeCloseTo(3.0, 5);
  });

  it('defaults to score 1 when no scorer is provided for a criterion', () => {
    const scorers = {
      c1: () => 5,
      // c2 is missing
    };

    const verdict = evaluateRubric(baseCriteria, scorers);

    expect(verdict.criteria[1].score).toBe(1);
    expect(verdict.criteria[1].pass).toBe(false); // 1 < passingScore 4
    expect(verdict.overallPass).toBe(false);
  });
});
