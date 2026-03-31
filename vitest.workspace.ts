import { defineWorkspace } from 'vitest/config';

export default defineWorkspace([
  {
    test: {
      name: 'unit',
      include: ['test/unit/**/*.test.ts'],
      testTimeout: 5_000,
    },
  },
  {
    test: {
      name: 'integration',
      include: ['test/integration/**/*.test.ts'],
      testTimeout: 30_000,
    },
  },
  {
    test: {
      name: 'sdk',
      include: ['test/sdk/**/*.test.ts'],
      testTimeout: 120_000,
    },
  },
  {
    test: {
      name: 'cli-hooks',
      include: ['test/cli-hooks/**/*.test.ts'],
      testTimeout: 60_000,
    },
  },
  {
    test: {
      name: 'semantic-eval',
      include: ['test/semantic-eval/**/*.eval.ts'],
      testTimeout: 600_000,
    },
  },
]);
