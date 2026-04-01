import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setupHooks } from '../../src/setup.js';

describe('setupHooks', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gad-setup-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should create plugin directory structure', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    const result = setupHooks({ pluginDir });

    expect(result).toBe(pluginDir);
    expect(existsSync(join(pluginDir, 'hooks'))).toBe(true);
    expect(existsSync(join(pluginDir, 'hooks', 'hooks.json'))).toBe(true);
    expect(existsSync(join(pluginDir, 'hooks', 'hook.mjs'))).toBe(true);
    expect(existsSync(join(pluginDir, 'skills', 'gad-context'))).toBe(true);
    expect(existsSync(join(pluginDir, 'commands'))).toBe(true);
  });

  it('should write valid hooks.json', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const hooksJson = JSON.parse(readFileSync(join(pluginDir, 'hooks', 'hooks.json'), 'utf-8'));
    expect(hooksJson.description).toBe('gad — track agentic file modifications');
    expect(hooksJson.hooks).toBeDefined();
  });

  it('should include PreToolUse hooks referencing hook.mjs', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const hooksJson = JSON.parse(readFileSync(join(pluginDir, 'hooks', 'hooks.json'), 'utf-8'));
    expect(hooksJson.hooks.PreToolUse).toHaveLength(1);
    expect(hooksJson.hooks.PreToolUse[0].hooks[0].type).toBe('command');
    expect(hooksJson.hooks.PreToolUse[0].hooks[0].command).toBe(
      'node ${CLAUDE_PLUGIN_ROOT}/hooks/hook.mjs pre',
    );
    expect(hooksJson.hooks.PreToolUse[0].matcher).toBe('Edit|Write|Read|Bash|Grep|Glob|Agent');
  });

  it('should include PostToolUse hooks referencing hook.mjs', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const hooksJson = JSON.parse(readFileSync(join(pluginDir, 'hooks', 'hooks.json'), 'utf-8'));
    expect(hooksJson.hooks.PostToolUse).toHaveLength(1);
    expect(hooksJson.hooks.PostToolUse[0].hooks[0].type).toBe('command');
    expect(hooksJson.hooks.PostToolUse[0].hooks[0].command).toBe(
      'node ${CLAUDE_PLUGIN_ROOT}/hooks/hook.mjs post',
    );
  });

  it('should set timeout on hooks', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const hooksJson = JSON.parse(readFileSync(join(pluginDir, 'hooks', 'hooks.json'), 'utf-8'));
    expect(hooksJson.hooks.PreToolUse[0].hooks[0].timeout).toBe(30);
    expect(hooksJson.hooks.PostToolUse[0].hooks[0].timeout).toBe(30);
  });

  it('should use custom pluginDir', () => {
    const customDir = join(tmpDir, 'custom', 'location');
    const result = setupHooks({ pluginDir: customDir });

    expect(result).toBe(customDir);
    expect(existsSync(join(customDir, 'hooks', 'hooks.json'))).toBe(true);
    expect(existsSync(join(customDir, 'hooks', 'hook.mjs'))).toBe(true);
  });

  it('should be idempotent (overwrite on re-run)', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });
    setupHooks({ pluginDir });

    const hooksJson = JSON.parse(readFileSync(join(pluginDir, 'hooks', 'hooks.json'), 'utf-8'));
    expect(hooksJson.hooks.PreToolUse).toHaveLength(1);
    expect(hooksJson.hooks.PostToolUse).toHaveLength(1);
  });

  it('should create hook.mjs as valid JavaScript', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const hookContent = readFileSync(join(pluginDir, 'hooks', 'hook.mjs'), 'utf-8');
    // Should start with shebang
    expect(hookContent.startsWith('#!/usr/bin/env node')).toBe(true);
    // Should contain essential imports
    expect(hookContent).toContain("import { connect } from 'node:net';");
    expect(hookContent).toContain("import { execSync, spawn } from 'node:child_process';");
    expect(hookContent).toContain("import { existsSync } from 'node:fs';");
    // Should contain the main logic functions
    expect(hookContent).toContain('async function ensureDaemon()');
    expect(hookContent).toContain('function sendRequest(request)');
    // Should reference preToolUse and postToolUse
    expect(hookContent).toContain("'preToolUse'");
    expect(hookContent).toContain("'postToolUse'");
    // Should have proper newline escaping in socket writes
    expect(hookContent).toContain("'\\n'");
  });

  it('should create SKILL.md with correct frontmatter', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const skillPath = join(pluginDir, 'skills', 'gad-context', 'SKILL.md');
    expect(existsSync(skillPath)).toBe(true);

    const content = readFileSync(skillPath, 'utf-8');
    // Should have YAML frontmatter
    expect(content.startsWith('---\n')).toBe(true);
    expect(content).toContain('name: gad-context');
    expect(content).toContain('version: 1.0.0');
    // Should have content about querying the database
    expect(content).toContain('sqlite3 .gad/gad.db');
    expect(content).toContain('tracked_files');
    expect(content).toContain('semantic_chunks');
  });

  it('should create gad-status command', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const cmdPath = join(pluginDir, 'commands', 'gad-status.md');
    expect(existsSync(cmdPath)).toBe(true);

    const content = readFileSync(cmdPath, 'utf-8');
    expect(content).toContain('description: Show gad tracking status');
    expect(content).toContain('allowed-tools: [Bash]');
    expect(content).toContain('sqlite3 .gad/gad.db');
  });

  it('should create gad-history command', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const cmdPath = join(pluginDir, 'commands', 'gad-history.md');
    expect(existsSync(cmdPath)).toBe(true);

    const content = readFileSync(cmdPath, 'utf-8');
    expect(content).toContain('description: Show change history for a file');
    expect(content).toContain('argument-hint: <file-path>');
    expect(content).toContain('$ARGUMENTS');
    expect(content).toContain('file_versions');
  });

  it('should create gad-context command', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const cmdPath = join(pluginDir, 'commands', 'gad-context.md');
    expect(existsSync(cmdPath)).toBe(true);

    const content = readFileSync(cmdPath, 'utf-8');
    expect(content).toContain('description: Show what the agent read before making a change');
    expect(content).toContain('argument-hint: <file-path>');
    expect(content).toContain('$ARGUMENTS');
    expect(content).toContain('tool_call_reads');
  });

  it('should reference hook.mjs in hooks.json correctly', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const hooksJson = JSON.parse(readFileSync(join(pluginDir, 'hooks', 'hooks.json'), 'utf-8'));

    // Both PreToolUse and PostToolUse should reference hook.mjs
    const preCmd = hooksJson.hooks.PreToolUse[0].hooks[0].command;
    const postCmd = hooksJson.hooks.PostToolUse[0].hooks[0].command;

    expect(preCmd).toContain('hook.mjs');
    expect(postCmd).toContain('hook.mjs');

    // Both should use ${CLAUDE_PLUGIN_ROOT}
    expect(preCmd).toContain('${CLAUDE_PLUGIN_ROOT}');
    expect(postCmd).toContain('${CLAUDE_PLUGIN_ROOT}');
  });
});
