import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export function setupHooks(opts?: { pluginDir?: string }): string {
  const pluginDir = opts?.pluginDir ?? join(homedir(), '.claude', 'plugins', 'gad');
  const hooksDir = join(pluginDir, 'hooks');

  mkdirSync(hooksDir, { recursive: true });

  // Write hooks.json
  const hooksConfig = {
    description: 'gad file tracking hooks',
    hooks: {
      PreToolUse: [
        {
          hooks: [
            {
              type: 'command',
              command: 'gad-daemon hook pre',
              timeout: 30,
            },
          ],
          matcher: 'Edit|Write|Read|Bash|Grep|Glob|Agent',
        },
      ],
      PostToolUse: [
        {
          hooks: [
            {
              type: 'command',
              command: 'gad-daemon hook post',
              timeout: 30,
            },
          ],
        },
      ],
    },
  };

  writeFileSync(join(hooksDir, 'hooks.json'), JSON.stringify(hooksConfig, null, 2));

  return pluginDir;
}
