import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const REGEX_AFTER = new Set([
  '', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '^', '~', '<', '>',
  'return', 'typeof', 'case', '=>', 'in', 'of', 'delete', 'void', 'new', 'instanceof', 'yield', 'await', 'else', 'do',
]);

export function scanCodeComments(text: string): number[] {
  const hits: number[] = [];
  const stack: Array<{ kind: string; quote?: string }> = [{ kind: 'code' }];
  let i = 0;
  let line = 1;
  const n = text.length;
  let lastToken = '';

  const tok = (ch: string) => {
    if (/[A-Za-z0-9_$]/.test(ch)) lastToken = (lastToken + ch).slice(-20);
    else if (!/\s/.test(ch)) lastToken = ch;
  };

  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '\n') line++;
    const top = stack[stack.length - 1];

    if (top.kind === 'template') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '`') { stack.pop(); lastToken = 'str'; i++; continue; }
      if (ch === '$' && next === '{') { stack.push({ kind: 'code' }); i += 2; continue; }
      i++;
      continue;
    }
    if (top.kind === 'string') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === top.quote) { stack.pop(); lastToken = 'str'; }
      i++;
      continue;
    }
    if (top.kind === 'regex') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '[') { stack.push({ kind: 'regexclass' }); i++; continue; }
      if (ch === '/') {
        stack.pop();
        lastToken = 'str';
        i++;
        while (i < n && /[a-z]/i.test(text[i])) i++;
        continue;
      }
      i++;
      continue;
    }
    if (top.kind === 'regexclass') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === ']') stack.pop();
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      const startLine = line;
      while (i < n && text[i] !== '\n') i++;
      hits.push(startLine);
      continue;
    }
    if (ch === '/' && next === '*') {
      hits.push(line);
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"') { stack.push({ kind: 'string', quote: ch }); i++; continue; }
    if (ch === '`') { stack.push({ kind: 'template' }); i++; continue; }
    if (ch === '/' && next !== '/' && next !== '*' && REGEX_AFTER.has(lastToken)) { stack.push({ kind: 'regex' }); i++; continue; }
    if (ch === '}' && stack.length > 1 && top.kind === 'code') { stack.pop(); lastToken = 'str'; i++; continue; }
    if (!/\s/.test(ch)) tok(ch);
    i++;
  }
  return hits;
}

export function scanShellComments(text: string): number[] {
  const hits: number[] = [];
  const lines = text.split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (idx === 0 && line.startsWith('#!')) continue;
    if (/^\s*#/.test(line)) { hits.push(idx + 1); continue; }
    let state: 'code' | 'str' = 'code';
    let q = '';
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      if (state === 'code') {
        if (c === '\'' || c === '"') { state = 'str'; q = c; continue; }
        if (c === '#' && (j === 0 || line[j - 1] === ' ' || line[j - 1] === '\t')) { hits.push(idx + 1); break; }
      } else if (c === q) {
        state = 'code';
      }
    }
  }
  return hits;
}

test('zero comments across src, test, bin, and tools code files', () => {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .filter((file) => /\.(ts|js|mjs|sh)$/.test(file) || file === 'bin/aside-cockpit');

  for (const required of ['integrations/poke/poke.ts', 'integrations/poke/serve.ts']) {
    assert.ok(files.includes(required), `expected ${required} to be scanned`);
  }

  const offenders: string[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    const hits = file.endsWith('.sh')
      ? scanShellComments(text)
      : scanCodeComments(text);
    for (const ln of hits) offenders.push(`${file}:${ln}`);
  }
  assert.deepEqual(offenders, [], `comments found:\n${offenders.join('\n')}`);
});

test('comment scanner ignores strings, templates, URLs, and regex literals while catching comments', () => {
  const sample = [
    'const a = "https://example.com/x";',
    'const b = `https://example.com/${id}`;',
    'const c = /\\/\\/(yes)/;',
    'const d = \'not // a comment\';',
    '/* block */ const e = 1;',
    'const f = 2; // line',
  ].join('\n');
  assert.deepEqual(scanCodeComments(sample), [5, 6]);
  assert.deepEqual(scanCodeComments('const r = /a[/]b/; // tail'), [1]);
});
