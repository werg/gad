import { describe, it, expect } from 'vitest';
import { detectLanguage, getSupportedLanguages } from '../../../src/parsing/languages.js';

describe('detectLanguage', () => {
  it('should detect TypeScript files', () => {
    expect(detectLanguage('src/index.ts')).toBe('typescript');
  });

  it('should detect TSX files', () => {
    expect(detectLanguage('components/App.tsx')).toBe('tsx');
  });

  it('should detect JavaScript files', () => {
    expect(detectLanguage('lib/utils.js')).toBe('javascript');
  });

  it('should detect JSX as javascript', () => {
    expect(detectLanguage('components/Button.jsx')).toBe('javascript');
  });

  it('should detect Python files', () => {
    expect(detectLanguage('scripts/main.py')).toBe('python');
  });

  it('should detect Rust files', () => {
    expect(detectLanguage('src/main.rs')).toBe('rust');
  });

  it('should detect Go files', () => {
    expect(detectLanguage('cmd/server.go')).toBe('go');
  });

  it('should detect Java files', () => {
    expect(detectLanguage('src/Main.java')).toBe('java');
  });

  it('should detect Ruby files', () => {
    expect(detectLanguage('app/models/user.rb')).toBe('ruby');
  });

  it('should detect C files', () => {
    expect(detectLanguage('src/main.c')).toBe('c');
    expect(detectLanguage('include/types.h')).toBe('c');
  });

  it('should detect C++ files', () => {
    expect(detectLanguage('src/main.cpp')).toBe('cpp');
    expect(detectLanguage('include/types.hpp')).toBe('cpp');
  });

  it('should detect C# files', () => {
    expect(detectLanguage('Program.cs')).toBe('c_sharp');
  });

  it('should detect shell scripts', () => {
    expect(detectLanguage('scripts/build.sh')).toBe('bash');
    expect(detectLanguage('scripts/deploy.bash')).toBe('bash');
  });

  it('should detect data format files', () => {
    expect(detectLanguage('config.json')).toBe('json');
    expect(detectLanguage('docker-compose.yaml')).toBe('yaml');
    expect(detectLanguage('config.yml')).toBe('yaml');
    expect(detectLanguage('Cargo.toml')).toBe('toml');
  });

  it('should detect markup/style files', () => {
    expect(detectLanguage('index.html')).toBe('html');
    expect(detectLanguage('styles.css')).toBe('css');
    expect(detectLanguage('README.md')).toBe('markdown');
  });

  it('should be case-insensitive for extensions', () => {
    expect(detectLanguage('FILE.TS')).toBe('typescript');
    expect(detectLanguage('main.PY')).toBe('python');
  });

  it('should return null for unknown extensions', () => {
    expect(detectLanguage('data.xyz')).toBeNull();
    expect(detectLanguage('Makefile')).toBeNull();
    expect(detectLanguage('no-extension')).toBeNull();
  });
});

describe('getSupportedLanguages', () => {
  it('should return an array of unique language names', () => {
    const languages = getSupportedLanguages();
    expect(Array.isArray(languages)).toBe(true);
    // No duplicates
    expect(new Set(languages).size).toBe(languages.length);
  });

  it('should include common languages', () => {
    const languages = getSupportedLanguages();
    expect(languages).toContain('typescript');
    expect(languages).toContain('javascript');
    expect(languages).toContain('python');
    expect(languages).toContain('rust');
    expect(languages).toContain('go');
  });

  it('should not include the same language twice', () => {
    const languages = getSupportedLanguages();
    // javascript maps from both .js and .jsx — should appear once
    const jsCount = languages.filter((l) => l === 'javascript').length;
    expect(jsCount).toBe(1);
    // yaml maps from both .yaml and .yml
    const yamlCount = languages.filter((l) => l === 'yaml').length;
    expect(yamlCount).toBe(1);
  });
});
