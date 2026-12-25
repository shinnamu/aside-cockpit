import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const srcDir = join(root, 'src');

const EXPECTED_SRC_FILES = [
  'aside.ts',
  'cli.ts',
  'config.ts',
  'http.ts',
  'inflight.ts',
  'log.ts',
  'parse.ts',
  'run.ts',
  'server.ts',
  'stdio.ts',
];

test('src/ contains exactly the 10 flat single-word modules with no subdirectories', () => {
  const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  assert.deepEqual(dirs, [], `unexpected subdirectories in src/: ${dirs.join(', ')}`);
  assert.deepEqual(entries.map((e) => e.name), EXPECTED_SRC_FILES);
});

test('process.env is read only at CLI/serve boundaries and never inside library modules', () => {
  const offenders: string[] = [];
  for (const name of EXPECTED_SRC_FILES) {
    if (name === 'cli.ts') continue;
    const text = readFileSync(join(srcDir, name), 'utf8');
    if (/\bprocess\.env\b/.test(text)) offenders.push(`src/${name}`);
  }
  for (const rel of ['integrations/poke/poke.ts', 'integrations/pally/pally.ts']) {
    const text = readFileSync(join(root, rel), 'utf8');
    if (/\bprocess\.env\b/.test(text)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `process.env used inside library modules: ${offenders.join(', ')}`);
});
