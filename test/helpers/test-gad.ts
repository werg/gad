import { Gad } from '../../src/gad.js';
import { createTestRepo } from './test-repo.js';
import type { GadInitOptions } from '../../src/types.js';

export interface TestGad {
  gad: Gad;
  repoPath: string;
  cleanup: () => void;
}

export function createTestGad(
  files?: Record<string, string>,
  options?: GadInitOptions,
): TestGad {
  const repo = createTestRepo(files);
  const gad = Gad.init(repo.path, options);

  return {
    gad,
    repoPath: repo.path,
    cleanup: () => {
      gad.close();
      repo.cleanup();
    },
  };
}
