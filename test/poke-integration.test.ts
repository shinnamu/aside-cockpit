import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildLightweightPayload,
  createPendingCallback,
  createPokeSlot,
  deliverCallbackReply,
  POKE_SLOT_INSTRUCTIONS,
  pushToPoke,
} from '../integrations/poke/poke.ts';
import { runPokeCli } from '../integrations/poke/cli.ts';
import { createAside } from '../src/aside.ts';
import { loadConfig } from '../src/config.ts';
import { startHttp } from '../src/http.ts';
import { Inflight } from '../src/inflight.ts';
import { createLog } from '../src/log.ts';
import { makeTempDir } from './helpers.ts';

async function captureCli(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    if (text.includes('\x00')) return origOut(chunk);
    stdout += text;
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

test('buildLightweightPayload caps summary at 3 lines, builds message with optional title, and adds session_inspect next_action', () => {
  const payload = buildLightweightPayload({
    status: 'completed',
    session_id: 'ses_1234',
    title: 'Inbox check',
    summary: 'Line 1\nLine 2\nLine 3\nLine 4 extra',
  });
  assert.equal(payload.status, 'completed');
  assert.equal(payload.session_id, 'ses_1234');
  assert.equal(payload.title, 'Inbox check');
  assert.equal(payload.summary.split('\n').length, 3);
  assert.ok(payload.summary.endsWith('...'));
  assert.equal(payload.message, `[aside] Inbox check: ${payload.summary}`);
  assert.ok(payload.next_action?.includes('session_inspect'));

  const untitled = buildLightweightPayload({
    status: 'completed',
    session_id: 'ses_5678',
    summary: 'Short done',
  });
  assert.equal(untitled.title, undefined);
  assert.equal(untitled.message, '[aside] Short done');
});

test('pushToPoke rejects legacy pk_ key and fails loud on 401', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const alertsPath = join(dir, 'alerts.jsonl');
    const logger = createLog({ logPath: join(dir, 'log.jsonl'), alertsPath });
    const payload = buildLightweightPayload({ status: 'completed', session_id: 'ses_401', summary: 'Done' });

    const legacy = await pushToPoke(payload as unknown as Record<string, unknown>, {
      apiKey: 'pk_legacy',
      alertsPath,
      logger,
    });
    assert.equal(legacy.ok, false);
    assert.equal(legacy.error, 'legacy_api_key');

    const res = await pushToPoke(payload as unknown as Record<string, unknown>, {
      apiKey: 'bad-key',
      alertsPath,
      logger,
      fetchFn: async () => ({ ok: false, status: 401, text: async () => 'Unauthorized' }),
    });
    assert.equal(res.ok, false);
    assert.equal(res.http_status, 401);
    assert.equal(res.error, 'unauthorized');
    const alerts = readFileSync(alertsPath, 'utf8');
    assert.ok(alerts.includes('poke_push_failed'));
    assert.ok(alerts.includes('401'));
  } finally {
    cleanup();
  }
});

test('Poke slot wires callback_reply, instructions, x-poke-user-id logging, and background push retry', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 'p'.repeat(32);
    const callbackDir = join(dir, 'callbacks');
    const config = loadConfig({ ASIDE_COCKPIT_STATE_DIR: dir, ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside' }, {
      permission: 'guard',
      port: 0,
      secret,
    });
    const logger = createLog({ logPath: config.logPath, alertsPath: config.alertsPath });
    const inflight = new Inflight(config.inflightPath);

    let inspectPhase = 'suspended';
    const runner = {
      async run(_cmd: string, args: string[]) {
        if (args[0] === 'session' && args[1] === 'inspect') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({
              session: { id: 'ses_poke_bg', title: 'Background browse', status: inspectPhase, queuedMessages: [], steeringMessages: [] },
              answer: inspectPhase === 'idle' ? 'Background answer ready.' : null,
              error: null,
            }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
    };

    const pushes: Array<Record<string, unknown>> = [];
    let failFirst = true;
    const poke = createPokeSlot({
      apiKey: 'test-poke-key',
      callbackDir,
      alertsPath: config.alertsPath,
      logger,
      fetchFn: async (_url, init) => {
        if (failFirst) {
          failFirst = false;
          return { ok: false, status: 502, text: async () => 'Bad Gateway' };
        }
        const outer = JSON.parse(String(init.body)) as Record<string, unknown>;
        assert.ok(String(outer.message).startsWith('[aside] '), `expected [aside] prefix, got: ${String(outer.message)}`);
        pushes.push(outer);
        return { ok: true, status: 200, text: async () => '{"success":true}' };
      },
    });

    const core = createAside({
      config,
      runner,
      inflight,
      logger,
      onDone: poke.onDone,
      promptPrefix: poke.promptPrefix,
    });
    const handle = await startHttp({
      core,
      config,
      inflight,
      logger,
      slots: poke.slots,
      onDone: poke.onDone,
      watch: false,
      requestMeta: poke.requestMeta,
    });

    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const health = await (await fetch(`${base}/health`)).json() as { ok: boolean; tools: string[] };
      assert.equal(health.ok, true);
      assert.equal(health.tools.length, 10);
      assert.equal(health.tools[9], 'callback_reply');

      const rpc = async (id: number, method: string, params: Record<string, unknown>) => {
        const res = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${secret}`,
            'X-Poke-User-Id': 'poke-u1',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        });
        const text = await res.text();
        try {
          return JSON.parse(text) as { result: Record<string, unknown> };
        } catch {
          for (const line of text.split('\n')) {
            if (line.startsWith('data: ')) return JSON.parse(line.slice(6)) as { result: Record<string, unknown> };
          }
          throw new Error(`unexpected MCP response: ${text.slice(0, 200)}`);
        }
      };

      const init = await rpc(1, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'poke-test', version: '1.0' },
      });
      assert.equal(init.result.instructions, POKE_SLOT_INSTRUCTIONS);

      const cb = createPendingCallback(callbackDir);
      const replyRes = await rpc(2, 'tools/call', {
        name: 'callback_reply',
        arguments: { callback_id: cb.id, message: 'Silent reply from Poke', done: true },
      });
      assert.equal(replyRes.result.isError, undefined);
      const saved = JSON.parse(readFileSync(cb.path, 'utf8')) as { status: string; message: string; done: boolean };
      assert.equal(saved.status, 'replied');
      assert.equal(saved.message, 'Silent reply from Poke');
      assert.equal(saved.done, true);

      const dup = deliverCallbackReply(callbackDir, { callback_id: cb.id, message: 'Again' });
      assert.equal(dup.ok, false);
      assert.equal(dup.error, 'already_replied');

      const entry = inflight.preregister({ prompt: 'Long browse', idempotency_key: 'idem-poke-bg' });
      inflight.attach(entry.run_id, 'ses_poke_bg');

      const s1 = await core.sweep(poke.onDone);
      assert.deepEqual(s1.pending, ['ses_poke_bg']);
      assert.equal(pushes.length, 0);

      inspectPhase = 'idle';
      const s2 = await core.sweep(poke.onDone);
      assert.deepEqual(s2.pending, ['ses_poke_bg']);
      assert.equal(pushes.length, 0);

      const s3 = await core.sweep(poke.onDone);
      assert.deepEqual(s3.done, ['ses_poke_bg']);
      assert.equal(pushes.length, 1);
      assert.equal(pushes[0].message, '[aside] Background browse: Background answer ready.');
      assert.equal(pushes[0].title, 'Background browse');
      assert.equal(pushes[0].status, 'completed');
      assert.equal(pushes[0].session_id, 'ses_poke_bg');
      assert.equal(pushes[0].summary, 'Background answer ready.');

      const logs = readFileSync(config.logPath, 'utf8');
      assert.ok(logs.includes('"x_poke_user_id":"poke-u1"'));
    } finally {
      await handle.close();
    }
  } finally {
    cleanup();
  }
});

test('poke cli handles push verification and silent ask round-trip via callback_reply', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const callbackDir = join(dir, 'callbacks');

    const dry = await captureCli(() => runPokeCli(['push', '--dry-run', '--session', 's1', 'Done']));
    assert.equal(dry.code, 0);
    assert.deepEqual(JSON.parse(dry.stdout), { message: '[aside] Done', session_id: 's1' });

    const dryDedup = await captureCli(() => runPokeCli(['push', '--dry-run', '[Aside] Already tagged']));
    assert.equal(dryDedup.code, 0);
    assert.deepEqual(JSON.parse(dryDedup.stdout), { message: '[aside] Already tagged' });

    const strictFail = await captureCli(() => runPokeCli(['push', 'Done'], {
      env: { POKE_API_KEY: 'v2-key' },
      fetchFn: async () => ({ ok: true, status: 200, text: async () => '{"success":false}' }),
    }));
    assert.equal(strictFail.code, 1);

    const strictOk = await captureCli(() => runPokeCli(['push', '--json', 'Done'], {
      env: { POKE_API_KEY: 'v2-key' },
      fetchFn: async () => ({ ok: true, status: 200, text: async () => '{"success":true,"message":"Message sent successfully"}' }),
    }));
    assert.equal(strictOk.code, 0);
    assert.equal((JSON.parse(strictOk.stdout) as { success: boolean }).success, true);

    const askRes = await captureCli(() => runPokeCli(['ask', '--json', '--timeout', '5', '--callback-dir', callbackDir, 'Ping?'], {
      env: { POKE_API_KEY: 'v2-key' },
      pollMs: 25,
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init.body)) as { message: string };
        assert.ok(body.message.startsWith('[aside] [callback] callback_id='), `unexpected ask header: ${body.message}`);
        const m = /callback_id=(cb_[a-f0-9]+)/.exec(body.message);
        assert.ok(m, 'callback_id missing in ask envelope');
        setTimeout(() => {
          deliverCallbackReply(callbackDir, { callback_id: m[1], message: 'Pong silently', done: true });
        }, 30);
        return { ok: true, status: 200, text: async () => '{"success":true}' };
      },
    }));
    assert.equal(askRes.code, 0, askRes.stderr);
    const parsedAsk = JSON.parse(askRes.stdout) as { ok: boolean; message: string; done: boolean };
    assert.equal(parsedAsk.ok, true);
    assert.equal(parsedAsk.message, 'Pong silently');
    assert.equal(parsedAsk.done, true);
  } finally {
    cleanup();
  }
});

test('promptPrefix prepends [poke] on exec and normalizes duplicate prefixes without affecting unprefixed core', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const config = loadConfig({ ASIDE_COCKPIT_STATE_DIR: dir, ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside' }, {
      permission: 'guard',
    });
    const received: string[] = [];
    const runner = {
      async run(_cmd: string, args: string[]) {
        received.push(args[args.length - 1]);
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: `ses_${received.length}` }, outcome: 'completed', answer: 'ok' }),
          stderr: '',
          timedOut: false,
        };
      },
    };

    const poke = createPokeSlot({ callbackDir: join(dir, 'cb') });
    assert.equal(poke.promptPrefix, '[poke]');

    const prefixed = createAside({
      config,
      runner,
      inflight: new Inflight(join(dir, 'in1.json')),
      promptPrefix: poke.promptPrefix,
    });
    const r1 = await prefixed.execTask({ prompt: 'Check calendar' });
    assert.equal(r1.ok, true);
    const r2 = await prefixed.execTask({ prompt: '[Poke] Already tagged' });
    assert.equal(r2.ok, true);
    const r2b = await prefixed.execTask({ prompt: '[poke]\tTabbed prompt' });
    assert.equal(r2b.ok, true);

    const plain = createAside({
      config,
      runner,
      inflight: new Inflight(join(dir, 'in2.json')),
    });
    const r3 = await plain.execTask({ prompt: 'Unprefixed core' });
    assert.equal(r3.ok, true);

    assert.deepEqual(received, ['[poke] Check calendar', '[poke] Already tagged', '[poke] Tabbed prompt', 'Unprefixed core']);
  } finally {
    cleanup();
  }
});

test('integrations/poke/serve.ts rejects --no-auth with non-loopback --bind with exit code 2', () => {
  const servePath = join(process.cwd(), 'integrations', 'poke', 'serve.ts');
  const res = spawnSync(process.execPath, [servePath, '--no-auth', '--bind', '0.0.0.0'], {
    encoding: 'utf8',
    env: { ...process.env, ASIDE_COCKPIT_SECRET: '' },
  });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /loopback/i);
});

test('integrations/poke/cli.ts --help and usage errors reference node integrations/poke/cli.ts', async () => {
  const rootHelp = await captureCli(() => runPokeCli(['--help']));
  assert.equal(rootHelp.code, 0);
  assert.ok(rootHelp.stdout.includes('usage: node integrations/poke/cli.ts <command> [options]'));

  const pushHelp = await captureCli(() => runPokeCli(['push', '--help']));
  assert.equal(pushHelp.code, 0);
  assert.ok(pushHelp.stdout.includes('usage: node integrations/poke/cli.ts push'));

  const askHelp = await captureCli(() => runPokeCli(['ask', '--help']));
  assert.equal(askHelp.code, 0);
  assert.ok(askHelp.stdout.includes('usage: node integrations/poke/cli.ts ask'));

  const badCmd = await captureCli(() => runPokeCli(['nope']));
  assert.equal(badCmd.code, 2);
  assert.ok(badCmd.stderr.includes('next: node integrations/poke/cli.ts --help'));
});

test('integrations/poke/serve.ts warns when POKE_API_KEY is unset and reports onDone=disabled vs onDone=enabled', async () => {
  const { dir, cleanup } = makeTempDir();
  const servePath = join(process.cwd(), 'integrations', 'poke', 'serve.ts');
  const secret = 'k'.repeat(32);

  const runServe = (extraEnv: Record<string, string>) => new Promise<string>((resolve, reject) => {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_SECRET: secret,
      POKE_API_KEY: '',
      ASIDE_COCKPIT_POKE_API_KEY: '',
      ...extraEnv,
    };
    const child = spawn(process.execPath, [servePath, '--port', '0'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
    });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`serve startup timeout: ${stderr}`));
    }, 5000);
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
      if (stderr.includes('listening on http://')) {
        clearTimeout(timer);
        child.kill('SIGTERM');
        resolve(stderr);
      }
    });
    child.once('exit', (code) => {
      if (!stderr.includes('listening on http://')) {
        clearTimeout(timer);
        reject(new Error(`serve exited ${String(code)}: ${stderr}`));
      }
    });
  });

  try {
    const unsetStderr = await runServe({});
    assert.match(unsetStderr, /POKE_API_KEY is not set/i);
    assert.ok(unsetStderr.includes('poke-slot=enabled, onDone=disabled'));

    const setStderr = await runServe({ POKE_API_KEY: 'v2-test-key' });
    assert.equal(/POKE_API_KEY is not set/i.test(setStderr), false);
    assert.ok(setStderr.includes('poke-slot=enabled, onDone=enabled'));
  } finally {
    cleanup();
  }
});

test('Poke outbound summaries redact secrets and local paths and omit synthetic run_id session hints', () => {
  const payload = buildLightweightPayload({
    status: 'error',
    session_id: null,
    summary: 'Failed with Bearer poke_secret_123456 at /Users/alice/work/config.json',
  });
  assert.equal(payload.summary.includes('poke_secret_123456'), false);
  assert.equal(payload.summary.includes('/Users/alice'), false);
  assert.ok(payload.summary.includes('[REDACTED]'));
  assert.ok(payload.summary.includes('[REDACTED_PATH]'));
  assert.equal(payload.next_action, undefined);
});
