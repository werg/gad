import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, lstatSync, symlinkSync, writeFileSync, readlinkSync } from 'node:fs';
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

  it('should create a symlink to the plugin directory', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    const result = setupHooks({ pluginDir, gadRepoRoot: GAD_REPO_ROOT });

    expect(result).toBe(pluginDir);

    // Verify it's a symlink
    const stat = lstatSync(pluginDir);
    expect(stat.isSymbolicLink()).toBe(true);

    // Verify the symlink points to the right place
    const target = readlinkSync(pluginDir);
    expect(resolve(target)).toBe(resolve(join(GAD_REPO_ROOT, 'plugin')));
  });

  it('should make plugin contents accessible through the symlink', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir, gadRepoRoot: GAD_REPO_ROOT });

    expect(existsSync(join(pluginDir, 'hooks', 'hooks.json'))).toBe(true);
    expect(existsSync(join(pluginDir, 'hooks', 'hook.mjs'))).toBe(true);
    expect(existsSync(join(pluginDir, 'skills', 'gad-context', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(pluginDir, 'commands', 'gad-status.md'))).toBe(true);
    expect(existsSync(join(pluginDir, 'commands', 'gad-history.md'))).toBe(true);
    expect(existsSync(join(pluginDir, 'commands', 'gad-context.md'))).toBe(true);
  });

  it('should be idempotent (calling twice is a no-op)', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');

    const result1 = setupHooks({ pluginDir, gadRepoRoot: GAD_REPO_ROOT });
    const result2 = setupHooks({ pluginDir, gadRepoRoot: GAD_REPO_ROOT });

    expect(result1).toBe(pluginDir);
    expect(result2).toBe(pluginDir);

    // Still a symlink pointing to the right place
    const stat = lstatSync(pluginDir);
    expect(stat.isSymbolicLink()).toBe(true);
    const target = readlinkSync(pluginDir);
    expect(resolve(target)).toBe(resolve(join(GAD_REPO_ROOT, 'plugin')));
  });

  it('should replace a regular directory with a symlink', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');

    // Create a regular directory with some content (simulating old embedded plugin)
    mkdirSync(join(pluginDir, 'hooks'), { recursive: true });
    writeFileSync(join(pluginDir, 'hooks', 'hooks.json'), '{"old": true}');

    // Verify it's a regular directory
    expect(lstatSync(pluginDir).isDirectory()).toBe(true);
    expect(lstatSync(pluginDir).isSymbolicLink()).toBe(false);

    // setupHooks should replace it with a symlink
    setupHooks({ pluginDir, gadRepoRoot: GAD_REPO_ROOT });

    const stat = lstatSync(pluginDir);
    expect(stat.isSymbolicLink()).toBe(true);
    const target = readlinkSync(pluginDir);
    expect(resolve(target)).toBe(resolve(join(GAD_REPO_ROOT, 'plugin')));
  });

  it('should replace a wrong-target symlink', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    const wrongTarget = join(tmpDir, 'wrong-target');

    // Create a directory for the wrong target
    mkdirSync(wrongTarget, { recursive: true });

    // Create parent for the symlink
    mkdirSync(join(pluginDir, '..'), { recursive: true });

    // Create a symlink pointing to the wrong target
    symlinkSync(wrongTarget, pluginDir);
    expect(lstatSync(pluginDir).isSymbolicLink()).toBe(true);
    expect(resolve(readlinkSync(pluginDir))).toBe(resolve(wrongTarget));

    // setupHooks should replace it
    setupHooks({ pluginDir, gadRepoRoot: GAD_REPO_ROOT });

    const stat = lstatSync(pluginDir);
    expect(stat.isSymbolicLink()).toBe(true);
    const target = readlinkSync(pluginDir);
    expect(resolve(target)).toBe(resolve(join(GAD_REPO_ROOT, 'plugin')));
  });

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

  it('should throw if plugin source directory does not exist', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    const fakeRoot = join(tmpDir, 'nonexistent-repo');

    expect(() => setupHooks({ pluginDir, gadRepoRoot: fakeRoot })).toThrow(
      /Plugin source not found/,
    );
  });

  it('should create parent directories for the plugin target', () => {
    const pluginDir = join(tmpDir, 'deeply', 'nested', 'path', 'plugins', 'gad');
    setupHooks({ pluginDir, gadRepoRoot: GAD_REPO_ROOT });

    expect(lstatSync(pluginDir).isSymbolicLink()).toBe(true);
  });
});
