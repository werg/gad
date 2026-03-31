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
  });

  it('should write valid hooks.json', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const hooksJson = JSON.parse(readFileSync(join(pluginDir, 'hooks', 'hooks.json'), 'utf-8'));
    expect(hooksJson.description).toBe('gad file tracking hooks');
    expect(hooksJson.hooks).toBeDefined();
  });

  it('should include PreToolUse hooks', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const hooksJson = JSON.parse(readFileSync(join(pluginDir, 'hooks', 'hooks.json'), 'utf-8'));
    expect(hooksJson.hooks.PreToolUse).toHaveLength(1);
    expect(hooksJson.hooks.PreToolUse[0].hooks[0].type).toBe('command');
    expect(hooksJson.hooks.PreToolUse[0].hooks[0].command).toBe('gad-daemon hook pre');
    expect(hooksJson.hooks.PreToolUse[0].matcher).toBe('Edit|Write|Read|Bash|Grep|Glob|Agent');
  });

  it('should include PostToolUse hooks', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });

    const hooksJson = JSON.parse(readFileSync(join(pluginDir, 'hooks', 'hooks.json'), 'utf-8'));
    expect(hooksJson.hooks.PostToolUse).toHaveLength(1);
    expect(hooksJson.hooks.PostToolUse[0].hooks[0].type).toBe('command');
    expect(hooksJson.hooks.PostToolUse[0].hooks[0].command).toBe('gad-daemon hook post');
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
  });

  it('should be idempotent (overwrite on re-run)', () => {
    const pluginDir = join(tmpDir, 'plugins', 'gad');
    setupHooks({ pluginDir });
    setupHooks({ pluginDir });

    const hooksJson = JSON.parse(readFileSync(join(pluginDir, 'hooks', 'hooks.json'), 'utf-8'));
    expect(hooksJson.hooks.PreToolUse).toHaveLength(1);
    expect(hooksJson.hooks.PostToolUse).toHaveLength(1);
  });
});
