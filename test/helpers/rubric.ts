export interface RubricCriterion {
  id: string;
  name: string;
  description: string;
  weight: number;           // 0.0 to 1.0
  passingScore: number;     // minimum score (1-5) to pass
  evaluationHint: string;   // guidance for judge on what to look for
}

export interface JudgeVerdict {
  overallPass: boolean;
  overallScore: number;     // weighted average, 1.0-5.0
  criteria: CriterionResult[];
  reasoning: string;
}

export interface CriterionResult {
  id: string;
  score: number;            // 1-5
  pass: boolean;
  evidence: string;         // specific evidence from extracted state
  reasoning: string;
}

/**
 * Evaluate criteria programmatically (without a judge agent).
 * Each criterion gets a scorer function that returns 1-5.
 */
export function evaluateRubric(
  criteria: RubricCriterion[],
  scorers: Record<string, () => number>,
): JudgeVerdict {
  const results: CriterionResult[] = [];
  let weightedSum = 0;
  let totalWeight = 0;

  for (const criterion of criteria) {
    const scorer = scorers[criterion.id];
    const score = scorer ? Math.min(5, Math.max(1, scorer())) : 1;
    const pass = score >= criterion.passingScore;

    results.push({
      id: criterion.id,
      score,
      pass,
      evidence: '',
      reasoning: pass ? 'Passed' : `Score ${score} below threshold ${criterion.passingScore}`,
    });

    weightedSum += score * criterion.weight;
    totalWeight += criterion.weight;
  }

  const overallScore = totalWeight > 0 ? weightedSum / totalWeight : 0;
  const overallPass = results.every(r => r.pass);

  return {
    overallPass,
    overallScore,
    criteria: results,
    reasoning: overallPass ? 'All criteria passed' : `Failed criteria: ${results.filter(r => !r.pass).map(r => r.id).join(', ')}`,
  };
}
