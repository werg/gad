import { describe, it, expect, afterEach } from 'vitest';
import { createTestGad } from '../helpers/test-gad.js';
import type { TestGad } from '../helpers/test-gad.js';

describe('Plan lifecycle integration', () => {
  let t: TestGad;

  afterEach(() => {
    t?.cleanup();
  });

  it('should create plans and supersede them in a chain A -> B -> C', () => {
    t = createTestGad();
    const { gad } = t;

    const planA = gad.recordPlan({
      content: 'Plan A: Initial approach - use REST API',
      title: 'Plan A',
    });
    const planB = gad.recordPlan({
      content: 'Plan B: Switch to GraphQL for better flexibility',
      title: 'Plan B',
    });
    const planC = gad.recordPlan({
      content: 'Plan C: Hybrid approach with REST + GraphQL',
      title: 'Plan C',
    });

    // Supersede A with B
    gad.supersedePlan(planA.id, planB.id);
    // Supersede B with C
    gad.supersedePlan(planB.id, planC.id);

    // getActivePlans should return only C
    const active = gad.getActivePlans();
    expect(active).toHaveLength(1);
    expect(active[0].id).toBe(planC.id);
    expect(active[0].title).toBe('Plan C');
  });

  it('should traverse the full chain from any plan in the chain', () => {
    t = createTestGad();
    const { gad } = t;

    const planA = gad.recordPlan({ content: 'Alpha plan', title: 'Alpha' });
    const planB = gad.recordPlan({ content: 'Beta plan', title: 'Beta' });
    const planC = gad.recordPlan({ content: 'Gamma plan', title: 'Gamma' });

    gad.supersedePlan(planA.id, planB.id);
    gad.supersedePlan(planB.id, planC.id);

    // getPlanChain from planA should return all three
    const chainFromA = gad.getPlanChain(planA.id);
    expect(chainFromA).toHaveLength(3);
    expect(chainFromA[0].id).toBe(planA.id);
    expect(chainFromA[1].id).toBe(planB.id);
    expect(chainFromA[2].id).toBe(planC.id);

    // getPlanChain from planB (middle) should also return all three
    const chainFromB = gad.getPlanChain(planB.id);
    expect(chainFromB).toHaveLength(3);

    // getPlanChain from planC should also return all three
    const chainFromC = gad.getPlanChain(planC.id);
    expect(chainFromC).toHaveLength(3);
  });

  it('should handle independent plans that are not in any chain', () => {
    t = createTestGad();
    const { gad } = t;

    const planX = gad.recordPlan({ content: 'Independent plan X', title: 'X' });
    const planY = gad.recordPlan({ content: 'Independent plan Y', title: 'Y' });
    const planZ = gad.recordPlan({ content: 'Independent plan Z', title: 'Z' });

    // Supersede X with Y, but leave Z independent
    gad.supersedePlan(planX.id, planY.id);

    const active = gad.getActivePlans();
    expect(active).toHaveLength(2);
    const activeIds = active.map((p) => p.id);
    expect(activeIds).toContain(planY.id);
    expect(activeIds).toContain(planZ.id);
    expect(activeIds).not.toContain(planX.id);

    // Chain for X should be [X, Y]
    const chainX = gad.getPlanChain(planX.id);
    expect(chainX).toHaveLength(2);

    // Chain for Z should be just [Z]
    const chainZ = gad.getPlanChain(planZ.id);
    expect(chainZ).toHaveLength(1);
    expect(chainZ[0].id).toBe(planZ.id);
  });

  it('should associate plans with sessions and tool calls', () => {
    t = createTestGad();
    const { gad } = t;

    const session = gad.createSession({ source: 'plan-session' });
    const turn = gad.recordTurn({
      sessionId: session.id,
      role: 'assistant',
      content: 'Here is my plan...',
      turnIndex: 0,
    });
    const handle = gad.beginToolCall({
      sessionId: session.id,
      turnId: turn.id,
      toolName: 'Plan',
    });
    handle.complete();

    const plan = gad.recordPlan({
      content: 'Plan linked to session',
      title: 'Session Plan',
      sessionId: session.id,
      toolCallId: handle.id,
    });

    expect(plan.sessionId).toBe(session.id);
    expect(plan.toolCallId).toBe(handle.id);

    // Verify through direct query
    const rows = gad.query<{ session_id: string; tool_call_id: number }>(
      'SELECT session_id, tool_call_id FROM plans WHERE id = ?',
      [plan.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].session_id).toBe(session.id);
    expect(rows[0].tool_call_id).toBe(handle.id);
  });
});
