import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { type ClientRequest, type IncomingMessage } from 'node:http';
import { type RequestOptions as HttpsRequestOptions } from 'node:https';
import { join } from 'node:path';
import test from 'node:test';
import {
  CALLBACK_ENDPOINT_ERROR,
  createDotEventsAdapter,
  createSafeWebhookTransport,
  DEFAULT_SUBSCRIPTION_TTL_MS,
  DEFAULT_VERIFY_CACHE_TTL_MS,
  type HttpsRequestFn,
  isPublicIpAddress,
  MAX_SUBSCRIPTION_TTL_MS,
  MIN_SUBSCRIPTION_TTL_MS,
  signStandardWebhook,
  TASK_COMPLETED_EVENT,
  verifyStandardWebhookSignature,
  type WebhookTransport,
  type WebhookTransportRequest,
} from '../integrations/dot/events.ts';
import { startHttp } from '../src/http.ts';
import { TOOL_NAMES } from '../src/server.ts';
import { createTestHarness, makeTempDir } from './helpers.ts';

const TEST_SECRET = 'dot-events-http-secret-0123456789abcdef';
const ALLOWED_ORIGIN = 'https://hooks.example.test';
const WEBHOOK_URL_A = `${ALLOWED_ORIGIN}/mcp/events/a`;
const WEBHOOK_URL_B = `${ALLOWED_ORIGIN}/mcp/events/b`;
const WEBHOOK_URL_C = `${ALLOWED_ORIGIN}/mcp/events/c`;

function makeWhsec(byteLen = 32): string {
  return `whsec_${randomBytes(byteLen).toString('base64')}`;
}

function parseSseOrJson(raw: string, contentType: string): unknown {
  if (contentType.includes('text/event-stream')) {
    const frames = raw.split(/\r?\n\r?\n/);
    for (const frame of frames) {
      const dataLines = frame
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => (l.startsWith('data: ') ? l.slice(6) : l.slice(5)));
      if (dataLines.length > 0) {
        return JSON.parse(dataLines.join('\n'));
      }
    }
    return null;
  }
  return raw ? JSON.parse(raw) : null;
}

async function postRpc(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const parsed = parseSseOrJson(text, res.headers.get('content-type') ?? '');
  return { status: res.status, json: (parsed ?? {}) as Record<string, unknown> };
}

function verifyIndependentHmac(req: WebhookTransportRequest, secret: string): boolean {
  const id = req.headers['webhook-id'];
  const ts = req.headers['webhook-timestamp'];
  const sig = req.headers['webhook-signature'];
  if (!id || !ts || !sig) return false;
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const signedBytes = Buffer.concat([Buffer.from(`${id}.${ts}.`, 'utf8'), req.body]);
  const expected = `v1,${createHmac('sha256', key).update(signedBytes).digest('base64')}`;
  return sig === expected;
}

function createFakeTransport(opts: {
  secretsByUrl?: Map<string, string>;
  onDeliver?: (req: WebhookTransportRequest) => { status: number; body?: string } | Promise<{ status: number; body?: string }>;
  onVerify?: (req: WebhookTransportRequest, challenge: string) => { status: number; body?: string } | Promise<{ status: number; body?: string }>;
} = {}) {
  const calls: WebhookTransportRequest[] = [];
  const transport: WebhookTransport = async (req) => {
    calls.push(req);
    const parsed = JSON.parse(req.body.toString('utf8')) as Record<string, unknown>;
    const secret = opts.secretsByUrl?.get(req.url);
    if (secret) {
      assert.equal(verifyIndependentHmac(req, secret), true, 'independent HMAC verification failed');
      assert.equal(
        verifyStandardWebhookSignature({
          webhookId: req.headers['webhook-id'],
          webhookTimestamp: req.headers['webhook-timestamp'],
          body: req.body,
          secret,
          signature: req.headers['webhook-signature'],
        }),
        true,
      );
    }
    if (parsed.type === 'verification' && typeof parsed.challenge === 'string') {
      if (opts.onVerify) return opts.onVerify(req, parsed.challenge);
      return { status: 200, body: JSON.stringify({ challenge: parsed.challenge }) };
    }
    if (opts.onDeliver) return opts.onDeliver(req);
    return { status: 202, body: JSON.stringify({ ok: true }) };
  };
  return { transport, calls };
}

test('events extension is off by default and existing clients stay unchanged', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(
      dir,
      async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }),
      { ASIDE_COCKPIT_SECRET: TEST_SECRET, ASIDE_COCKPIT_PORT: '0' },
    );
    const http = await startHttp({
      core: h.core,
      config: h.config,
      inflight: h.inflight,
      logger: h.logger,
      watch: false,
    });
    try {
      const base = `http://127.0.0.1:${http.port}`;
      const auth = { authorization: `Bearer ${TEST_SECRET}` };

      const health = await (await fetch(`${base}/health`)).json() as Record<string, unknown>;
      assert.equal(health.ok, true);
      assert.equal('events' in health, false);

      const init = await postRpc(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'legacy-client', version: '1.0' },
        },
      }, auth);
      assert.equal(init.status, 200);
      const initResult = init.json.result as { capabilities: Record<string, unknown> };
      assert.deepEqual(initResult.capabilities, { tools: { listChanged: false } });
      assert.equal('events' in initResult.capabilities, false);

      const tools = await postRpc(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }, auth);
      const toolNames = ((tools.json.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
      assert.deepEqual(toolNames, [...TOOL_NAMES]);

      for (const method of ['events/list', 'events/subscribe', 'events/unsubscribe']) {
        const res = await postRpc(`${base}/mcp`, {
          jsonrpc: '2.0',
          id: 3,
          method,
          params: {},
        }, auth);
        assert.equal(res.status, 200);
        const err = res.json.error as { code: number };
        assert.equal(err.code, -32601);
      }
    } finally {
      await http.close();
    }
  } finally {
    cleanup();
  }
});

test('authenticated Streamable HTTP follows OpenAI MCP Events spec, forwards -32015, and never logs secrets or payloads', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let nowMs = Date.parse('2026-12-19T12:00:00.000Z');
    const whsecA = makeWhsec(32);
    const whsecB = makeWhsec(24);
    const secretsByUrl = new Map<string, string>([
      [WEBHOOK_URL_A, whsecA],
      [WEBHOOK_URL_B, whsecB],
    ]);
    let failFirstDelivery = true;
    let rejectChallenge = false;
    const fake = createFakeTransport({
      secretsByUrl,
      onVerify: (_req, challenge) => {
        if (rejectChallenge) return { status: 200, body: JSON.stringify({ challenge: 'mismatch' }) };
        return { status: 200, body: JSON.stringify({ challenge }) };
      },
      onDeliver: () => {
        if (failFirstDelivery) {
          failFirstDelivery = false;
          return { status: 500, body: 'retry' };
        }
        return { status: 200, body: '{"ok":true}' };
      },
    });

    let inspectPhase: 'running' | 'idle' = 'running';
    let adapterRef: ReturnType<typeof createDotEventsAdapter> | undefined;

    const h = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'exec') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({
              session: { id: 'ses_sync_dot' },
              outcome: 'completed',
              answer: 'SENSITIVE_ANSWER_PAYLOAD_MUST_NOT_LEAK',
            }),
            stderr: '',
            timedOut: false,
          };
        }
        if (args[0] === 'session' && args[1] === 'inspect') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({
              session: { id: 'ses_bg_dot', status: inspectPhase, queuedMessages: [], steeringMessages: [] },
              answer: inspectPhase === 'idle' ? 'BACKGROUND_SECRET_ANSWER_DO_NOT_EMIT' : null,
              error: null,
            }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected mock call: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_SECRET: TEST_SECRET, ASIDE_COCKPIT_PORT: '0' },
      (ev) => adapterRef!.onDone(ev),
    );

    const adapter = createDotEventsAdapter({
      accountId: 'acct_main',
      seatId: 'seat_dot_1',
      stateDir: dir,
      allowedOrigin: ALLOWED_ORIGIN,
      allowedPathPrefix: '/mcp/events',
      transport: fake.transport,
      ttlMs: 3600_000,
      maxSubscriptions: 4,
      now: () => nowMs,
      logger: h.logger,
    });
    adapterRef = adapter;

    const http = await startHttp({
      core: h.core,
      config: h.config,
      inflight: h.inflight,
      logger: h.logger,
      slots: adapter.slots,
      onDone: adapter.onDone,
      watch: false,
    });

    try {
      const base = `http://127.0.0.1:${http.port}`;
      const auth = { authorization: `Bearer ${TEST_SECRET}` };

      const unauthList = await postRpc(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 1,
        method: 'events/list',
        params: {},
      });
      assert.equal(unauthList.status, 401);

      const health = await (await fetch(`${base}/health`)).json() as Record<string, unknown>;
      assert.equal(health.events, true);

      const init = await postRpc(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'dot-client', version: '1.0' },
        },
      }, auth);
      assert.equal(init.status, 200);
      const initResult = init.json.result as { capabilities: Record<string, unknown> };
      assert.deepEqual(initResult.capabilities, { tools: { listChanged: false }, events: {} });

      const listRes = await postRpc(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 3,
        method: 'events/list',
        params: {},
      }, auth);
      assert.equal(listRes.status, 200);
      const listEvents = (listRes.json.result as { events: Array<Record<string, unknown>> }).events;
      assert.equal(listEvents.length, 1);
      assert.equal(listEvents[0].name, TASK_COMPLETED_EVENT);
      assert.deepEqual(listEvents[0].delivery, ['webhook']);
      assert.deepEqual(
        Object.keys(((listEvents[0].inputSchema as { properties: Record<string, unknown> }).properties)).sort(),
        ['requestId', 'status'],
      );
      assert.deepEqual(
        Object.keys(((listEvents[0].payloadSchema as { properties: Record<string, unknown> }).properties)).sort(),
        ['requestId', 'status'],
      );

      rejectChallenge = true;
      const failSubRes = await postRpc(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 40,
        method: 'events/subscribe',
        params: {
          name: TASK_COMPLETED_EVENT,
          arguments: { status: 'completed' },
          delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: whsecA },
        },
      }, auth);
      assert.equal(failSubRes.status, 200);
      const failErr = failSubRes.json.error as { code: number; message: string; data?: { reason?: string } };
      assert.equal(failErr.code, CALLBACK_ENDPOINT_ERROR);
      assert.deepEqual(failErr.data, { reason: 'challenge_failed' });
      assert.equal(failErr.message.includes(WEBHOOK_URL_A), false);
      assert.equal(failErr.message.includes(whsecA), false);
      rejectChallenge = false;

      const subARes = await postRpc(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 4,
        method: 'events/subscribe',
        params: {
          name: TASK_COMPLETED_EVENT,
          arguments: { status: 'completed' },
          delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: whsecA },
          cursor: null,
          ttlMs: null,
        },
      }, auth);
      assert.equal(subARes.status, 200);
      const subA = subARes.json.result as { id: string; refreshBefore: string; cursor: null; truncated: boolean };
      assert.match(subA.id, /^sub_[a-f0-9]{32}$/);
      assert.equal(Date.parse(subA.refreshBefore), nowMs + 3600_000);
      assert.equal(subA.cursor, null);
      assert.equal(subA.truncated, false);
      assert.equal(fake.calls.length, 2);

      const verifyCall = fake.calls[1];
      assert.equal(verifyCall.url, WEBHOOK_URL_A);
      assert.equal(verifyCall.headers['X-MCP-Subscription-Id'], subA.id);
      assert.match(verifyCall.headers['webhook-id'], /^ver_[a-f0-9]{24}$/);
      assert.equal(verifyCall.headers['webhook-timestamp'], String(Math.floor(nowMs / 1000)));
      assert.match(verifyCall.headers['webhook-signature'], /^v1,[A-Za-z0-9+/]+=*$/);
      const verifyBody = JSON.parse(verifyCall.body.toString('utf8')) as { type: string; challenge: string };
      assert.equal(verifyBody.type, 'verification');
      assert.ok(verifyBody.challenge.length >= 24);

      assert.equal(existsSync(adapter.statePath), true);
      const mode = statSync(adapter.statePath).mode & 0o777;
      assert.equal(mode, 0o600);

      const subBRes = await postRpc(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 5,
        method: 'events/subscribe',
        params: {
          name: TASK_COMPLETED_EVENT,
          arguments: { status: 'error' },
          delivery: { mode: 'webhook', url: WEBHOOK_URL_B, secret: whsecB },
        },
      }, auth);
      assert.equal(subBRes.status, 200);
      const subB = subBRes.json.result as { id: string };
      assert.notEqual(subB.id, subA.id);

      nowMs += 5_000;
      const execRes = await postRpc(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'exec',
          arguments: { prompt: 'Check status privately', title: 'PRIVATE_TASK_TITLE' },
        },
      }, auth);
      assert.equal(execRes.status, 200);

      assert.equal(fake.calls.length, 4);
      const failedAttempt = fake.calls[3];
      assert.equal(failedAttempt.url, WEBHOOK_URL_A);
      const syncEnvelope = JSON.parse(failedAttempt.body.toString('utf8')) as Record<string, unknown>;
      assert.deepEqual(Object.keys(syncEnvelope).sort(), ['cursor', 'data', 'eventId', 'name', 'timestamp']);
      assert.equal(syncEnvelope.name, TASK_COMPLETED_EVENT);
      assert.equal(syncEnvelope.cursor, null);
      const syncData = syncEnvelope.data as Record<string, unknown>;
      assert.deepEqual(Object.keys(syncData).sort(), ['requestId', 'status']);
      assert.equal(syncData.status, 'completed');
      assert.equal(typeof syncData.requestId, 'string');
      assert.equal(failedAttempt.body.toString('utf8').includes('SENSITIVE_ANSWER'), false);
      assert.equal(failedAttempt.body.toString('utf8').includes('PRIVATE_TASK_TITLE'), false);

      const entry = h.inflight.preregister({ prompt: 'Bg sensitive job', idempotency_key: 'dot-bg-1' });
      h.inflight.attach(entry.run_id, 'ses_bg_dot');
      inspectPhase = 'idle';
      failFirstDelivery = true;

      nowMs += 5_000;
      const sweep1 = await h.core.sweep(adapter.onDone);
      assert.deepEqual(sweep1.pending, ['ses_bg_dot']);
      assert.deepEqual(sweep1.done, []);
      const bgAttempt1 = fake.calls[fake.calls.length - 1];
      const bgEnv1 = JSON.parse(bgAttempt1.body.toString('utf8')) as {
        eventId: string;
        name: string;
        timestamp: string;
        data: { requestId: string; status: string };
        cursor: null;
      };
      assert.equal(bgEnv1.data.requestId, 'ses_bg_dot');
      assert.equal(bgEnv1.data.status, 'completed');
      assert.equal(bgEnv1.cursor, null);
      assert.equal(bgAttempt1.headers['webhook-id'], bgEnv1.eventId);

      const inspectedFromEvent = await h.core.sessionInspect({ session_id: bgEnv1.data.requestId, wait_sec: 0 });
      assert.equal(inspectedFromEvent.ok, true);

      nowMs += 5_000;
      const sweep2 = await h.core.sweep(adapter.onDone);
      assert.deepEqual(sweep2.done, ['ses_bg_dot']);
      const bgAttempt2 = fake.calls[fake.calls.length - 1];
      const bgEnv2 = JSON.parse(bgAttempt2.body.toString('utf8')) as typeof bgEnv1;
      assert.equal(bgEnv2.eventId, bgEnv1.eventId);
      assert.equal(bgEnv2.cursor, null);
      assert.equal(bgAttempt2.body.toString('utf8').includes('BACKGROUND_SECRET_ANSWER'), false);

      const deliveredUrls = fake.calls.slice(3).map((c) => c.url);
      assert.equal(deliveredUrls.includes(WEBHOOK_URL_B), false);

      const logRaw = readFileSync(h.config.logPath, 'utf8');
      for (const secretText of [
        whsecA,
        whsecB,
        WEBHOOK_URL_A,
        WEBHOOK_URL_B,
        verifyBody.challenge,
        'SENSITIVE_ANSWER_PAYLOAD_MUST_NOT_LEAK',
        'BACKGROUND_SECRET_ANSWER_DO_NOT_EMIT',
        'PRIVATE_TASK_TITLE',
      ]) {
        assert.equal(logRaw.includes(secretText), false, `log leaked sensitive value: ${secretText}`);
      }
    } finally {
      await http.close();
    }
  } finally {
    cleanup();
  }
});

test('subscribe validates inputs, clamps ttlMs, caches verification per secret hash, and returns -32015 reason codes', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let nowMs = Date.parse('2026-12-19T13:00:00.000Z');
    assert.throws(() => createDotEventsAdapter({
      accountId: 'bad account!',
      seatId: 'seat_1',
      stateDir: dir,
      allowedOrigin: ALLOWED_ORIGIN,
      transport: createFakeTransport().transport,
    }), /accountId/);
    assert.throws(() => createDotEventsAdapter({
      accountId: 'acct_1',
      seatId: 'seat_1',
      stateDir: dir,
      allowedOrigin: 'http://hooks.example.test',
      transport: createFakeTransport().transport,
    }), /https/);
    assert.throws(() => createDotEventsAdapter({
      accountId: 'acct_1',
      seatId: 'seat_1',
      stateDir: dir,
      allowedOrigin: 'https://127.0.0.1:8443',
      transport: createFakeTransport().transport,
    }), /hostname/);
    assert.throws(() => createDotEventsAdapter({
      accountId: 'acct_1',
      seatId: 'seat_1',
      stateDir: dir,
      allowedOrigin: 'https://hooks.example.test/subpath',
      transport: createFakeTransport().transport,
    }), /exact origin/);
    assert.throws(() => createDotEventsAdapter({
      accountId: 'acct_1',
      seatId: 'seat_1',
      stateDir: dir,
      allowedOrigins: [],
      transport: createFakeTransport().transport,
    }), /at least one/);
    assert.throws(() => createDotEventsAdapter({
      accountId: 'acct_1',
      seatId: 'seat_no_transport',
      stateDir: dir,
      allowedOrigin: ALLOWED_ORIGIN,
    } as never), /transport is required/);

    type VerifyMode = 'ok' | 'non2xx' | 'redirect' | 'wrongEcho' | 'badJson' | 'timeout' | 'invalidUrl';
    let verifyMode: VerifyMode = 'ok';
    const fake = createFakeTransport({
      onVerify: (_req, challenge) => {
        if (verifyMode === 'ok') return { status: 200, body: JSON.stringify({ challenge }) };
        if (verifyMode === 'non2xx') return { status: 403, body: '{}' };
        if (verifyMode === 'redirect') return { status: 302, body: '' };
        if (verifyMode === 'wrongEcho') return { status: 200, body: JSON.stringify({ challenge: 'wrong' }) };
        if (verifyMode === 'badJson') return { status: 200, body: 'not-json' };
        if (verifyMode === 'timeout') {
          const err = Object.assign(new Error('timed out'), { code: 'TIMEOUT' });
          throw err;
        }
        const err = Object.assign(new Error('blocked ip'), { code: 'INVALID_URL' });
        throw err;
      },
    });
    const adapter = createDotEventsAdapter({
      accountId: 'acct_1',
      seatId: 'seat_verify_fail',
      stateDir: dir,
      allowedOrigin: ALLOWED_ORIGIN,
      allowedPathPrefix: '/mcp/events',
      transport: fake.transport,
      now: () => nowMs,
    });

    const validSecret = makeWhsec(32);
    const badPayloads: Array<Record<string, unknown>> = [
      { name: 'other.event', delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: validSecret } },
      { name: TASK_COMPLETED_EVENT, arguments: { extra: 1 }, delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: validSecret } },
      { name: TASK_COMPLETED_EVENT, arguments: { status: 'running' }, delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: validSecret } },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'poll', url: WEBHOOK_URL_A, secret: validSecret } },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: 'http://hooks.example.test/mcp/events/a', secret: validSecret } },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: 'https://evil.example.test/mcp/events/a', secret: validSecret } },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: 'https://user:pass@hooks.example.test/mcp/events/a', secret: validSecret } },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: `${WEBHOOK_URL_A}#frag`, secret: validSecret } },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: `${ALLOWED_ORIGIN}/mcp/events/../secret`, secret: validSecret } },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: `${ALLOWED_ORIGIN}/other/path`, secret: validSecret } },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: 'not_whsec_secret' } },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: 'whsec_dGVzdA==' } },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: 'whsec_!!!invalid!!!' } },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: validSecret }, cursor: 'bad cursor with spaces' },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: validSecret }, ttlMs: 0 },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: validSecret }, ttlMs: -5000 },
      { name: TASK_COMPLETED_EVENT, delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: validSecret }, ttlMs: '60000' },
      { name: TASK_COMPLETED_EVENT, extraField: true, delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: validSecret } },
    ];
    for (const bad of badPayloads) {
      await assert.rejects(() => adapter.eventsSlot.subscribe(bad));
    }
    assert.equal(fake.calls.length, 0, 'invalid params must not trigger outbound verification');

    const expectedReasons: Array<[VerifyMode, string]> = [
      ['non2xx', 'http_error'],
      ['redirect', 'http_error'],
      ['wrongEcho', 'challenge_failed'],
      ['badJson', 'challenge_failed'],
      ['timeout', 'timeout'],
      ['invalidUrl', 'invalid_url'],
    ];
    for (const [mode, reason] of expectedReasons) {
      verifyMode = mode;
      await assert.rejects(
        () => adapter.eventsSlot.subscribe({
          name: TASK_COMPLETED_EVENT,
          arguments: {},
          delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: validSecret },
        }),
        (err: unknown) => {
          const rec = err as { code?: number; publicData?: { reason?: string } };
          assert.equal(rec.code, CALLBACK_ENDPOINT_ERROR);
          assert.deepEqual(rec.publicData, { reason });
          return true;
        },
      );
    }
    assert.equal(adapter.listSubscriptions().length, 0);
    assert.equal(existsSync(adapter.statePath), false);

    verifyMode = 'ok';
    const smallTtl = await adapter.eventsSlot.subscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: validSecret },
      ttlMs: 1_000,
    }) as { id: string; refreshBefore: string; cursor: null; truncated: boolean };
    assert.equal(Date.parse(smallTtl.refreshBefore), nowMs + MIN_SUBSCRIPTION_TTL_MS);
    assert.equal(fake.calls.length, 7);

    nowMs += 30_000;
    const hugeTtl = await adapter.eventsSlot.subscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: validSecret },
      ttlMs: MAX_SUBSCRIPTION_TTL_MS * 10,
    }) as { id: string; refreshBefore: string };
    assert.equal(hugeTtl.id, smallTtl.id);
    assert.equal(Date.parse(hugeTtl.refreshBefore), nowMs + MAX_SUBSCRIPTION_TTL_MS);
    assert.equal(fake.calls.length, 7, 'same url+secret within cache TTL must not re-challenge');

    const rotatedSecret = makeWhsec(32);
    const rotated = await adapter.eventsSlot.subscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: rotatedSecret },
      ttlMs: null,
    }) as { id: string; refreshBefore: string };
    assert.equal(rotated.id, smallTtl.id);
    assert.equal(Date.parse(rotated.refreshBefore), nowMs + DEFAULT_SUBSCRIPTION_TTL_MS);
    assert.equal(fake.calls.length, 8, 'changed secret must re-verify');

    nowMs += DEFAULT_VERIFY_CACHE_TTL_MS + 1_000;
    await adapter.eventsSlot.subscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: rotatedSecret },
    });
    assert.equal(fake.calls.length, 9, 'expired cache entry must re-verify');

    await assert.rejects(() => adapter.eventsSlot.unsubscribe({ subscriptionId: 'bad-id' }));
    await assert.rejects(() => adapter.eventsSlot.unsubscribe({ subscriptionId: `sub_${'a'.repeat(32)}`, extra: 1 }));
    await assert.rejects(() => adapter.eventsSlot.unsubscribe({ name: 'other.event', delivery: { mode: 'webhook', url: WEBHOOK_URL_A } }));

    const openFake = createFakeTransport();
    const openAdapter = createDotEventsAdapter({
      accountId: 'acct_open',
      seatId: 'seat_open',
      stateDir: dir,
      transport: openFake.transport,
    });
    assert.equal(openAdapter.allowedOrigin, undefined);
    const openSub = await openAdapter.eventsSlot.subscribe({
      name: TASK_COMPLETED_EVENT,
      delivery: { mode: 'webhook', url: 'https://any-public.example.org/hook', secret: validSecret },
    }) as { id: string };
    assert.match(openSub.id, /^sub_[a-f0-9]{32}$/);
    for (const blockedUrl of [
      'http://any-public.example.org/hook',
      'https://localhost/hook',
      'https://foo.local/hook',
      'https://foo.internal/hook',
      'https://127.0.0.1/hook',
      'https://[::1]/hook',
      'https://user:pass@any-public.example.org/hook',
      'https://any-public.example.org/hook#frag',
    ]) {
      await assert.rejects(() => openAdapter.eventsSlot.subscribe({
        name: TASK_COMPLETED_EVENT,
        delivery: { mode: 'webhook', url: blockedUrl, secret: validSecret },
      }));
    }
  } finally {
    cleanup();
  }
});

test('unsubscribe supports OpenAI spec and legacy ids; delivery handles 410, 413, and bounded 500 retries', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let nowMs = Date.parse('2026-12-19T14:00:00.000Z');
    const secret1 = makeWhsec(32);
    const secret2 = makeWhsec(32);
    const secret3 = makeWhsec(32);
    const statusByUrl = new Map<string, number>([
      [WEBHOOK_URL_A, 410],
      [WEBHOOK_URL_B, 413],
      [WEBHOOK_URL_C, 500],
    ]);
    const fake = createFakeTransport({
      onDeliver: (req) => ({ status: statusByUrl.get(req.url) ?? 200, body: '' }),
    });

    const adapter = createDotEventsAdapter({
      accountId: 'acct_deliv',
      seatId: 'seat_deliv',
      stateDir: dir,
      allowedOrigin: ALLOWED_ORIGIN,
      transport: fake.transport,
      ttlMs: 60_000,
      maxSubscriptions: 4,
      maxDeliveryAttempts: 3,
      now: () => nowMs,
    });

    const subA = await adapter.eventsSlot.subscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: { requestId: 'ses_410' },
      delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: secret1 },
    }) as { id: string };
    const subB = await adapter.eventsSlot.subscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: { requestId: 'ses_413' },
      delivery: { mode: 'webhook', url: WEBHOOK_URL_B, secret: secret2 },
    }) as { id: string };
    const subC = await adapter.eventsSlot.subscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: { requestId: 'ses_500' },
      delivery: { mode: 'webhook', url: WEBHOOK_URL_C, secret: secret3 },
    }) as { id: string };
    const subNullSid = await adapter.eventsSlot.subscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: { requestId: 'run_nosid' },
      delivery: { mode: 'webhook', url: WEBHOOK_URL_C, secret: secret3 },
    }) as { id: string };
    assert.ok(subNullSid.id);

    const res410 = await adapter.onDone({
      run_id: 'run_410',
      session_id: 'ses_410',
      status: 'completed',
      outcome: 'completed',
      answer: 'secret',
      error: null,
      blocked: false,
      backgrounded: true,
    });
    assert.equal(res410, true, '410 must not retry');
    assert.equal(adapter.listSubscriptions().some((s) => s.subscriptionId === subA.id), false, '410 must delete subscription');

    const res413 = await adapter.onDone({
      run_id: 'run_413',
      session_id: 'ses_413',
      status: 'completed',
      outcome: 'completed',
      answer: 'secret',
      error: null,
      blocked: false,
      backgrounded: true,
    });
    assert.equal(res413, true, '413 must not retry');
    assert.equal(adapter.listSubscriptions().some((s) => s.subscriptionId === subB.id), true, '413 keeps subscription');

    const ev500 = {
      run_id: 'run_500',
      session_id: 'ses_500',
      status: 'completed' as const,
      outcome: 'completed',
      answer: 'secret',
      error: null,
      blocked: false,
      backgrounded: true,
    };
    const callsBefore500 = fake.calls.length;
    assert.equal(await adapter.onDone(ev500), false);
    assert.equal(await adapter.onDone(ev500), false);
    assert.equal(await adapter.onDone(ev500), true, '500 stops retrying after maxDeliveryAttempts');
    const attempts500 = fake.calls.slice(callsBefore500);
    assert.equal(attempts500.length, 3);
    const eventIds = attempts500.map((c) => (JSON.parse(c.body.toString('utf8')) as { eventId: string }).eventId);
    assert.equal(new Set(eventIds).size, 1, 'retries must reuse the same eventId');
    assert.equal(await adapter.onDone(ev500), true);
    assert.equal(fake.calls.length, callsBefore500 + 3, 'dropped event must not deliver again');

    const callsBeforeNoSid = fake.calls.length;
    assert.equal(await adapter.onDone({
      run_id: 'run_nosid',
      session_id: null,
      status: 'error',
      outcome: 'failed',
      answer: null,
      error: 'early error',
      blocked: false,
      backgrounded: false,
    }), true);
    assert.equal(fake.calls.length, callsBeforeNoSid, 'missing session_id must not emit synthetic run_id as requestId');

    const subSameSession = await adapter.eventsSlot.subscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: { requestId: 'ses_multi_run' },
      delivery: { mode: 'webhook', url: WEBHOOK_URL_B, secret: secret2 },
    }) as { id: string };
    assert.ok(subSameSession.id);

    const callsBeforeMulti = fake.calls.length;
    assert.equal(await adapter.onDone({
      run_id: 'run_multi_1',
      session_id: 'ses_multi_run',
      status: 'completed',
      outcome: 'completed',
      answer: 'first',
      error: null,
      blocked: false,
      backgrounded: true,
    }), true);
    assert.equal(await adapter.onDone({
      run_id: 'run_multi_2',
      session_id: 'ses_multi_run',
      status: 'completed',
      outcome: 'completed',
      answer: 'second',
      error: null,
      blocked: false,
      backgrounded: true,
    }), true);
    assert.equal(await adapter.onDone({
      run_id: 'run_multi_2',
      session_id: 'ses_multi_run',
      status: 'completed',
      outcome: 'completed',
      answer: 'second retry',
      error: null,
      blocked: false,
      backgrounded: true,
    }), true);

    const multiCalls = fake.calls.slice(callsBeforeMulti);
    assert.equal(multiCalls.length, 2, 'two distinct runs in same session emit 2 webhooks; retry dedupes to 1');
    const multiEnv1 = JSON.parse(multiCalls[0].body.toString('utf8')) as { eventId: string; data: { requestId: string } };
    const multiEnv2 = JSON.parse(multiCalls[1].body.toString('utf8')) as { eventId: string; data: { requestId: string } };
    assert.equal(multiEnv1.data.requestId, 'ses_multi_run');
    assert.equal(multiEnv2.data.requestId, 'ses_multi_run');
    assert.notEqual(multiEnv1.eventId, multiEnv2.eventId);
    await adapter.eventsSlot.unsubscribe({ id: subSameSession.id });

    const unsubSpec1 = await adapter.eventsSlot.unsubscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: { requestId: 'ses_413' },
      delivery: { mode: 'webhook', url: WEBHOOK_URL_B },
    });
    assert.deepEqual(unsubSpec1, {});
    assert.equal(adapter.listSubscriptions().some((s) => s.subscriptionId === subB.id), false);
    const unsubSpec2 = await adapter.eventsSlot.unsubscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: { requestId: 'ses_413' },
      delivery: { mode: 'webhook', url: WEBHOOK_URL_B },
    });
    assert.deepEqual(unsubSpec2, {});

    const unsubById = await adapter.eventsSlot.unsubscribe({ id: subC.id });
    assert.deepEqual(unsubById, {});
    await adapter.eventsSlot.unsubscribe({ id: subNullSid.id });
    assert.equal(adapter.listSubscriptions().length, 0);

    const subD = await adapter.eventsSlot.subscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: secret1 },
    }) as { id: string };
    const unsubLegacy = await adapter.eventsSlot.unsubscribe({ subscriptionId: subD.id });
    assert.deepEqual(unsubLegacy, {});
    assert.equal(adapter.listSubscriptions().length, 0);

    await adapter.eventsSlot.subscribe({
      name: TASK_COMPLETED_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: WEBHOOK_URL_A, secret: secret1 },
    });
    nowMs += 70_000;
    const pruned = await adapter.pruneStale();
    assert.equal(pruned, 1);

    assert.throws(() => createDotEventsAdapter({
      accountId: 'acct_wrong',
      seatId: 'seat_deliv',
      statePath: adapter.statePath,
      allowedOrigin: ALLOWED_ORIGIN,
      transport: fake.transport,
    }), /mismatch/);

    const corruptPath = join(dir, 'corrupt-events.json');
    writeFileSync(corruptPath, '{not-valid-json', { mode: 0o600 });
    assert.throws(() => createDotEventsAdapter({
      accountId: 'acct_deliv',
      seatId: 'seat_deliv',
      statePath: corruptPath,
      allowedOrigin: ALLOWED_ORIGIN,
      transport: fake.transport,
    }), /Corrupt/);
    assert.equal(readFileSync(corruptPath, 'utf8'), '{not-valid-json');
  } finally {
    cleanup();
  }
});

test('isPublicIpAddress blocks non-public IPv4/IPv6/mapped-IPv4 and allows public unicast', () => {
  const blocked = [
    '',
    'not-an-ip',
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.255',
    '127.0.0.1',
    '127.1.2.3',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::127.0.0.1',
    'fe80::1',
    'fe80::1%eth0',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '2001:db8::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.5',
    '::ffff:192.168.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
  ];
  for (const ip of blocked) {
    assert.equal(isPublicIpAddress(ip), false, `expected blocked IP: ${ip}`);
  }

  const allowed = [
    '1.1.1.1',
    '8.8.8.8',
    '93.184.216.34',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '2606:2800:220:1:248:1893:25c8:1946',
    '2001:4860:4860::8888',
    '::ffff:93.184.216.34',
  ];
  for (const ip of allowed) {
    assert.equal(isPublicIpAddress(ip), true, `expected public IP: ${ip}`);
  }
});

test('createSafeWebhookTransport pins validated IP+SNI, blocks DNS rebinding, enforces caps, and never follows 302', async () => {
  const seenOptions: HttpsRequestOptions[] = [];
  let nextResponse: { status: number; headers?: Record<string, string>; body: string } = {
    status: 302,
    headers: { location: 'https://evil.example.org/steal' },
    body: 'redirect',
  };

  const mockRequestFn: HttpsRequestFn = (options, callback) => {
    seenOptions.push(options);
    const req = Object.assign(new EventEmitter(), {
      end: () => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: nextResponse.status,
          headers: nextResponse.headers ?? {},
          destroy: () => {},
        }) as unknown as IncomingMessage;
        queueMicrotask(() => {
          callback(res);
          res.emit('data', Buffer.from(nextResponse.body, 'utf8'));
          res.emit('end');
        });
      },
      destroy: () => {},
    }) as unknown as ClientRequest;
    return req;
  };

  const rebindTransport = createSafeWebhookTransport({
    lookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ],
    requestFn: mockRequestFn,
  });
  await assert.rejects(
    () => rebindTransport({
      url: 'https://hooks.example.org/events',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}', 'utf8'),
    }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'INVALID_URL');
      return true;
    },
  );
  assert.equal(seenOptions.length, 0, 'DNS rebinding must abort before connecting');

  const safeTransport = createSafeWebhookTransport({
    maxRequestBytes: 64,
    maxResponseBytes: 32,
    timeoutMs: 2000,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestFn: mockRequestFn,
  });

  const redirectRes = await safeTransport({
    url: 'https://hooks.example.org:8443/events?a=1',
    method: 'POST',
    headers: { 'content-type': 'application/json', host: 'spoof.example' },
    body: Buffer.from('{"ok":true}', 'utf8'),
  });
  assert.equal(redirectRes.status, 302);
  assert.equal(seenOptions.length, 1, '302 must not be followed');
  assert.equal(seenOptions[0].host, '93.184.216.34');
  assert.equal(seenOptions[0].hostname, '93.184.216.34');
  assert.equal(seenOptions[0].servername, 'hooks.example.org');
  assert.equal(seenOptions[0].port, 8443);
  assert.equal(seenOptions[0].path, '/events?a=1');
  assert.equal(seenOptions[0].rejectUnauthorized, true);
  assert.equal((seenOptions[0].headers as Record<string, string>).Host, 'hooks.example.org:8443');

  await assert.rejects(
    () => safeTransport({
      url: 'https://hooks.example.org/events',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: Buffer.alloc(65, 0x61),
    }),
    /maxRequestBytes/,
  );

  nextResponse = { status: 200, body: 'x'.repeat(33) };
  await assert.rejects(
    () => safeTransport({
      url: 'https://hooks.example.org/events',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}', 'utf8'),
    }),
    /maxResponseBytes/,
  );

  const timeoutTransport = createSafeWebhookTransport({
    timeoutMs: 40,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestFn: () => Object.assign(new EventEmitter(), {
      end: () => {},
      destroy: () => {},
    }) as unknown as ClientRequest,
  });
  await assert.rejects(
    () => timeoutTransport({
      url: 'https://hooks.example.org/events',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}', 'utf8'),
    }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'TIMEOUT');
      return true;
    },
  );
});

test('signStandardWebhook signs exact UTF-8 bytes including multi-byte characters', () => {
  const secret = makeWhsec(32);
  const body = Buffer.from(JSON.stringify({ eventId: 'evt_1', text: 'cafe\u0301' }), 'utf8');
  const sig = signStandardWebhook({
    webhookId: 'evt_1',
    webhookTimestamp: '1797686230',
    body,
    secret,
  });
  assert.equal(
    verifyStandardWebhookSignature({
      webhookId: 'evt_1',
      webhookTimestamp: '1797686230',
      body,
      secret,
      signature: sig,
    }),
    true,
  );
  const mutated = Buffer.concat([body, Buffer.from(' ', 'utf8')]);
  assert.equal(
    verifyStandardWebhookSignature({
      webhookId: 'evt_1',
      webhookTimestamp: '1797686230',
      body: mutated,
      secret,
      signature: sig,
    }),
    false,
  );
});
