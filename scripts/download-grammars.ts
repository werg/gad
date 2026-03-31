// Script to download tree-sitter WASM grammars
// Usage: npx tsx scripts/download-grammars.ts
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const GRAMMAR_DIR = join(import.meta.dirname, '..', 'grammars');
mkdirSync(GRAMMAR_DIR, { recursive: true });

const LANGUAGES = [
  'javascript', 'typescript', 'tsx', 'python', 'rust', 'go',
  'java', 'ruby', 'bash', 'json', 'html', 'css', 'c', 'cpp',
];

// Try to download from CDN or npm
async function downloadGrammar(language: string): Promise<boolean> {
  const filename = `tree-sitter-${language}.wasm`;
  const outPath = join(GRAMMAR_DIR, filename);
  if (existsSync(outPath)) {
    console.log(`  ${filename} already exists`);
    return true;
  }

  // Try tree-sitter playground CDN
  const urls = [
    `https://tree-sitter.github.io/tree-sitter-${language}/tree-sitter-${language}.wasm`,
  ];

  for (const url of urls) {
    try {
      const resp = await fetch(url);
      if (resp.ok) {
        const buffer = Buffer.from(await resp.arrayBuffer());
        writeFileSync(outPath, buffer);
        console.log(`  Downloaded ${filename}`);
        return true;
      }
    } catch {
      continue;
    }
  }

  console.log(`  Could not download ${filename}`);
  return false;
}

async function main() {
  console.log('Downloading tree-sitter WASM grammars...');
  for (const lang of LANGUAGES) {
    await downloadGrammar(lang);
  }
}

main();
