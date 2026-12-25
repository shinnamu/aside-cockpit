import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.ts';
import { isLoopbackBind } from '../src/config.ts';
import { createRunner, sanitizeChildEnv } from '../src/run.ts';

async function captureOutput(fn: () => Promise<number | null>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    if (!text.includes('\x00')) stdout += text;
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await fn();
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

test('CLI --help contract: exits 0, no ANSI escapes, covers root, serve, and tools', () => {
  const bin = join(process.cwd(), 'bin', 'aside-cockpit');
  for (const args of [['--help'], ['serve', '--help'], ['tools', '--help']]) {
    const r = spawnSync(bin, args, { encoding: 'utf8' });
    assert.equal(r.status, 0, `${args.join(' ')} exited ${String(r.status)}`);
    assert.equal(/\x1b\[/.test(r.stdout), false, `${args.join(' ')} output contained ANSI`);
    assert.ok(r.stdout.includes('usage: aside-cockpit'));
  }

  const bad = spawnSync(bin, ['--unknown-flag'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
});

test('tools subcommand lists 9 core tools in deterministic order and supports --json', async () => {
  const plain = await captureOutput(() => runCli(['tools']));
  assert.equal(plain.code, 0);
  const lines = plain.stdout.trim().split('\n');
  assert.equal(lines.length, 9);
  assert.equal(lines[0], 'exec');
  assert.equal(lines[8], 'history_read');

  const json = await captureOutput(() => runCli(['tools', '--json']));
  assert.equal(json.code, 0);
  const parsed = JSON.parse(json.stdout) as { tools: string[]; descriptions_chars: number; instructions_chars: number };
  assert.equal(parsed.tools.length, 9);
  assert.ok(parsed.descriptions_chars >= 800 && parsed.descriptions_chars <= 1250);
  assert.ok(parsed.instructions_chars <= 260);

  const removed = await captureOutput(() => runCli(['notify', 'hi']));
  assert.equal(removed.code, 2);
});

test('createRunner enforces minimal child env allowlist, supports extraEnv, and caps stderr line buffer', async () => {
  const dirty: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ASIDE_HOME: '/tmp/aside-home',
    ASIDE_COCKPIT_SECRET: 'super-secret-token-value-1234567890123456',
    ASIDE_COCKPIT_WEBHOOK_API_KEY: 'webhook-secret-key',
    ASIDE_COCKPIT_CLIENT_TOKEN: 'client-secret-token',
    ASIDE_COCKPIT_SAFE_FLAG: 'drop-non-allowlisted',
    OPENAI_API_KEY: 'sk-openai-secret-1234567890',
    GITHUB_TOKEN: 'ghp_1234567890abcdef1234567890',
    POKE_API_KEY: 'v2-poke-secret-key',
  };
  const cleaned = sanitizeChildEnv(dirty, { TEST_EXPLICIT_EXTRA: 'keep-me' });
  assert.equal(cleaned.PATH, process.env.PATH);
  assert.equal(cleaned.HOME, process.env.HOME);
  assert.equal(cleaned.ASIDE_HOME, '/tmp/aside-home');
  assert.equal(cleaned.TEST_EXPLICIT_EXTRA, 'keep-me');
  assert.equal(cleaned.ASIDE_COCKPIT_SECRET, undefined);
  assert.equal(cleaned.ASIDE_COCKPIT_WEBHOOK_API_KEY, undefined);
  assert.equal(cleaned.ASIDE_COCKPIT_CLIENT_TOKEN, undefined);
  assert.equal(cleaned.ASIDE_COCKPIT_SAFE_FLAG, undefined);
  assert.equal(cleaned.OPENAI_API_KEY, undefined);
  assert.equal(cleaned.GITHUB_TOKEN, undefined);
  assert.equal(cleaned.POKE_API_KEY, undefined);

  const emptyClean = sanitizeChildEnv(undefined);
  assert.deepEqual(emptyClean, {});

  const runner = createRunner(dirty, { TEST_EXPLICIT_EXTRA: 'keep-me' });
  const res = await runner.run(process.execPath, [
    '-e',
    'process.stdout.write(JSON.stringify({s:!!process.env.ASIDE_COCKPIT_SECRET,o:!!process.env.OPENAI_API_KEY,g:!!process.env.GITHUB_TOKEN,p:!!process.env.POKE_API_KEY,f:!!process.env.ASIDE_COCKPIT_SAFE_FLAG,ah:process.env.ASIDE_HOME,ex:process.env.TEST_EXPLICIT_EXTRA}))',
  ]);
  assert.equal(res.code, 0);
  assert.deepEqual(JSON.parse(res.stdout), {
    s: false,
    o: false,
    g: false,
    p: false,
    f: false,
    ah: '/tmp/aside-home',
    ex: 'keep-me',
  });

  const stderrLines: string[] = [];
  const bigRes = await runner.run(
    process.execPath,
    [
      '-e',
      'process.stderr.write("a".repeat(200000)); process.stderr.write("\\n"); process.stderr.write("after-line\\n");',
    ],
    {
      onStderrLine: (line) => { stderrLines.push(line); },
    },
  );
  assert.equal(bigRes.code, 0);
  assert.equal(stderrLines.length, 2);
  assert.equal(stderrLines[0].length, 65_536);
  assert.equal(stderrLines[1], 'after-line');
});

test('isLoopbackBind validates loopback addresses and runCli rejects --no-auth with non-loopback --bind', async () => {
  assert.equal(isLoopbackBind('127.0.0.1'), true);
  assert.equal(isLoopbackBind('localhost'), true);
  assert.equal(isLoopbackBind('  LOCALHOST  '), true);
  assert.equal(isLoopbackBind('::1'), true);
  assert.equal(isLoopbackBind('[::1]'), true);
  assert.equal(isLoopbackBind('0.0.0.0'), false);
  assert.equal(isLoopbackBind('127.0.0.2'), false);
  assert.equal(isLoopbackBind('::'), false);
  assert.equal(isLoopbackBind('example.com'), false);

  const flagReject = await captureOutput(() => runCli(['serve', '--no-auth', '--bind', '0.0.0.0'], { env: {} }));
  assert.equal(flagReject.code, 2);
  assert.match(flagReject.stderr, /loopback/i);

  const envReject = await captureOutput(() => runCli(['serve'], {
    env: { ASIDE_COCKPIT_NO_AUTH: 'true', ASIDE_COCKPIT_BIND: '192.168.1.20' },
  }));
  assert.equal(envReject.code, 2);
  assert.match(envReject.stderr, /loopback/i);
});
