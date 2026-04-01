import { existsSync, lstatSync, readlinkSync, symlinkSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

function getGadRepoRoot(): string {
  // src/setup.ts → repo root is ../
  return resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
}

export function setupHooks(opts?: { pluginDir?: string; gadRepoRoot?: string }): string {
  const gadRepoRoot = opts?.gadRepoRoot ?? getGadRepoRoot();
  const pluginSource = join(gadRepoRoot, 'plugin');
  const pluginTarget = opts?.pluginDir ?? join(homedir(), '.claude', 'plugins', 'gad');

  // Verify plugin source exists
  if (!existsSync(pluginSource)) {
    throw new Error(`Plugin source not found at ${pluginSource}. Is this a gad repository?`);
  }

  // Check current state — use lstatSync to detect symlinks (even dangling ones)
  let stat;
  try {
    stat = lstatSync(pluginTarget);
  } catch {
    // Nothing exists at pluginTarget — proceed to create symlink
    stat = null;
  }

  if (stat) {
    if (stat.isSymbolicLink()) {
      const currentTarget = readlinkSync(pluginTarget);
      if (resolve(currentTarget) === resolve(pluginSource)) {
        return pluginTarget; // Already correctly linked
      }
      // Points elsewhere — remove and relink
      rmSync(pluginTarget);
    } else {
      // Regular directory (old generated plugin) — remove and replace
      rmSync(pluginTarget, { recursive: true });
    }
  }

  // Ensure parent directory exists
  mkdirSync(join(pluginTarget, '..'), { recursive: true });

  // Create symlink
  symlinkSync(pluginSource, pluginTarget);

  return pluginTarget;
}
