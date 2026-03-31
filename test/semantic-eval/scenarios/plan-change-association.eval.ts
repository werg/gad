import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestGad, type TestGad } from '../../helpers/test-gad.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

describe('Plan-to-Change Traceability', () => {
  let ctx: TestGad;

  beforeEach(() => {
    ctx = createTestGad({
      'src/auth.ts': [
        'export function login(user: string, pass: string): boolean {',
        '  return user === "admin" && pass === "secret";',
        '}',
      ].join('\n'),
    });
  });

  afterEach(() => ctx.cleanup());

  it('plan and changes share the same session and plan is queryable', () => {
    const { gad, repoPath } = ctx;
    const session = gad.createSession({ source: 'claude_code' });

    // Record a plan in this session
    const plan = gad.recordPlan({
      content: 'Refactor auth module to use bcrypt for password hashing',
      title: 'Auth Refactor Plan',
      sessionId: session.id,
    });

    expect(plan.sessionId).toBe(session.id);
    expect(plan.title).toBe('Auth Refactor Plan');

    // Simulate: agent reads auth.ts then edits it
    const readHandle = gad.beginToolCall({ sessionId: session.id, toolName: 'Read' });
    const snapshot = gad.snapshotFile('src/auth.ts');
    const content = gad.getFileContent(snapshot.contentHash)!;
    const readHash = gad.blobs.store(content);
    readHandle.recordRead({
      readType: 'file',
      filePath: 'src/auth.ts',
      contentHash: readHash,
    });
    readHandle.complete();

    const newContent = [
      'import { hashSync, compareSync } from "bcrypt";',
      'export function login(user: string, pass: string): boolean {',
      '  const stored = getStoredHash(user);',
      '  return compareSync(pass, stored);',
      '}',
    ].join('\n');
    writeFileSync(join(repoPath, 'src/auth.ts'), newContent);

    const editHandle = gad.beginToolCall({
      sessionId: session.id,
      toolName: 'Edit',
      isMutation: true,
    });
    const afterHash = gad.blobs.store(newContent);
    editHandle.recordMutation({
      filePath: 'src/auth.ts',
      beforeHash: readHash,
      afterHash,
      mutationType: 'edit',
    });
    editHandle.complete();

    // Verify: plan is in active plans
    const activePlans = gad.getActivePlans();
    expect(activePlans.length).toBeGreaterThan(0);
    expect(activePlans.some((p) => p.id === plan.id)).toBe(true);

    // Verify: plan and tool calls share the same session
    const toolCalls = gad.toolCalls.getToolCalls(session.id);
    expect(toolCalls.length).toBe(2); // read + edit
    expect(toolCalls.every((tc) => tc.sessionId === session.id)).toBe(true);
    expect(plan.sessionId).toBe(session.id);
  });

  it('plan supersedence creates a queryable chain', () => {
    const { gad } = ctx;
    const session = gad.createSession({ source: 'claude_code' });

    const plan1 = gad.recordPlan({
      content: 'Version 1: Use bcrypt',
      title: 'Auth Plan v1',
      sessionId: session.id,
    });

    const plan2 = gad.recordPlan({
      content: 'Version 2: Use argon2 instead of bcrypt',
      title: 'Auth Plan v2',
      sessionId: session.id,
    });

    gad.supersedePlan(plan1.id, plan2.id);

    // Active plans should only show v2
    const active = gad.getActivePlans();
    expect(active.some((p) => p.id === plan1.id)).toBe(false);
    expect(active.some((p) => p.id === plan2.id)).toBe(true);

    // Plan chain should include both
    const chain = gad.getPlanChain(plan1.id);
    expect(chain.length).toBe(2);
    expect(chain[0].id).toBe(plan1.id);
    expect(chain[1].id).toBe(plan2.id);
  });

  it('plan content is stored in blobs and retrievable', () => {
    const { gad } = ctx;

    const plan = gad.recordPlan({
      content: 'Detailed plan with multiple steps',
      title: 'Test Plan',
    });

    expect(plan.contentHash).toBeTruthy();
    expect(gad.blobs.exists(plan.contentHash)).toBe(true);

    const retrieved = gad.getFileContent(plan.contentHash);
    expect(retrieved).toBe('Detailed plan with multiple steps');
  });
});
