import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setupHooks } from '../../src/setup.js';

// The real gad repo root (where plugin/ lives)
const GAD_REPO_ROOT = resolve(__dirname, '..', '..');

describe('setupHooks', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-setup-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // --- Settings / hooks tests ---

  it('should create .claude/settings.local.json with hooks in the project', () => {
    const projectPath = join(tmpDir, 'my-project');
    mkdirSync(projectPath, { recursive: true });

    const result = setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });

    expect(result.settingsPath).toBe(join(projectPath, '.claude', 'settings.local.json'));
    expect(existsSync(result.settingsPath)).toBe(true);

    const settings = JSON.parse(readFileSync(result.settingsPath, 'utf-8'));
    expect(settings.hooks).toBeDefined();
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.PostToolUse).toHaveLength(1);
  });

  it('should use PATH-based gad-daemon hook commands (not absolute paths)', () => {
    const projectPath = join(tmpDir, 'my-project');
    mkdirSync(projectPath, { recursive: true });

    setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });

    const settings = JSON.parse(readFileSync(join(projectPath, '.claude', 'settings.local.json'), 'utf-8'));

    const preCommand = settings.hooks.PreToolUse[0].hooks[0].command;
    expect(preCommand).toBe('gad-daemon hook pre');

    const postCommand = settings.hooks.PostToolUse[0].hooks[0].command;
    expect(postCommand).toBe('gad-daemon hook post');
  });

  it('should set correct matcher and timeout on hooks', () => {
    const projectPath = join(tmpDir, 'my-project');
    mkdirSync(projectPath, { recursive: true });

    setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });

    const settings = JSON.parse(readFileSync(join(projectPath, '.claude', 'settings.local.json'), 'utf-8'));

    expect(settings.hooks.PreToolUse[0].matcher).toBe('Edit|Write|Read|Bash|Grep|Glob|Agent');
    expect(settings.hooks.PreToolUse[0].hooks[0].type).toBe('command');
    expect(settings.hooks.PreToolUse[0].hooks[0].timeout).toBe(30);
    expect(settings.hooks.PostToolUse[0].hooks[0].type).toBe('command');
    expect(settings.hooks.PostToolUse[0].hooks[0].timeout).toBe(30);
  });

  it('should preserve existing settings when adding hooks', () => {
    const projectPath = join(tmpDir, 'my-project');
    const claudeDir = join(projectPath, '.claude');
    mkdirSync(claudeDir, { recursive: true });

    // Write existing settings
    writeFileSync(join(claudeDir, 'settings.local.json'), JSON.stringify({
      customSetting: 'preserved',
      hooks: {
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [{ type: 'command', command: 'echo existing', timeout: 10 }],
        }],
      },
    }, null, 2));

    setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });

    const settings = JSON.parse(readFileSync(join(claudeDir, 'settings.local.json'), 'utf-8'));

    // Custom setting should be preserved
    expect(settings.customSetting).toBe('preserved');

    // Existing hook should still be there, plus the new gad hook
    expect(settings.hooks.PreToolUse).toHaveLength(2);
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe('echo existing');
    expect(settings.hooks.PreToolUse[1].hooks[0].command).toBe('gad-daemon hook pre');
  });

  it('should be idempotent (calling twice does not duplicate hooks)', () => {
    const projectPath = join(tmpDir, 'my-project');
    mkdirSync(projectPath, { recursive: true });

    const result1 = setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });
    const result2 = setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });

    expect(result1.settingsPath).toBe(result2.settingsPath);

    // First call installs, second does not
    expect(result1.hooksInstalled).toBe(true);
    expect(result2.hooksInstalled).toBe(false);

    const settings = JSON.parse(readFileSync(result1.settingsPath, 'utf-8'));
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.PostToolUse).toHaveLength(1);
  });

  it('should install hooks in the specified projectPath, not the gad repo', () => {
    const projectA = join(tmpDir, 'project-a');
    const projectB = join(tmpDir, 'project-b');
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });

    const resultA = setupHooks({ projectPath: projectA, gadRepoRoot: GAD_REPO_ROOT });
    const resultB = setupHooks({ projectPath: projectB, gadRepoRoot: GAD_REPO_ROOT });

    expect(resultA.settingsPath).toBe(join(projectA, '.claude', 'settings.local.json'));
    expect(resultB.settingsPath).toBe(join(projectB, '.claude', 'settings.local.json'));

    // Both should have hooks
    expect(existsSync(resultA.settingsPath)).toBe(true);
    expect(existsSync(resultB.settingsPath)).toBe(true);

    // Neither should be the gad repo itself
    expect(resultA.settingsPath).not.toContain(GAD_REPO_ROOT);
    expect(resultB.settingsPath).not.toContain(GAD_REPO_ROOT);
  });

  // --- CLAUDE.md tests ---

  it('should create .claude/CLAUDE.md with gad context', () => {
    const projectPath = join(tmpDir, 'my-project');
    mkdirSync(projectPath, { recursive: true });

    const result = setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });

    expect(result.claudeMdUpdated).toBe(true);

    const claudeMdPath = join(projectPath, '.claude', 'CLAUDE.md');
    expect(existsSync(claudeMdPath)).toBe(true);

    const content = readFileSync(claudeMdPath, 'utf-8');
    // Heading and key concepts from the new gad-review-flavored section.
    expect(content).toContain('## gad -- File Modification Tracking');
    expect(content).toContain('.gad/gad.db');
    expect(content).toContain('tracked_files');
    expect(content).toContain('conversation_turns');
    expect(content).toContain('tool_call_mutations');
    expect(content).toContain('Mental model');
    // The new section has no normative-taxonomy queries.
    expect(content).not.toContain("chunk_type = 'constraint'");
    expect(content).not.toContain('semantic_supersedence');
  });

  it('should leave .claude/CLAUDE.md alone when root CLAUDE.md owns the gad section', () => {
    const projectPath = join(tmpDir, 'my-project');
    mkdirSync(projectPath, { recursive: true });

    // Root CLAUDE.md already owns the gad section.
    writeFileSync(
      join(projectPath, 'CLAUDE.md'),
      '# Project\n\n## gad -- File Modification Tracking\n\nUser-managed.\n',
    );

    const result = setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });

    expect(result.claudeMdUpdated).toBe(false);
    // .claude/CLAUDE.md should NOT have been created.
    expect(existsSync(join(projectPath, '.claude', 'CLAUDE.md'))).toBe(false);
    // And we should have warned the user.
    expect(result.warnings.some((w) => w.includes('Root CLAUDE.md mentions gad'))).toBe(true);
  });

  it('should replace a stale gad section in .claude/CLAUDE.md with the current one', () => {
    const projectPath = join(tmpDir, 'my-project');
    const claudeDir = join(projectPath, '.claude');
    mkdirSync(claudeDir, { recursive: true });

    // Existing .claude/CLAUDE.md has a STALE gad section (mimicking an old gad version)
    const stale = `# My Project

Some user notes.

## gad -- File Modification Tracking

This is the OLD constraint-centric template.
\`\`\`bash
SELECT chunk_type FROM semantic_chunks WHERE chunk_type = 'constraint';
\`\`\`

## My other section

Stuff after the gad section.
`;
    writeFileSync(join(claudeDir, 'CLAUDE.md'), stale);

    const result = setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });

    expect(result.claudeMdUpdated).toBe(true);

    const content = readFileSync(join(claudeDir, 'CLAUDE.md'), 'utf-8');
    // User-owned content is preserved.
    expect(content).toContain('# My Project');
    expect(content).toContain('Some user notes.');
    expect(content).toContain('## My other section');
    expect(content).toContain('Stuff after the gad section.');
    // The stale gad body is gone.
    expect(content).not.toContain('OLD constraint-centric template');
    expect(content).not.toContain("chunk_type = 'constraint'");
    // The new gad body is present.
    expect(content).toContain('Mental model');
    expect(content).toContain('conversation_turns');
    // Exactly one gad section, not duplicated.
    const gadHeadings = content.match(/## gad -- File Modification Tracking/g);
    expect(gadHeadings).toHaveLength(1);
  });

  it('should be idempotent on .claude/CLAUDE.md (second run produces byte-identical content)', () => {
    const projectPath = join(tmpDir, 'my-project');
    mkdirSync(projectPath, { recursive: true });

    const r1 = setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });
    expect(r1.claudeMdUpdated).toBe(true);
    const after1 = readFileSync(join(projectPath, '.claude', 'CLAUDE.md'), 'utf-8');

    const r2 = setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });
    expect(r2.claudeMdUpdated).toBe(false);
    const after2 = readFileSync(join(projectPath, '.claude', 'CLAUDE.md'), 'utf-8');

    expect(after2).toBe(after1);
  });

  it('should append gad section to existing .claude/CLAUDE.md without gad content', () => {
    const projectPath = join(tmpDir, 'my-project');
    const claudeDir = join(projectPath, '.claude');
    mkdirSync(claudeDir, { recursive: true });

    // Create existing CLAUDE.md without gad
    writeFileSync(join(claudeDir, 'CLAUDE.md'), '# Project Notes\n\nSome existing content.\n');

    const result = setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });

    expect(result.claudeMdUpdated).toBe(true);

    const content = readFileSync(join(claudeDir, 'CLAUDE.md'), 'utf-8');
    expect(content).toContain('# Project Notes');
    expect(content).toContain('Some existing content.');
    expect(content).toContain('.gad/gad.db');
  });

  // --- SetupResult tests ---

  it('should return pluginPath when plugin directory exists', () => {
    const projectPath = join(tmpDir, 'my-project');
    mkdirSync(projectPath, { recursive: true });

    const result = setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });

    expect(result.pluginPath).toBe(join(GAD_REPO_ROOT, 'plugin'));
  });

  it('should return null pluginPath when plugin directory does not exist', () => {
    const projectPath = join(tmpDir, 'my-project');
    mkdirSync(projectPath, { recursive: true });

    // Use a fake gad root with no plugin dir
    const fakeGadRoot = join(tmpDir, 'fake-gad');
    mkdirSync(fakeGadRoot, { recursive: true });

    const result = setupHooks({ projectPath, gadRepoRoot: fakeGadRoot });

    expect(result.pluginPath).toBeNull();
  });

  it('should return hooksInstalled=true on first call, false on second', () => {
    const projectPath = join(tmpDir, 'my-project');
    mkdirSync(projectPath, { recursive: true });

    const first = setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });
    const second = setupHooks({ projectPath, gadRepoRoot: GAD_REPO_ROOT });

    expect(first.hooksInstalled).toBe(true);
    expect(second.hooksInstalled).toBe(false);
  });

  // --- Plugin content validation tests (validate plugin/ directory contents) ---

  it('should have valid hooks.json in the plugin directory', () => {
    const hooksJson = JSON.parse(readFileSync(join(GAD_REPO_ROOT, 'plugin', 'hooks', 'hooks.json'), 'utf-8'));
    expect(hooksJson.description).toBe('gad — track agentic file modifications');
    expect(hooksJson.hooks).toBeDefined();
    expect(hooksJson.hooks.PreToolUse).toHaveLength(1);
    expect(hooksJson.hooks.PreToolUse[0].hooks[0].type).toBe('command');
    expect(hooksJson.hooks.PreToolUse[0].hooks[0].command).toBe(
      'node ${CLAUDE_PLUGIN_ROOT}/hooks/hook.mjs pre',
    );
    expect(hooksJson.hooks.PreToolUse[0].matcher).toBe('Edit|Write|Read|Bash|Grep|Glob|Agent');
    expect(hooksJson.hooks.PostToolUse).toHaveLength(1);
    expect(hooksJson.hooks.PostToolUse[0].hooks[0].type).toBe('command');
    expect(hooksJson.hooks.PostToolUse[0].hooks[0].command).toBe(
      'node ${CLAUDE_PLUGIN_ROOT}/hooks/hook.mjs post',
    );
    expect(hooksJson.hooks.PreToolUse[0].hooks[0].timeout).toBe(30);
    expect(hooksJson.hooks.PostToolUse[0].hooks[0].timeout).toBe(30);
  });

  it('should have hook.mjs in the plugin directory', () => {
    const hookPath = join(GAD_REPO_ROOT, 'plugin', 'hooks', 'hook.mjs');
    expect(existsSync(hookPath)).toBe(true);

    const content = readFileSync(hookPath, 'utf-8');
    expect(content.startsWith('#!/usr/bin/env node')).toBe(true);
    expect(content).toContain("import { connect } from 'node:net';");
    expect(content).toContain("import { execSync, spawn } from 'node:child_process';");
    expect(content).toContain('async function ensureDaemon()');
    expect(content).toContain('function sendRequest(request)');
    expect(content).toContain("'preToolUse'");
    expect(content).toContain("'postToolUse'");
  });

  it('should have SKILL.md in the plugin directory', () => {
    const skillPath = join(GAD_REPO_ROOT, 'plugin', 'skills', 'gad-context', 'SKILL.md');
    expect(existsSync(skillPath)).toBe(true);

    const content = readFileSync(skillPath, 'utf-8');
    expect(content.startsWith('---\n')).toBe(true);
    expect(content).toContain('name: gad-context');
    expect(content).toContain('version: 1.0.0');
    expect(content).toContain('sqlite3');
    expect(content).toContain('.gad/gad.db');
    expect(content).toContain('tracked_files');
    expect(content).toContain('semantic_chunks');
    expect(content).toContain('parsed_structures');
    expect(content).toContain('plans');
    expect(content).toContain('semantic_relations');
    expect(content).toContain('tool_call_reads');
    expect(content).toContain('tool_call_mutations');
  });

  it('should have command files in the plugin directory', () => {
    const statusPath = join(GAD_REPO_ROOT, 'plugin', 'commands', 'gad-status.md');
    const historyPath = join(GAD_REPO_ROOT, 'plugin', 'commands', 'gad-history.md');
    const contextPath = join(GAD_REPO_ROOT, 'plugin', 'commands', 'gad-context.md');

    expect(existsSync(statusPath)).toBe(true);
    expect(existsSync(historyPath)).toBe(true);
    expect(existsSync(contextPath)).toBe(true);

    const statusContent = readFileSync(statusPath, 'utf-8');
    expect(statusContent).toContain('description: Show gad tracking status');
    expect(statusContent).toContain('allowed-tools: [Bash]');
    expect(statusContent).toContain('sqlite3 .gad/gad.db');

    const historyContent = readFileSync(historyPath, 'utf-8');
    expect(historyContent).toContain('description: Show change history for a file');
    expect(historyContent).toContain('argument-hint: <file-path>');
    expect(historyContent).toContain('$ARGUMENTS');
    expect(historyContent).toContain('file_versions');

    const contextContent = readFileSync(contextPath, 'utf-8');
    expect(contextContent).toContain('description: Show what the agent read before making a change');
    expect(contextContent).toContain('argument-hint: <file-path>');
    expect(contextContent).toContain('$ARGUMENTS');
    expect(contextContent).toContain('tool_call_reads');
  });

  it('should have a plugin manifest', () => {
    const manifestPath = join(GAD_REPO_ROOT, 'plugin', '.claude-plugin', 'plugin.json');
    expect(existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    expect(manifest.name).toBe('gad');
    expect(manifest.version).toBe('0.1.0');
    expect(manifest.description).toContain('agentic file modifications');
  });
});
