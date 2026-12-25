import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runPallyCli } from '../integrations/pally/cli.ts';
import {
  ASIDE_PREFIX,
  buildPallyCompletionMessage,
  callPallyMcp,
  checkPallyJob,
  createPallyOnDone,
  createPkcePair,
  discoverOAuth,
  exchangeCode,
  type FetchLike,
  loadTokenRecord,
  PALLY_PREFIX,
  refreshAccessToken,
  refreshRecord,
  registerClient,
  runLoginFlow,
  saveTokenRecord,
  sendPallyMessage,
} from '../integrations/pally/pally.ts';
import { createLog } from '../src/log.ts';
import { makeTempDir } from './helpers.ts';

function mockResponse(status: number, body: string, headers: Record<string, string> = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => map.get(k.toLowerCase()) ?? null },
    text: async () => body,
  };
}

async function captureCli(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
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

test('Pally OAuth helpers: discovery, DCR, PKCE S256, code exchange, refresh, and 0600 token storage', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const pkce = createPkcePair();
    assert.equal(pkce.method, 'S256');
    assert.equal(createHash('sha256').update(pkce.verifier).digest('base64url'), pkce.challenge);

    const fetchFn: FetchLike = async (url, init) => {
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return mockResponse(200, JSON.stringify({
          issuer: 'https://api.app.pally.com',
          authorization_endpoint: 'https://api.app.pally.com/mcp/oauth/authorize',
          token_endpoint: 'https://api.app.pally.com/mcp/oauth/token',
          registration_endpoint: 'https://api.app.pally.com/mcp/oauth/register',
          scopes_supported: ['pally'],
        }));
      }
      if (url.endsWith('/oauth/register')) {
        const body = JSON.parse(String(init?.body)) as { redirect_uris: string[] };
        return mockResponse(201, JSON.stringify({
          client_id: 'pally_cid_1',
          redirect_uris: body.redirect_uris,
          token_endpoint_auth_method: 'none',
        }));
      }
      if (url.endsWith('/oauth/token')) {
        const sp = new URLSearchParams(String(init?.body));
        if (sp.get('grant_type') === 'authorization_code') {
          assert.equal(sp.get('code_verifier'), pkce.verifier);
          return mockResponse(200, JSON.stringify({
            access_token: 'tok_acc_1',
            refresh_token: 'tok_ref_1',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'pally',
          }));
        }
        if (sp.get('grant_type') === 'refresh_token') {
          return mockResponse(200, JSON.stringify({
            access_token: 'tok_acc_2',
            refresh_token: 'tok_ref_2',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'pally',
          }));
        }
      }
      throw new Error(`unexpected url: ${url}`);
    };

    const meta = await discoverOAuth('https://api.app.pally.com/.well-known/oauth-authorization-server', fetchFn);
    assert.equal(meta.token_endpoint, 'https://api.app.pally.com/mcp/oauth/token');

    const reg = await registerClient({
      registrationEndpoint: meta.registration_endpoint!,
      redirectUri: 'http://127.0.0.1:4321/callback',
      scope: 'pally',
      fetchFn,
    });
    assert.equal(reg.client_id, 'pally_cid_1');

    const tok = await exchangeCode({
      tokenEndpoint: meta.token_endpoint,
      code: 'code_123',
      redirectUri: 'http://127.0.0.1:4321/callback',
      clientId: reg.client_id,
      codeVerifier: pkce.verifier,
      fetchFn,
    });
    assert.equal(tok.access_token, 'tok_acc_1');
    assert.equal(tok.refresh_token, 'tok_ref_1');

    const refreshed = await refreshAccessToken({
      tokenEndpoint: meta.token_endpoint,
      refreshToken: tok.refresh_token!,
      clientId: reg.client_id,
      fetchFn,
    });
    assert.equal(refreshed.access_token, 'tok_acc_2');

    const tokenPath = join(dir, 'pally-oauth.json');
    saveTokenRecord(tokenPath, {
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token,
      token_type: 'Bearer',
      scope: 'pally',
      expires_at: refreshed.expires_at,
      client_id: reg.client_id,
      token_endpoint: meta.token_endpoint,
      mcp_url: 'https://api.app.pally.com/mcp',
      updated_at: new Date().toISOString(),
    });
    assert.equal(statSync(tokenPath).mode & 0o777, 0o600);
    assert.equal(loadTokenRecord(tokenPath)?.access_token, 'tok_acc_2');
  } finally {
    cleanup();
  }
});

test('runLoginFlow completes loopback OAuth PKCE + DCR exchange and persists 0600 tokens', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const tokenPath = join(dir, 'pally-login.json');
    let registeredRedirect = '';
    let seenChallenge = '';

    const fetchFn: FetchLike = async (url, init) => {
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return mockResponse(200, JSON.stringify({
          authorization_endpoint: 'https://api.app.pally.com/mcp/oauth/authorize',
          token_endpoint: 'https://api.app.pally.com/mcp/oauth/token',
          registration_endpoint: 'https://api.app.pally.com/mcp/oauth/register',
          scopes_supported: ['pally'],
        }));
      }
      if (url.endsWith('/oauth/register')) {
        const body = JSON.parse(String(init?.body)) as { redirect_uris: string[] };
        registeredRedirect = body.redirect_uris[0];
        return mockResponse(201, JSON.stringify({ client_id: 'cid_loopback', redirect_uris: body.redirect_uris }));
      }
      if (url.endsWith('/oauth/token')) {
        const sp = new URLSearchParams(String(init?.body));
        const verifier = sp.get('code_verifier') ?? '';
        assert.equal(createHash('sha256').update(verifier).digest('base64url'), seenChallenge);
        assert.equal(sp.get('redirect_uri'), registeredRedirect);
        return mockResponse(200, JSON.stringify({
          access_token: 'live_access_tok',
          refresh_token: 'live_refresh_tok',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'pally',
        }));
      }
      throw new Error(`unexpected url: ${url}`);
    };

    const res = await runLoginFlow({
      tokenPath,
      fetchFn,
      timeoutMs: 5000,
      onAuthorizeUrl: (authUrl) => {
        const parsed = new URL(authUrl);
        seenChallenge = parsed.searchParams.get('code_challenge') ?? '';
        const cb = new URL(parsed.searchParams.get('redirect_uri') ?? '');
        cb.searchParams.set('code', 'auth_code_ok');
        cb.searchParams.set('state', parsed.searchParams.get('state') ?? '');
        void fetch(cb.toString());
      },
    });

    assert.equal(res.record.client_id, 'cid_loopback');
    assert.equal(res.record.access_token, 'live_access_tok');
    assert.equal(statSync(tokenPath).mode & 0o777, 0o600);
    assert.equal(loadTokenRecord(tokenPath)?.refresh_token, 'live_refresh_tok');
  } finally {
    cleanup();
  }
});

test('callPallyMcp handles JSON and SSE, sendPallyMessage auto-refreshes on 401 and polls check_pally when wait=true', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const tokenPath = join(dir, 'pally.json');
    saveTokenRecord(tokenPath, {
      access_token: 'stale_access',
      refresh_token: 'ref_tok_1',
      token_type: 'Bearer',
      scope: 'pally',
      expires_at: Date.now() + 3600_000,
      client_id: 'cid_pally',
      token_endpoint: 'https://api.app.pally.com/mcp/oauth/token',
      mcp_url: 'https://api.app.pally.com/mcp',
      updated_at: new Date().toISOString(),
    });

    const sseRes = await callPallyMcp({
      mcpUrl: 'https://api.app.pally.com/mcp',
      accessToken: 'tok_sse',
      method: 'tools/call',
      params: { name: 'message_pally', arguments: { text: 'hello' } },
      fetchFn: async () => mockResponse(
        200,
        'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"SSE reply"}]}}\n\n',
        { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess_sse_1' },
      ),
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.sessionId, 'sess_sse_1');
    assert.deepEqual(sseRes.result, { content: [{ type: 'text', text: 'SSE reply' }] });

    let checkCalls = 0;
    const mockFetch: FetchLike = async (url, init) => {
      if (url.endsWith('/oauth/token')) {
        return mockResponse(200, JSON.stringify({
          access_token: 'fresh_access',
          refresh_token: 'ref_tok_2',
          token_type: 'Bearer',
          expires_in: 3600,
        }));
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers.Authorization === 'Bearer stale_access') {
        return mockResponse(401, '{"error":"unauthorized"}');
      }
      const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      if (rpc.method === 'initialize') {
        return mockResponse(200, JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25' } }), {
          'content-type': 'application/json',
          'mcp-session-id': 'pally_sess_42',
        });
      }
      if (rpc.method === 'notifications/initialized') {
        assert.equal('id' in rpc, false);
        assert.equal(headers['Mcp-Session-Id'], 'pally_sess_42');
        assert.equal(headers['MCP-Protocol-Version'], '2025-11-25');
        return mockResponse(202, '');
      }
      if (rpc.method === 'tools/call' && rpc.params?.name === 'message_pally') {
        assert.equal(headers['Mcp-Session-Id'], 'pally_sess_42');
        assert.equal(headers['MCP-Protocol-Version'], '2025-11-25');
        assert.deepEqual(rpc.params?.arguments, { text: 'Ping Pally' });
        return mockResponse(200, JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ status: 'running', turn_id: 'job_77' }) }] },
        }), { 'content-type': 'application/json', 'mcp-session-id': 'pally_sess_42' });
      }
      if (rpc.method === 'tools/call' && rpc.params?.name === 'check_pally') {
        assert.equal(headers['MCP-Protocol-Version'], '2025-11-25');
        assert.deepEqual(rpc.params?.arguments, { turn_id: 'job_77' });
        checkCalls++;
        const payload = checkCalls < 2
          ? { status: 'running', turn_id: 'job_77' }
          : { status: 'completed', turn_id: 'job_77', reply: 'All set!' };
        return mockResponse(200, JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
        }), { 'content-type': 'application/json', 'mcp-session-id': 'pally_sess_42' });
      }
      throw new Error(`unexpected rpc: ${rpc.method}`);
    };

    const sent = await sendPallyMessage({
      tokenPath,
      message: 'Ping Pally',
      wait: true,
      pollIntervalMs: 10,
      maxWaitMs: 2000,
      fetchFn: mockFetch,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.handle, 'job_77');
    assert.equal(checkCalls, 2);
    assert.ok(sent.text?.includes('All set!'));
    assert.equal(loadTokenRecord(tokenPath)?.access_token, 'fresh_access');

    const directCheck = await checkPallyJob({
      tokenPath,
      handle: 'job_77',
      fetchFn: mockFetch,
    });
    assert.equal(directCheck.ok, true);
    assert.equal(directCheck.handle, 'job_77');

    saveTokenRecord(tokenPath, {
      access_token: 'expiring_soon',
      refresh_token: 'ref_tok_exp',
      token_type: 'Bearer',
      scope: 'pally',
      expires_at: Date.now() + 10_000,
      client_id: 'cid_pally',
      token_endpoint: 'https://api.app.pally.com/mcp/oauth/token',
      mcp_url: 'https://api.app.pally.com/mcp',
      updated_at: new Date().toISOString(),
    });
    let proactiveRefreshed = false;
    const proactiveFetch: FetchLike = async (url, init) => {
      if (url.endsWith('/oauth/token')) {
        proactiveRefreshed = true;
        return mockResponse(200, JSON.stringify({
          access_token: 'proactive_fresh',
          refresh_token: 'ref_tok_proactive',
          token_type: 'Bearer',
          expires_in: 3600,
        }));
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(headers.Authorization, 'Bearer proactive_fresh');
      const rpc = JSON.parse(String(init?.body)) as { id: number; method: string };
      return mockResponse(200, JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { content: [{ type: 'text', text: 'Proactive OK' }] },
      }), { 'content-type': 'application/json' });
    };
    const proactiveRes = await checkPallyJob({ tokenPath, handle: 'job_77', fetchFn: proactiveFetch });
    assert.equal(proactiveRefreshed, true);
    assert.equal(proactiveRes.ok, true);
    assert.equal(loadTokenRecord(tokenPath)?.access_token, 'proactive_fresh');
  } finally {
    cleanup();
  }
});

test('Pally CLI covers --help, status without leaking raw tokens, send, and check', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const tokenPath = join(dir, 'pally-cli.json');
    const help = await captureCli(() => runPallyCli(['--help']));
    assert.equal(help.code, 0);
    assert.ok(help.stdout.includes('usage: node integrations/pally/cli.ts <command> [options]'));

    const emptyStatus = await captureCli(() => runPallyCli(['status', '--json', '--token-path', tokenPath]));
    assert.equal(emptyStatus.code, 0);
    assert.equal(JSON.parse(emptyStatus.stdout).connected, false);

    saveTokenRecord(tokenPath, {
      access_token: 'super-secret-access-token',
      refresh_token: 'super-secret-refresh-token',
      token_type: 'Bearer',
      scope: 'pally',
      expires_at: Date.now() + 3600_000,
      client_id: 'cid_status_1',
      token_endpoint: 'https://api.app.pally.com/mcp/oauth/token',
      mcp_url: 'https://api.app.pally.com/mcp',
      updated_at: new Date().toISOString(),
    });

    const status = await captureCli(() => runPallyCli(['status', '--json', '--token-path', tokenPath]));
    assert.equal(status.code, 0);
    assert.equal(status.stdout.includes('super-secret-access-token'), false);
    assert.equal(status.stdout.includes('super-secret-refresh-token'), false);
    const parsedStatus = JSON.parse(status.stdout) as { connected: boolean; client_id: string; has_refresh_token: boolean };
    assert.equal(parsedStatus.connected, true);
    assert.equal(parsedStatus.client_id, 'cid_status_1');
    assert.equal(parsedStatus.has_refresh_token, true);

    const mockFetch: FetchLike = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body)) as { id: number; method: string; params?: { name?: string } };
      if (rpc.method === 'initialize') {
        return mockResponse(200, JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { ok: true } }), { 'content-type': 'application/json' });
      }
      if (rpc.params?.name === 'message_pally') {
        return mockResponse(200, JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'Sent OK' }] } }), { 'content-type': 'application/json' });
      }
      return mockResponse(200, JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'Done OK' }] } }), { 'content-type': 'application/json' });
    };

    const sendRes = await captureCli(() => runPallyCli(['send', '--token-path', tokenPath, 'Hi Pally'], { fetchFn: mockFetch }));
    assert.equal(sendRes.code, 0);
    assert.equal(sendRes.stdout.trim(), 'Sent OK');

    const checkRes = await captureCli(() => runPallyCli(['check', '--token-path', tokenPath, 'job_1'], { fetchFn: mockFetch }));
    assert.equal(checkRes.code, 0);
    assert.equal(checkRes.stdout.trim(), 'Done OK');

    const latestCheckRes = await captureCli(() => runPallyCli(['check', '--token-path', tokenPath], { fetchFn: mockFetch }));
    assert.equal(latestCheckRes.code, 0);
    assert.equal(latestCheckRes.stdout.trim(), 'Done OK');

    const structuredFetch: FetchLike = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body)) as { id: number; method: string; params?: { name?: string } };
      if (rpc.method === 'initialize') {
        return mockResponse(200, JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25' } }), { 'content-type': 'application/json' });
      }
      if (rpc.method === 'notifications/initialized') {
        return mockResponse(202, '');
      }
      return mockResponse(200, JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          content: [
            { type: 'text', text: 'OK' },
            { type: 'text', text: 'Relay note (not for display)', annotations: { audience: ['assistant'] } },
          ],
          structuredContent: { reply: 'OK', status: 'complete', turn_id: 'msg_123' },
        },
      }), { 'content-type': 'application/json' });
    };
    const structuredRes = await sendPallyMessage({ tokenPath, message: 'ping', wait: true, fetchFn: structuredFetch });
    assert.equal(structuredRes.ok, true);
    assert.equal(structuredRes.text, 'OK');
    assert.equal(structuredRes.handle, 'msg_123');
  } finally {
    cleanup();
  }
});

test('MCP handshake sends initialize -> notifications/initialized (no id) -> tools/call with negotiated MCP-Protocol-Version', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const tokenPath = join(dir, 'pally-handshake.json');
    saveTokenRecord(tokenPath, {
      access_token: 'tok_hs',
      refresh_token: 'ref_hs',
      token_type: 'Bearer',
      scope: 'pally',
      expires_at: Date.now() + 3600_000,
      client_id: 'cid_hs',
      token_endpoint: 'https://api.app.pally.com/mcp/oauth/token',
      mcp_url: 'https://api.app.pally.com/mcp',
      updated_at: new Date().toISOString(),
    });

    const events: Array<{ method: string; hasId: boolean; proto?: string; session?: string }> = [];
    const mockFetch: FetchLike = async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string };
      events.push({
        method: rpc.method,
        hasId: 'id' in rpc,
        proto: headers['MCP-Protocol-Version'],
        session: headers['Mcp-Session-Id'],
      });
      if (rpc.method === 'initialize') {
        return mockResponse(200, JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { protocolVersion: '2025-06-18' },
        }), { 'content-type': 'application/json', 'mcp-session-id': 'sess_neg_1' });
      }
      if (rpc.method === 'notifications/initialized') {
        return mockResponse(202, '');
      }
      if (rpc.method === 'tools/call') {
        return mockResponse(200, JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: 'Negotiated OK' }] },
        }), { 'content-type': 'application/json', 'mcp-session-id': 'sess_neg_1' });
      }
      throw new Error(`unexpected method: ${rpc.method}`);
    };

    const res = await sendPallyMessage({ tokenPath, message: 'Hello', fetchFn: mockFetch });
    assert.equal(res.ok, true);
    assert.equal(res.text, 'Negotiated OK');
    assert.deepEqual(events, [
      { method: 'initialize', hasId: true, proto: undefined, session: undefined },
      { method: 'notifications/initialized', hasId: false, proto: '2025-06-18', session: 'sess_neg_1' },
      { method: 'tools/call', hasId: true, proto: '2025-06-18', session: 'sess_neg_1' },
    ]);
  } finally {
    cleanup();
  }
});

test('callPallyMcp rejects on isError: true, JSON-RPC error, and empty/malformed/mismatched 200 responses, and CLI exits 1', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const tokenPath = join(dir, 'pally-err.json');
    saveTokenRecord(tokenPath, {
      access_token: 'tok_err',
      token_type: 'Bearer',
      expires_at: Date.now() + 3600_000,
      client_id: 'cid_err',
      token_endpoint: 'https://api.app.pally.com/mcp/oauth/token',
      mcp_url: 'https://api.app.pally.com/mcp',
      updated_at: new Date().toISOString(),
    });

    await assert.rejects(
      () => callPallyMcp({
        accessToken: 'tok_err',
        method: 'tools/call',
        id: 5,
        fetchFn: async () => mockResponse(200, '', { 'content-type': 'application/json' }),
      }),
      /Invalid JSON-RPC response/,
    );

    await assert.rejects(
      () => callPallyMcp({
        accessToken: 'tok_err',
        method: 'tools/call',
        id: 5,
        fetchFn: async () => mockResponse(200, 'not-json', { 'content-type': 'application/json' }),
      }),
      /Invalid JSON-RPC response/,
    );

    await assert.rejects(
      () => callPallyMcp({
        accessToken: 'tok_err',
        method: 'tools/call',
        id: 5,
        fetchFn: async () => mockResponse(200, JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} }), { 'content-type': 'application/json' }),
      }),
      /Invalid JSON-RPC response/,
    );

    await assert.rejects(
      () => callPallyMcp({
        accessToken: 'tok_err',
        method: 'tools/call',
        id: 5,
        fetchFn: async () => mockResponse(200, JSON.stringify({ jsonrpc: '2.0', id: 5, error: { code: -32000, message: 'Server boom' } }), { 'content-type': 'application/json' }),
      }),
      /Server boom/,
    );

    const isErrorFetch: FetchLike = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (rpc.method === 'initialize') {
        return mockResponse(200, JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25' } }), { 'content-type': 'application/json' });
      }
      if (rpc.method === 'notifications/initialized') {
        return mockResponse(202, '');
      }
      return mockResponse(200, JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { isError: true, content: [{ type: 'text', text: 'Tool failed upstream' }] },
      }), { 'content-type': 'application/json' });
    };

    await assert.rejects(() => sendPallyMessage({ tokenPath, message: 'hi', fetchFn: isErrorFetch }), /Tool failed upstream/);
    await assert.rejects(() => checkPallyJob({ tokenPath, handle: 'job_1', fetchFn: isErrorFetch }), /Tool failed upstream/);

    const cliIsError = await captureCli(() => runPallyCli(['send', '--token-path', tokenPath, 'hi'], { fetchFn: isErrorFetch }));
    assert.equal(cliIsError.code, 1);
    assert.ok(cliIsError.stderr.includes('Tool failed upstream'));

    const empty200Fetch: FetchLike = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (rpc.method === 'initialize') {
        return mockResponse(200, JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25' } }), { 'content-type': 'application/json' });
      }
      if (rpc.method === 'notifications/initialized') {
        return mockResponse(202, '');
      }
      return mockResponse(200, '', { 'content-type': 'application/json' });
    };

    const cliEmpty = await captureCli(() => runPallyCli(['check', '--token-path', tokenPath, 'job_1'], { fetchFn: empty200Fetch }));
    assert.equal(cliEmpty.code, 1);
    assert.ok(cliEmpty.stderr.includes('Invalid JSON-RPC response'));
  } finally {
    cleanup();
  }
});

test('keep-alive SSE stream returns promptly upon matching id, stalled body aborts within timeout, and wait respects maxWaitMs', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let streamCancelled = false;
    const encoder = new TextEncoder();
    const keepAliveFetch: FetchLike = async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n'));
          controller.enqueue(encoder.encode('event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"Fast SSE"}]}}\n\n'));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return {
        ok: true,
        status: 200,
        headers: {
          get: (name: string) => {
            const low = name.toLowerCase();
            if (low === 'content-type') return 'text/event-stream';
            if (low === 'mcp-session-id') return 'sess_stream';
            return null;
          },
        },
        body,
        text: async () => {
          throw new Error('res.text() should not be called when res.body is present');
        },
      };
    };

    const t0 = Date.now();
    const sseRes = await callPallyMcp({
      accessToken: 'tok_stream',
      method: 'tools/call',
      id: 7,
      timeoutMs: 2000,
      fetchFn: keepAliveFetch,
    });
    assert.ok(Date.now() - t0 < 500);
    assert.equal(streamCancelled, true);
    assert.equal(sseRes.sessionId, 'sess_stream');
    assert.deepEqual(sseRes.result, { content: [{ type: 'text', text: 'Fast SSE' }] });

    const stalledBodyFetch: FetchLike = async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(': keep-alive\n\n'));
        },
      });
      return {
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
        body,
        text: async () => new Promise<string>(() => {}),
      };
    };

    const t1 = Date.now();
    await assert.rejects(
      () => callPallyMcp({
        accessToken: 'tok_stall',
        method: 'tools/call',
        id: 8,
        timeoutMs: 80,
        fetchFn: stalledBodyFetch,
      }),
      /timed out/i,
    );
    assert.ok(Date.now() - t1 < 1000);

    const stalledTextFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
      text: async () => new Promise<string>(() => {}),
    });

    const t2 = Date.now();
    await assert.rejects(
      () => callPallyMcp({
        accessToken: 'tok_stall_text',
        method: 'tools/call',
        id: 9,
        timeoutMs: 80,
        fetchFn: stalledTextFetch,
      }),
      /timed out/i,
    );
    assert.ok(Date.now() - t2 < 1000);

    const tokenPath = join(dir, 'pally-wait.json');
    saveTokenRecord(tokenPath, {
      access_token: 'tok_wait',
      token_type: 'Bearer',
      expires_at: Date.now() + 3600_000,
      client_id: 'cid_wait',
      token_endpoint: 'https://api.app.pally.com/mcp/oauth/token',
      mcp_url: 'https://api.app.pally.com/mcp',
      updated_at: new Date().toISOString(),
    });
    const slowPollFetch: FetchLike = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { name?: string } };
      if (rpc.method === 'initialize') {
        return mockResponse(200, JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25' } }), { 'content-type': 'application/json' });
      }
      if (rpc.method === 'notifications/initialized') {
        return mockResponse(202, '');
      }
      if (rpc.params?.name === 'message_pally') {
        return mockResponse(200, JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ status: 'running', handle: 'job_slow' }) }] },
        }), { 'content-type': 'application/json' });
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
        text: async () => new Promise<string>(() => {}),
      };
    };

    const t3 = Date.now();
    await assert.rejects(
      () => sendPallyMessage({
        tokenPath,
        message: 'slow check',
        wait: true,
        pollIntervalMs: 10,
        maxWaitMs: 100,
        fetchFn: slowPollFetch,
      }),
      /timed out/i,
    );
    assert.ok(Date.now() - t3 < 1000);
  } finally {
    cleanup();
  }
});

test('runLoginFlow rejects cleanly without unhandledRejection when DCR fails or exceeds timeout', async () => {
  const { dir, cleanup } = makeTempDir();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const tokenPath = join(dir, 'pally-fail.json');
    const discoveryPayload = JSON.stringify({
      authorization_endpoint: 'https://api.app.pally.com/mcp/oauth/authorize',
      token_endpoint: 'https://api.app.pally.com/mcp/oauth/token',
      registration_endpoint: 'https://api.app.pally.com/mcp/oauth/register',
      scopes_supported: ['pally'],
    });

    const dcrFailFetch: FetchLike = async (url) => {
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return mockResponse(200, discoveryPayload);
      }
      return mockResponse(500, 'dcr failure');
    };
    await assert.rejects(
      () => runLoginFlow({ tokenPath, timeoutMs: 200, fetchFn: dcrFailFetch }),
      /OAuth client registration failed/,
    );

    const dcrSlowFetch: FetchLike = async (url) => {
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return mockResponse(200, discoveryPayload);
      }
      return new Promise(() => {});
    };
    const t0 = Date.now();
    await assert.rejects(
      () => runLoginFlow({ tokenPath, timeoutMs: 60, fetchFn: dcrSlowFetch }),
      /timed out/i,
    );
    assert.ok(Date.now() - t0 < 1000);

    const cbTimeoutFetch: FetchLike = async (url, init) => {
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return mockResponse(200, discoveryPayload);
      }
      const body = JSON.parse(String(init?.body)) as { redirect_uris: string[] };
      return mockResponse(201, JSON.stringify({ client_id: 'cid_timeout', redirect_uris: body.redirect_uris }));
    };
    await assert.rejects(
      () => runLoginFlow({ tokenPath, timeoutMs: 60, fetchFn: cbTimeoutFetch }),
      /Timed out waiting for OAuth callback/,
    );

    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    cleanup();
  }
});

test('concurrent refreshRecord calls serialize via file lock and perform only 1 upstream refresh', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const tokenPath = join(dir, 'pally-lock.json');
    const lockPath = `${tokenPath}.lock`;
    const staleRec = {
      access_token: 'old_acc',
      refresh_token: 'old_ref',
      token_type: 'Bearer',
      scope: 'pally',
      expires_at: Date.now() + 5_000,
      client_id: 'cid_lock',
      token_endpoint: 'https://api.app.pally.com/mcp/oauth/token',
      mcp_url: 'https://api.app.pally.com/mcp',
      updated_at: new Date().toISOString(),
    };
    saveTokenRecord(tokenPath, staleRec);

    writeFileSync(lockPath, '999999\n', { mode: 0o600 });
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockPath, oldTime, oldTime);

    let upstreamCalls = 0;
    const mockFetch: FetchLike = async () => {
      upstreamCalls++;
      await new Promise((r) => setTimeout(r, 80));
      return mockResponse(200, JSON.stringify({
        access_token: `new_acc_${upstreamCalls}`,
        refresh_token: `new_ref_${upstreamCalls}`,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'pally',
      }));
    };

    const results = await Promise.all([
      refreshRecord(tokenPath, staleRec, mockFetch),
      refreshRecord(tokenPath, staleRec, mockFetch),
      refreshRecord(tokenPath, staleRec, mockFetch),
      refreshRecord(tokenPath, staleRec, mockFetch),
    ]);

    assert.equal(upstreamCalls, 1);
    for (const r of results) {
      assert.equal(r.access_token, 'new_acc_1');
      assert.equal(r.refresh_token, 'new_ref_1');
    }
    assert.equal(loadTokenRecord(tokenPath)?.access_token, 'new_acc_1');
    assert.equal(existsSync(lockPath), false);
  } finally {
    cleanup();
  }
});

test('createPallyOnDone skips sync and missing-token runs, pushes concise [aside] message with auto-refresh, and retries bounded failures', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    assert.equal(PALLY_PREFIX, '[pally]');
    assert.equal(ASIDE_PREFIX, '[aside]');

    const logPath = join(dir, 'pally-push.jsonl');
    const alertsPath = join(dir, 'pally-alerts.jsonl');
    const logger = createLog({ logPath, alertsPath, stderr: false });
    const missingTokenPath = join(dir, 'missing-token.json');
    let fetchCalls = 0;

    const skipHook = createPallyOnDone({
      tokenPath: missingTokenPath,
      alertsPath,
      logger,
      fetchFn: async () => {
        fetchCalls++;
        throw new Error('should not be called');
      },
    });

    const syncDone = await skipHook({
      run_id: 'run_sync_1',
      session_id: 'ses_sync_1',
      status: 'completed',
      outcome: 'completed',
      answer: 'Done inline',
      error: null,
      blocked: false,
      backgrounded: false,
    });
    assert.equal(syncDone, true);
    assert.equal(fetchCalls, 0);

    const missingDone = await skipHook({
      run_id: 'run_bg_missing',
      session_id: 'ses_bg_missing',
      status: 'completed',
      outcome: 'completed',
      answer: 'Done bg',
      error: null,
      blocked: false,
      backgrounded: true,
    });
    assert.equal(missingDone, true);
    assert.equal(fetchCalls, 0);
    const missingAlerts = readFileSync(alertsPath, 'utf8');
    assert.ok(missingAlerts.includes('pally_push_skipped'));
    assert.ok(missingAlerts.includes('missing_token'));

    const truncatedMsg = buildPallyCompletionMessage({
      run_id: 'run_trunc',
      session_id: 'ses_trunc_1',
      title: 'Long report',
      status: 'completed',
      outcome: 'completed',
      answer: 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5',
      error: null,
      blocked: false,
      backgrounded: true,
    });
    assert.ok(truncatedMsg.startsWith('[aside] [completed] session_id=ses_trunc_1 Long report'));
    assert.ok(truncatedMsg.includes('Call session_inspect(session_id="ses_trunc_1") for full output.'));

    const blockedMsg = buildPallyCompletionMessage({
      run_id: 'run_blk',
      session_id: 'ses_blk_1',
      status: 'blocked',
      outcome: 'blocked',
      answer: 'Needs approval',
      error: null,
      blocked: true,
      backgrounded: true,
    });
    assert.ok(blockedMsg.startsWith('[aside] [blocked] session_id=ses_blk_1'));
    assert.ok(blockedMsg.includes('Blocked by guardrails; report to user without resuming.'));

    const tokenPath = join(dir, 'pally-ondone.json');
    saveTokenRecord(tokenPath, {
      access_token: 'secret_old_access',
      refresh_token: 'secret_refresh_1',
      token_type: 'Bearer',
      scope: 'pally',
      expires_at: Date.now() + 3600_000,
      client_id: 'cid_ondone',
      token_endpoint: 'https://api.app.pally.com/mcp/oauth/token',
      mcp_url: 'https://api.app.pally.com/mcp',
      updated_at: new Date().toISOString(),
    });

    const sentMessages: string[] = [];
    const seenMethods: string[] = [];
    const refreshAndPushFetch: FetchLike = async (url, init) => {
      if (url.endsWith('/oauth/token')) {
        return mockResponse(200, JSON.stringify({
          access_token: 'secret_new_access',
          refresh_token: 'secret_refresh_2',
          token_type: 'Bearer',
          expires_in: 3600,
        }));
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers.Authorization === 'Bearer secret_old_access') {
        return mockResponse(401, '{"error":"unauthorized"}');
      }
      const rpc = JSON.parse(String(init?.body)) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: { text?: string } };
      };
      seenMethods.push(rpc.method);
      if (rpc.method === 'initialize') {
        return mockResponse(200, JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25' } }), {
          'content-type': 'application/json',
          'mcp-session-id': 'sess_ondone',
        });
      }
      if (rpc.method === 'notifications/initialized') {
        return mockResponse(202, '');
      }
      if (rpc.method === 'tools/call' && rpc.params?.name === 'message_pally') {
        sentMessages.push(String(rpc.params.arguments?.text ?? ''));
        return mockResponse(200, JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ status: 'running', turn_id: 'turn_bg_1' }) }] },
        }), { 'content-type': 'application/json', 'mcp-session-id': 'sess_ondone' });
      }
      throw new Error(`unexpected call: ${rpc.method}`);
    };

    const okHook = createPallyOnDone({
      tokenPath,
      alertsPath,
      logger,
      fetchFn: refreshAndPushFetch,
    });
    const pushedOk = await okHook({
      run_id: 'run_bg_ok',
      session_id: 'ses_bg_ok',
      title: 'Check dashboard',
      status: 'completed',
      outcome: 'completed',
      answer: 'A'.repeat(420),
      error: null,
      blocked: false,
      backgrounded: true,
    });
    assert.equal(pushedOk, true);
    assert.equal(sentMessages.length, 1);
    assert.ok(sentMessages[0].includes('[aside] [completed] session_id=ses_bg_ok Check dashboard'));
    assert.ok(sentMessages[0].includes('Call session_inspect(session_id="ses_bg_ok") for full output.'));
    assert.equal(seenMethods.includes('tools/call'), true);
    assert.equal(loadTokenRecord(tokenPath)?.access_token, 'secret_new_access');
    const logAfterOk = readFileSync(logPath, 'utf8');
    assert.ok(logAfterOk.includes('pally_push'));
    assert.equal(logAfterOk.includes('secret_old_access'), false);
    assert.equal(logAfterOk.includes('secret_new_access'), false);
    assert.equal(logAfterOk.includes('secret_refresh_1'), false);
    assert.equal(logAfterOk.includes('secret_refresh_2'), false);

    const failLogPath = join(dir, 'pally-fail.jsonl');
    const failAlertsPath = join(dir, 'pally-fail-alerts.jsonl');
    const failLogger = createLog({ logPath: failLogPath, alertsPath: failAlertsPath, stderr: false });
    let failAttempts = 0;
    const failHook = createPallyOnDone({
      tokenPath,
      alertsPath: failAlertsPath,
      logger: failLogger,
      maxAttempts: 3,
      fetchFn: async () => {
        failAttempts++;
        return mockResponse(500, 'upstream error Bearer secret_leak_attempt');
      },
    });
    const failEvent = {
      run_id: 'run_bg_fail',
      session_id: 'ses_bg_fail',
      status: 'error' as const,
      outcome: 'error',
      answer: null,
      error: 'Something failed',
      blocked: false,
      backgrounded: true,
    };
    assert.equal(await failHook(failEvent), false);
    assert.equal(await failHook(failEvent), false);
    assert.equal(await failHook(failEvent), true);
    assert.equal(failAttempts, 3);
    const failAlertsRaw = readFileSync(failAlertsPath, 'utf8');
    assert.equal((failAlertsRaw.match(/pally_push_failed/g) ?? []).length, 3);
    assert.equal(failAlertsRaw.includes('secret_leak_attempt'), false);
    assert.equal(failAlertsRaw.includes('secret_new_access'), false);
    assert.equal(failAlertsRaw.includes('secret_refresh_2'), false);
  } finally {
    cleanup();
  }
});

test('buildPallyCompletionMessage redacts secrets and local paths and omits synthetic run_id as session lookup hint', () => {
  const msg = buildPallyCompletionMessage({
    run_id: 'run_secret_99',
    session_id: null,
    status: 'error',
    outcome: 'error',
    answer: null,
    error: 'Upstream Bearer pally_tok_secret_999 failed at /Users/bob/.config/secret.json',
    blocked: false,
    backgrounded: true,
  });
  assert.equal(msg.includes('pally_tok_secret_999'), false);
  assert.equal(msg.includes('/Users/bob'), false);
  assert.equal(msg.includes('run_secret_99'), false);
  assert.ok(msg.includes('[REDACTED]'));
  assert.ok(msg.includes('[REDACTED_PATH]'));
});
