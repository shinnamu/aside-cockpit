import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.ts';
import { isValidOAuthIssuer, loadConfig } from '../src/config.ts';
import { startHttp } from '../src/http.ts';
import { createTestHarness, makeTempDir } from './helpers.ts';

function makePkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function captureCli(fn: () => Promise<number | null>): Promise<{ code: number | null; stdout: string; stderr: string }> {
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

test('OAuth config parsing and startup validation in runCli and startHttp', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    assert.equal(isValidOAuthIssuer('https://example.ts.net/aside'), true);
    assert.equal(isValidOAuthIssuer('http://127.0.0.1:2040'), true);
    assert.equal(isValidOAuthIssuer('http://localhost:2040/prefix'), true);
    assert.equal(isValidOAuthIssuer('http://[::1]:2040'), true);
    assert.equal(isValidOAuthIssuer('http://example.com'), false);
    assert.equal(isValidOAuthIssuer('ftp://example.com'), false);
    assert.equal(isValidOAuthIssuer('https://example.com/?q=1'), false);

    const cfg = loadConfig({
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_OAUTH_ISSUER: 'https://host.ts.net/aside///',
      ASIDE_COCKPIT_PATH: '/mcp',
    });
    assert.equal(cfg.oauthIssuer, 'https://host.ts.net/aside');
    assert.equal(cfg.oauthResource, 'https://host.ts.net/aside/mcp');
    assert.equal(cfg.oauthStatePath, join(dir, 'oauth.json'));

    const cfgCustom = loadConfig({
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_OAUTH_ISSUER: 'https://host.ts.net/',
      ASIDE_COCKPIT_OAUTH_RESOURCE: 'https://host.ts.net/custom/',
      ASIDE_COCKPIT_OAUTH_STATE_PATH: join(dir, 'custom-oauth.json'),
    });
    assert.equal(cfgCustom.oauthIssuer, 'https://host.ts.net');
    assert.equal(cfgCustom.oauthResource, 'https://host.ts.net/custom');
    assert.equal(cfgCustom.oauthStatePath, join(dir, 'custom-oauth.json'));

    const noAuthCli = await captureCli(() => runCli(['serve', '--no-auth'], {
      env: {
        ASIDE_COCKPIT_STATE_DIR: dir,
        ASIDE_COCKPIT_SECRET: 'a'.repeat(32),
        ASIDE_COCKPIT_OAUTH_ISSUER: 'https://host.ts.net',
      },
    }));
    assert.equal(noAuthCli.code, 2);

    const shortSecretCli = await captureCli(() => runCli(['serve'], {
      env: {
        ASIDE_COCKPIT_STATE_DIR: dir,
        ASIDE_COCKPIT_SECRET: 'too-short',
        ASIDE_COCKPIT_OAUTH_ISSUER: 'https://host.ts.net',
      },
    }));
    assert.equal(shortSecretCli.code, 2);

    const badIssuerCli = await captureCli(() => runCli(['serve'], {
      env: {
        ASIDE_COCKPIT_STATE_DIR: dir,
        ASIDE_COCKPIT_SECRET: 'a'.repeat(32),
        ASIDE_COCKPIT_OAUTH_ISSUER: 'http://evil.example.com',
      },
    }));
    assert.equal(badIssuerCli.code, 2);

    const hBadIssuer = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: 'a'.repeat(32),
      ASIDE_COCKPIT_OAUTH_ISSUER: 'http://evil.example.com',
      ASIDE_COCKPIT_PORT: '0',
    });
    await assert.rejects(
      () => startHttp({ core: hBadIssuer.core, config: hBadIssuer.config, inflight: hBadIssuer.inflight, logger: hBadIssuer.logger, watch: false }),
      /ASIDE_COCKPIT_OAUTH_ISSUER/,
    );

    const hNoAuth = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: 'a'.repeat(32),
      ASIDE_COCKPIT_NO_AUTH: 'true',
      ASIDE_COCKPIT_OAUTH_ISSUER: 'https://host.ts.net',
      ASIDE_COCKPIT_PORT: '0',
    });
    await assert.rejects(
      () => startHttp({ core: hNoAuth.core, config: hNoAuth.config, inflight: hNoAuth.inflight, logger: hNoAuth.logger, watch: false }),
      /--no-auth/,
    );
  } finally {
    cleanup();
  }
});

test('/health returns 200 locally with oauth flag and 404 when proxy headers are present', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 'h'.repeat(32);
    const h = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: secret,
      ASIDE_COCKPIT_PORT: '0',
    });
    const handle = await startHttp({ core: h.core, config: h.config, inflight: h.inflight, logger: h.logger, watch: false });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const localRes = await fetch(`${base}/health`);
      assert.equal(localRes.status, 200);
      const localJson = await localRes.json() as { ok: boolean; oauth: boolean };
      assert.equal(localJson.ok, true);
      assert.equal(localJson.oauth, false);

      const funnelRes = await fetch(`${base}/health`, { headers: { 'Tailscale-Funnel-Request': '?1' } });
      assert.equal(funnelRes.status, 404);

      const xffRes = await fetch(`${base}/health`, { headers: { 'X-Forwarded-For': '203.0.113.10' } });
      assert.equal(xffRes.status, 404);
    } finally {
      await handle.close();
    }
  } finally {
    cleanup();
  }
});

test('OAuth 2.1 end-to-end: discovery (root & subpath), DCR, consent, PKCE S256, token refresh, restart persistence, and WWW-Authenticate', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 's'.repeat(32);
    const issuer = 'https://box.ts.net/aside';
    const statePath = join(dir, 'oauth.json');

    const startTestServer = async () => {
      const h = createTestHarness(
        dir,
        async (_cmd, args) => {
          if (args[0] === 'session' && args[1] === 'list') {
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({ sessions: [{ id: 'ses_oauth_1', status: 'idle', title: 'OAuth Run' }] }),
              stderr: '',
              timedOut: false,
            };
          }
          throw new Error(`unexpected: ${args.join(' ')}`);
        },
        {
          ASIDE_COCKPIT_SECRET: secret,
          ASIDE_COCKPIT_PORT: '0',
          ASIDE_COCKPIT_OAUTH_ISSUER: issuer,
          ASIDE_COCKPIT_OAUTH_STATE_PATH: statePath,
        },
      );
      const handle = await startHttp({ core: h.core, config: h.config, inflight: h.inflight, logger: h.logger, watch: false });
      return { h, handle };
    };

    const s1 = await startTestServer();
    let accessToken = '';
    let refreshToken = '';
    let clientId = '';
    try {
      const base = `http://127.0.0.1:${s1.handle.port}`;

      const health = await (await fetch(`${base}/health`)).json() as { ok: boolean; oauth: boolean };
      assert.equal(health.ok, true);
      assert.equal(health.oauth, true);

      for (const path of [
        '/.well-known/oauth-protected-resource',
        '/.well-known/oauth-protected-resource/mcp',
        '/.well-known/oauth-protected-resource/aside',
        '/.well-known/oauth-protected-resource/aside/mcp',
        '/aside/.well-known/oauth-protected-resource',
      ]) {
        const prmRes = await fetch(`${base}${path}`);
        assert.equal(prmRes.status, 200, `PRM failed on ${path}`);
        const prm = await prmRes.json() as { resource: string; authorization_servers: string[]; bearer_methods_supported: string[]; scopes_supported: string[] };
        assert.equal(prm.resource, 'https://box.ts.net/aside/mcp');
        assert.deepEqual(prm.authorization_servers, [issuer]);
        assert.deepEqual(prm.bearer_methods_supported, ['header']);
        assert.deepEqual(prm.scopes_supported, ['mcp']);
      }

      for (const path of [
        '/.well-known/oauth-authorization-server',
        '/.well-known/openid-configuration',
        '/aside/.well-known/oauth-authorization-server',
        '/aside/.well-known/openid-configuration',
        '/.well-known/oauth-authorization-server/aside',
        '/.well-known/openid-configuration/aside',
      ]) {
        const asmRes = await fetch(`${base}${path}`);
        assert.equal(asmRes.status, 200, `ASM failed on ${path}`);
        const asm = await asmRes.json() as Record<string, unknown>;
        assert.equal(asm.issuer, issuer);
        assert.equal(asm.authorization_endpoint, `${issuer}/oauth/authorize`);
        assert.equal(asm.token_endpoint, `${issuer}/oauth/token`);
        assert.equal(asm.registration_endpoint, `${issuer}/oauth/register`);
        assert.equal(asm.authorization_response_iss_parameter_supported, true);
        assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);
      }

      const preflight = await fetch(`${base}/.well-known/oauth-authorization-server`, { method: 'OPTIONS' });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), '*');

      const unauthMcp = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(unauthMcp.status, 401);
      assert.equal(
        unauthMcp.headers.get('www-authenticate'),
        `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource"`,
      );
      assert.ok((unauthMcp.headers.get('access-control-expose-headers') ?? '').includes('WWW-Authenticate'));

      const badDcr = await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['http://evil.example.com/cb'] }),
      });
      assert.equal(badDcr.status, 400);
      assert.equal((await badDcr.json() as { error: string }).error, 'invalid_redirect_uri');

      const redirectUri = 'https://client.example.com/callback';
      const dcrRes = await fetch(`${base}/aside/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Test <Client>',
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
        }),
      });
      assert.equal(dcrRes.status, 201);
      const dcr = await dcrRes.json() as { client_id: string; token_endpoint_auth_method: string };
      clientId = dcr.client_id;
      assert.equal(dcr.token_endpoint_auth_method, 'none');

      const badClientAuthz = await fetch(`${base}/oauth/authorize?client_id=unknown&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256`, {
        redirect: 'manual',
      });
      assert.equal(badClientAuthz.status, 400);

      const badPkce = await fetch(`${base}/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=short&code_challenge_method=plain&state=st1`, {
        redirect: 'manual',
      });
      assert.equal(badPkce.status, 302);
      const badPkceLoc = new URL(badPkce.headers.get('location') ?? '');
      assert.equal(badPkceLoc.searchParams.get('error'), 'invalid_request');
      assert.equal(badPkceLoc.searchParams.get('iss'), issuer);
      assert.equal(badPkceLoc.searchParams.get('state'), 'st1');

      const pkce = makePkce();
      const authzQuery = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        state: 'st_ok',
        scope: 'mcp',
      });

      const consentGet = await fetch(`${base}/oauth/authorize?${authzQuery.toString()}`);
      assert.equal(consentGet.status, 200);
      assert.equal(consentGet.headers.get('x-frame-options'), 'DENY');
      assert.equal(consentGet.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(consentGet.headers.get('cache-control'), 'no-store');
      assert.ok((consentGet.headers.get('content-security-policy') ?? '').includes("form-action 'self'"));
      const consentHtml = await consentGet.text();
      assert.ok(consentHtml.includes('Test &lt;Client&gt;'));
      assert.equal(consentHtml.includes('Test <Client>'), false);

      const denyBody = new URLSearchParams(authzQuery);
      denyBody.set('decision', 'deny');
      const denyRes = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: denyBody.toString(),
        redirect: 'manual',
      });
      assert.equal(denyRes.status, 302);
      const denyLoc = new URL(denyRes.headers.get('location') ?? '');
      assert.equal(denyLoc.searchParams.get('error'), 'access_denied');
      assert.equal(denyLoc.searchParams.get('iss'), issuer);
      assert.equal(denyLoc.searchParams.get('state'), 'st_ok');

      const wrongBody = new URLSearchParams(authzQuery);
      wrongBody.set('decision', 'approve');
      wrongBody.set('secret', 'wrong-secret');
      const wrongRes = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: wrongBody.toString(),
        redirect: 'manual',
      });
      assert.equal(wrongRes.status, 403);
      assert.ok((await wrongRes.text()).includes('Invalid server secret'));

      const approveBody = new URLSearchParams(authzQuery);
      approveBody.set('decision', 'approve');
      approveBody.set('secret', secret);
      const approveRes = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: approveBody.toString(),
        redirect: 'manual',
      });
      assert.equal(approveRes.status, 302);
      const approveLoc = new URL(approveRes.headers.get('location') ?? '');
      const code = approveLoc.searchParams.get('code') ?? '';
      assert.ok(code.length >= 32);
      assert.equal(approveLoc.searchParams.get('iss'), issuer);
      assert.equal(approveLoc.searchParams.get('state'), 'st_ok');

      const wrongVerifierRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: 'x'.repeat(43),
        }).toString(),
      });
      assert.equal(wrongVerifierRes.status, 400);

      const reuseCodeRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: pkce.verifier,
        }).toString(),
      });
      assert.equal(reuseCodeRes.status, 400);

      const approve2 = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: approveBody.toString(),
        redirect: 'manual',
      });
      const code2 = new URL(approve2.headers.get('location') ?? '').searchParams.get('code') ?? '';

      const tokRes = await fetch(`${base}/aside/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code2,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: pkce.verifier,
        }).toString(),
      });
      assert.equal(tokRes.status, 200);
      assert.equal(tokRes.headers.get('cache-control'), 'no-store');
      assert.equal(tokRes.headers.get('pragma'), 'no-cache');
      const tokJson = await tokRes.json() as { access_token: string; refresh_token: string; token_type: string; expires_in: number };
      accessToken = tokJson.access_token;
      refreshToken = tokJson.refresh_token;
      assert.equal(tokJson.token_type, 'Bearer');
      assert.equal(tokJson.expires_in, 86400);

      const rawState = readFileSync(statePath, 'utf8');
      assert.equal(rawState.includes(accessToken), false);
      assert.equal(rawState.includes(refreshToken), false);
      assert.equal(statSync(statePath).mode & 0o777, 0o600);

      const callWithOAuth = await fetch(`${base}/aside/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'session_list', arguments: {} } }),
      });
      assert.equal(callWithOAuth.status, 200);

      const callWithStatic = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
      });
      assert.equal(callWithStatic.status, 200);

      const refreshRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: clientId,
        }),
      });
      assert.equal(refreshRes.status, 200);
      const refreshed = await refreshRes.json() as { access_token: string; refresh_token: string };
      assert.notEqual(refreshed.access_token, accessToken);
      assert.notEqual(refreshed.refresh_token, refreshToken);

      const oldRefreshRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: clientId,
        }),
      });
      assert.equal(oldRefreshRes.status, 400);

      accessToken = refreshed.access_token;
    } finally {
      await s1.handle.close();
    }

    const s2 = await startTestServer();
    try {
      const callAfterRestart = await fetch(`http://127.0.0.1:${s2.handle.port}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
      });
      assert.equal(callAfterRestart.status, 200);
    } finally {
      await s2.handle.close();
    }
  } finally {
    cleanup();
  }
});

test('OAuth 2.1 confidential clients (Basic & Post) and consent secret rate limiting', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 'c'.repeat(32);
    const statePath = join(dir, 'oauth.json');
    const h = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: secret,
      ASIDE_COCKPIT_PORT: '0',
      ASIDE_COCKPIT_OAUTH_ISSUER: 'http://127.0.0.1:2040',
      ASIDE_COCKPIT_OAUTH_STATE_PATH: statePath,
    });
    const handle = await startHttp({ core: h.core, config: h.config, inflight: h.inflight, logger: h.logger, watch: false });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const redirectUri = 'http://127.0.0.1:9999/cb';

      const basicReg = await (await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'client_secret_basic' }),
      })).json() as { client_id: string; client_secret: string };
      assert.ok(basicReg.client_secret.length === 64);

      const postReg = await (await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'client_secret_post' }),
      })).json() as { client_id: string; client_secret: string };
      assert.ok(postReg.client_secret.length === 64);

      const rawState = readFileSync(statePath, 'utf8');
      assert.equal(rawState.includes(basicReg.client_secret), false);
      assert.equal(rawState.includes(postReg.client_secret), false);

      const pkce1 = makePkce();
      const approveBasic = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: basicReg.client_id,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: pkce1.challenge,
          code_challenge_method: 'S256',
          decision: 'approve',
          secret,
        }).toString(),
        redirect: 'manual',
      });
      const code1 = new URL(approveBasic.headers.get('location') ?? '').searchParams.get('code') ?? '';

      const basicTokBad = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code1,
          redirect_uri: redirectUri,
          client_id: basicReg.client_id,
          code_verifier: pkce1.verifier,
        }).toString(),
      });
      assert.equal(basicTokBad.status, 401);

      const basicTokOk = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(`${basicReg.client_id}:${basicReg.client_secret}`).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code1,
          redirect_uri: redirectUri,
          code_verifier: pkce1.verifier,
        }).toString(),
      });
      assert.equal(basicTokOk.status, 200);

      const pkce2 = makePkce();
      const approvePost = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: postReg.client_id,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: pkce2.challenge,
          code_challenge_method: 'S256',
          decision: 'approve',
          secret,
        }).toString(),
        redirect: 'manual',
      });
      const code2 = new URL(approvePost.headers.get('location') ?? '').searchParams.get('code') ?? '';

      const postTokOk = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code2,
          redirect_uri: redirectUri,
          client_id: postReg.client_id,
          client_secret: postReg.client_secret,
          code_verifier: pkce2.verifier,
        }).toString(),
      });
      assert.equal(postTokOk.status, 200);

      const badForm = new URLSearchParams({
        client_id: postReg.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        code_challenge: pkce2.challenge,
        code_challenge_method: 'S256',
        decision: 'approve',
        secret: 'nope',
      }).toString();

      for (let i = 0; i < 10; i++) {
        const failRes = await fetch(`${base}/oauth/authorize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: badForm,
          redirect: 'manual',
        });
        assert.equal(failRes.status, 403);
      }

      const limited = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: badForm,
        redirect: 'manual',
      });
      assert.equal(limited.status, 429);
    } finally {
      await handle.close();
    }
  } finally {
    cleanup();
  }
});

test('OAuth 2.1 validates resource and scope on authorize/token/refresh and binds tokens to issuer + resource', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 'r'.repeat(32);
    const issuer = 'https://box.ts.net/aside';
    const expectedResource = 'https://box.ts.net/aside/mcp';
    const statePath = join(dir, 'oauth.json');

    const startWith = async (overrides: Record<string, string> = {}) => {
      const h = createTestHarness(
        dir,
        async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }),
        {
          ASIDE_COCKPIT_SECRET: secret,
          ASIDE_COCKPIT_PORT: '0',
          ASIDE_COCKPIT_OAUTH_ISSUER: issuer,
          ASIDE_COCKPIT_OAUTH_STATE_PATH: statePath,
          ...overrides,
        },
      );
      return startHttp({ core: h.core, config: h.config, inflight: h.inflight, logger: h.logger, watch: false });
    };

    let accessToken = '';
    const s1 = await startWith();
    try {
      const base = `http://127.0.0.1:${s1.port}`;
      const redirectUri = 'https://client.example.com/cb';
      const dcr = await (await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
      })).json() as { client_id: string };

      const pkce = makePkce();

      const badClientRes = await fetch(`${base}/oauth/authorize?${new URLSearchParams({
        client_id: 'unknown_client',
        redirect_uri: redirectUri,
        response_type: 'code',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        resource: 'https://evil.example.com/mcp',
      }).toString()}`, { redirect: 'manual' });
      assert.equal(badClientRes.status, 400);

      const badTargetGet = await fetch(`${base}/oauth/authorize?${new URLSearchParams({
        client_id: dcr.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        state: 'st_res',
        resource: 'https://evil.example.com/mcp',
      }).toString()}`, { redirect: 'manual' });
      assert.equal(badTargetGet.status, 302);
      const badTargetGetLoc = new URL(badTargetGet.headers.get('location') ?? '');
      assert.equal(badTargetGetLoc.searchParams.get('error'), 'invalid_target');
      assert.equal(badTargetGetLoc.searchParams.get('iss'), issuer);
      assert.equal(badTargetGetLoc.searchParams.get('state'), 'st_res');

      const badTargetPost = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
          state: 'st_res_post',
          resource: 'https://evil.example.com/mcp',
          decision: 'approve',
          secret,
        }).toString(),
        redirect: 'manual',
      });
      assert.equal(badTargetPost.status, 302);
      const badTargetPostLoc = new URL(badTargetPost.headers.get('location') ?? '');
      assert.equal(badTargetPostLoc.searchParams.get('error'), 'invalid_target');
      assert.equal(badTargetPostLoc.searchParams.get('iss'), issuer);
      assert.equal(badTargetPostLoc.searchParams.get('state'), 'st_res_post');

      const badScopeGet = await fetch(`${base}/oauth/authorize?${new URLSearchParams({
        client_id: dcr.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        state: 'st_scope',
        scope: 'mcp admin',
      }).toString()}`, { redirect: 'manual' });
      assert.equal(badScopeGet.status, 302);
      const badScopeLoc = new URL(badScopeGet.headers.get('location') ?? '');
      assert.equal(badScopeLoc.searchParams.get('error'), 'invalid_scope');
      assert.equal(badScopeLoc.searchParams.get('iss'), issuer);
      assert.equal(badScopeLoc.searchParams.get('state'), 'st_scope');

      const consentRes = await fetch(`${base}/oauth/authorize?${new URLSearchParams({
        client_id: dcr.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        state: 'st_ok',
        resource: expectedResource,
      }).toString()}`);
      assert.equal(consentRes.status, 200);
      const consentHtml = await consentRes.text();
      assert.ok(consentHtml.includes(expectedResource));
      assert.ok(consentHtml.includes('<dt>Scope</dt><dd>mcp</dd>'));

      const approve = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
          resource: expectedResource,
          scope: 'mcp',
          decision: 'approve',
          secret,
        }).toString(),
        redirect: 'manual',
      });
      assert.equal(approve.status, 302);
      const code = new URL(approve.headers.get('location') ?? '').searchParams.get('code') ?? '';

      const badTokenRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: dcr.client_id,
          code_verifier: pkce.verifier,
          resource: 'https://other.example.com/mcp',
        }).toString(),
      });
      assert.equal(badTokenRes.status, 400);
      assert.equal((await badTokenRes.json() as { error: string }).error, 'invalid_target');

      const tokRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: dcr.client_id,
          code_verifier: pkce.verifier,
          resource: expectedResource,
        }).toString(),
      });
      assert.equal(tokRes.status, 200);
      const tokJson = await tokRes.json() as { access_token: string; refresh_token: string };
      accessToken = tokJson.access_token;

      const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as { tokens: Array<{ issuer?: string; resource?: string }> };
      assert.equal(persisted.tokens[0].issuer, issuer);
      assert.equal(persisted.tokens[0].resource, expectedResource);

      const badRefreshTarget = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: tokJson.refresh_token,
          client_id: dcr.client_id,
          resource: 'https://wrong.example.com/mcp',
        }),
      });
      assert.equal(badRefreshTarget.status, 400);
      assert.equal((await badRefreshTarget.json() as { error: string }).error, 'invalid_target');

      const badRefreshScope = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: tokJson.refresh_token,
          client_id: dcr.client_id,
          scope: 'mcp write',
        }),
      });
      assert.equal(badRefreshScope.status, 400);
      assert.equal((await badRefreshScope.json() as { error: string }).error, 'invalid_scope');

      const okRefresh = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: tokJson.refresh_token,
          client_id: dcr.client_id,
          resource: expectedResource,
          scope: 'mcp',
        }),
      });
      assert.equal(okRefresh.status, 200);
      const refreshed = await okRefresh.json() as { access_token: string };
      accessToken = refreshed.access_token;
    } finally {
      await s1.close();
    }

    const sDiffResource = await startWith({ ASIDE_COCKPIT_OAUTH_RESOURCE: 'https://box.ts.net/aside/other' });
    try {
      const res = await fetch(`http://127.0.0.1:${sDiffResource.port}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(res.status, 401);
    } finally {
      await sDiffResource.close();
    }

    const sDiffIssuer = await startWith({
      ASIDE_COCKPIT_OAUTH_ISSUER: 'https://other.ts.net/aside',
      ASIDE_COCKPIT_OAUTH_RESOURCE: expectedResource,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${sDiffIssuer.port}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(res.status, 401);
    } finally {
      await sDiffIssuer.close();
    }

    const sSame = await startWith();
    try {
      const res = await fetch(`http://127.0.0.1:${sSame.port}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(res.status, 200);
    } finally {
      await sSame.close();
    }
  } finally {
    cleanup();
  }
});

test('corrupt or malformed oauth.json causes startup failure without modifying file on disk', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 'k'.repeat(32);
    const statePath = join(dir, 'oauth.json');

    const corruptJson = '{"version":1, broken';
    writeFileSync(statePath, corruptJson, { mode: 0o600 });
    const h1 = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: secret,
      ASIDE_COCKPIT_PORT: '0',
      ASIDE_COCKPIT_OAUTH_ISSUER: 'https://box.ts.net',
      ASIDE_COCKPIT_OAUTH_STATE_PATH: statePath,
    });
    await assert.rejects(
      () => startHttp({ core: h1.core, config: h1.config, inflight: h1.inflight, logger: h1.logger, watch: false }),
      /Corrupt JSON/,
    );
    assert.equal(readFileSync(statePath, 'utf8'), corruptJson);

    const badShape = '{"version":1,"clients":"nope","tokens":[]}';
    writeFileSync(statePath, badShape, { mode: 0o600 });
    const h2 = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: secret,
      ASIDE_COCKPIT_PORT: '0',
      ASIDE_COCKPIT_OAUTH_ISSUER: 'https://box.ts.net',
      ASIDE_COCKPIT_OAUTH_STATE_PATH: statePath,
    });
    await assert.rejects(
      () => startHttp({ core: h2.core, config: h2.config, inflight: h2.inflight, logger: h2.logger, watch: false }),
      /Invalid OAuth state file/,
    );
    assert.equal(readFileSync(statePath, 'utf8'), badShape);
  } finally {
    cleanup();
  }
});

test('DCR client cap preserves active clients (tokens and pending codes) and returns 429 when full of active clients', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 'd'.repeat(32);
    const issuer = 'https://box.ts.net';
    const resource = 'https://box.ts.net/mcp';
    const statePath = join(dir, 'oauth-cap.json');
    const h = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: secret,
      ASIDE_COCKPIT_PORT: '0',
      ASIDE_COCKPIT_OAUTH_ISSUER: issuer,
      ASIDE_COCKPIT_OAUTH_STATE_PATH: statePath,
    });
    const handle = await startHttp({ core: h.core, config: h.config, inflight: h.inflight, logger: h.logger, watch: false });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const redirectUri = 'https://client.example.com/cb';

      const regClient = async (name: string) => {
        const res = await fetch(`${base}/oauth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri] }),
        });
        assert.equal(res.status, 201);
        return (await res.json() as { client_id: string }).client_id;
      };

      const activeTokenClient = await regClient('active-token');
      const pkceTok = makePkce();
      const approveTok = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: activeTokenClient,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: pkceTok.challenge,
          code_challenge_method: 'S256',
          decision: 'approve',
          secret,
        }).toString(),
        redirect: 'manual',
      });
      const codeTok = new URL(approveTok.headers.get('location') ?? '').searchParams.get('code') ?? '';
      const tokRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: codeTok,
          redirect_uri: redirectUri,
          client_id: activeTokenClient,
          code_verifier: pkceTok.verifier,
        }).toString(),
      });
      assert.equal(tokRes.status, 200);
      const { refresh_token: activeRefresh } = await tokRes.json() as { refresh_token: string };

      const activeCodeClient = await regClient('active-code');
      const pkceCode = makePkce();
      const approvePending = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: activeCodeClient,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: pkceCode.challenge,
          code_challenge_method: 'S256',
          decision: 'approve',
          secret,
        }).toString(),
        redirect: 'manual',
      });
      const pendingCode = new URL(approvePending.headers.get('location') ?? '').searchParams.get('code') ?? '';

      const inactiveIds: string[] = [];
      for (let i = 0; i < 62; i++) {
        inactiveIds.push(await regClient(`inactive-${i}`));
      }

      const overflowId = await regClient('overflow-client');
      assert.ok(overflowId.startsWith('cid_'));

      const saved = JSON.parse(readFileSync(statePath, 'utf8')) as { clients: Array<{ client_id: string }> };
      const savedIds = new Set(saved.clients.map((c) => c.client_id));
      assert.equal(saved.clients.length, 64);
      assert.equal(savedIds.has(activeTokenClient), true);
      assert.equal(savedIds.has(activeCodeClient), true);
      assert.equal(savedIds.has(inactiveIds[0]), false);
      assert.equal(savedIds.has(overflowId), true);

      const refreshCheck = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: activeRefresh,
          client_id: activeTokenClient,
        }),
      });
      assert.equal(refreshCheck.status, 200);

      const codeCheck = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: pendingCode,
          redirect_uri: redirectUri,
          client_id: activeCodeClient,
          code_verifier: pkceCode.verifier,
        }).toString(),
      });
      assert.equal(codeCheck.status, 200);
    } finally {
      await handle.close();
    }

    const fullPath = join(dir, 'oauth-full.json');
    const now = Date.now();
    const fullClients = Array.from({ length: 64 }, (_, i) => ({
      client_id: `cid_active_${i}`,
      redirect_uris: ['https://client.example.com/cb'],
      token_endpoint_auth_method: 'none',
      created_at: now - (64 - i) * 1000,
    }));
    const fullTokens = fullClients.map((c, i) => ({
      client_id: c.client_id,
      issuer,
      resource,
      scope: 'mcp',
      access_hash: createHash('sha256').update(`acc_${i}`).digest('hex'),
      access_expires_at: now + 3600_000,
      refresh_hash: createHash('sha256').update(`ref_${i}`).digest('hex'),
      refresh_expires_at: now + 86400_000,
      created_at: now,
    }));
    writeFileSync(fullPath, JSON.stringify({ version: 1, clients: fullClients, tokens: fullTokens }, null, 2), { mode: 0o600 });

    const hFull = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: secret,
      ASIDE_COCKPIT_PORT: '0',
      ASIDE_COCKPIT_OAUTH_ISSUER: issuer,
      ASIDE_COCKPIT_OAUTH_STATE_PATH: fullPath,
    });
    const fullHandle = await startHttp({ core: hFull.core, config: hFull.config, inflight: hFull.inflight, logger: hFull.logger, watch: false });
    try {
      const fullRes = await fetch(`http://127.0.0.1:${fullHandle.port}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://new.example.com/cb'] }),
      });
      assert.equal(fullRes.status, 429);
      const errJson = await fullRes.json() as { error: string; error_description: string };
      assert.equal(errJson.error, 'too_many_clients');
      assert.equal(errJson.error_description, 'Active client limit reached');

      const after = JSON.parse(readFileSync(fullPath, 'utf8')) as { clients: Array<{ client_id: string }> };
      assert.equal(after.clients.length, 64);
      assert.equal(after.clients[0].client_id, 'cid_active_0');
    } finally {
      await fullHandle.close();
    }
  } finally {
    cleanup();
  }
});

test('PKCE code_verifier with RFC 7636 dot and tilde succeeds end-to-end and overlong S256 challenge is rejected', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 'p'.repeat(32);
    const statePath = join(dir, 'oauth-pkce.json');
    const h = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: secret,
      ASIDE_COCKPIT_PORT: '0',
      ASIDE_COCKPIT_OAUTH_ISSUER: 'https://box.ts.net',
      ASIDE_COCKPIT_OAUTH_STATE_PATH: statePath,
    });
    const handle = await startHttp({ core: h.core, config: h.config, inflight: h.inflight, logger: h.logger, watch: false });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const redirectUri = 'https://client.example.com/cb';
      const dcr = await (await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [redirectUri] }),
      })).json() as { client_id: string };

      const badChallengeRes = await fetch(`${base}/oauth/authorize?${new URLSearchParams({
        client_id: dcr.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        code_challenge: 'a'.repeat(50),
        code_challenge_method: 'S256',
        state: 'st_len',
      }).toString()}`, { redirect: 'manual' });
      assert.equal(badChallengeRes.status, 302);
      assert.equal(new URL(badChallengeRes.headers.get('location') ?? '').searchParams.get('error'), 'invalid_request');

      const verifier = 'ver.1~2_3-4.5~6_7-8.9~0_A-B.C~D_E-F.G~H_I-J.K~L';
      assert.ok(verifier.includes('.'));
      assert.ok(verifier.includes('~'));
      assert.ok(verifier.length >= 43 && verifier.length <= 128);
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      assert.equal(challenge.length, 43);

      const approve = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          decision: 'approve',
          secret,
        }).toString(),
        redirect: 'manual',
      });
      assert.equal(approve.status, 302);
      const code = new URL(approve.headers.get('location') ?? '').searchParams.get('code') ?? '';

      const tokRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: dcr.client_id,
          code_verifier: verifier,
        }).toString(),
      });
      assert.equal(tokRes.status, 200);
      const { access_token } = await tokRes.json() as { access_token: string };

      const mcpRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${access_token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(mcpRes.status, 200);
    } finally {
      await handle.close();
    }
  } finally {
    cleanup();
  }
});

test('OAuth restricts wildcard CORS to /.well-known/*, enforces Origin matching oauthIssuer, purges expired tokens before evicting active, and revokes family refresh on reuse', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 'e'.repeat(32);
    const issuer = 'https://issuer.ts.net/aside';
    const statePath = join(dir, 'oauth-evict.json');
    const now = Date.now();
    const expiredTokens = Array.from({ length: 10 }, (_, i) => ({
      client_id: 'cid_pre',
      issuer,
      resource: `${issuer}/mcp`,
      scope: 'mcp',
      access_hash: createHash('sha256').update(`exp_acc_${i}`).digest('hex'),
      access_expires_at: now - 60_000,
      refresh_hash: createHash('sha256').update(`exp_ref_${i}`).digest('hex'),
      refresh_expires_at: now - 60_000,
      created_at: now - 120_000 - i,
    }));
    const activeTokens = Array.from({ length: 128 }, (_, i) => ({
      client_id: 'cid_pre',
      issuer,
      resource: `${issuer}/mcp`,
      scope: 'mcp',
      access_hash: createHash('sha256').update(`act_acc_${i}`).digest('hex'),
      access_expires_at: now + 3600_000,
      refresh_hash: createHash('sha256').update(`act_ref_${i}`).digest('hex'),
      refresh_expires_at: now + 86_400_000,
      created_at: now - 10_000 + i,
    }));
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        clients: [{
          client_id: 'cid_pre',
          redirect_uris: ['https://client.example.com/cb'],
          token_endpoint_auth_method: 'none',
          created_at: now - 200_000,
        }],
        tokens: [...expiredTokens, ...activeTokens],
      }, null, 2) + '\n',
      { mode: 0o600 },
    );

    const h = createTestHarness(
      dir,
      async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }),
      {
        ASIDE_COCKPIT_SECRET: secret,
        ASIDE_COCKPIT_PORT: '0',
        ASIDE_COCKPIT_OAUTH_ISSUER: issuer,
        ASIDE_COCKPIT_OAUTH_STATE_PATH: statePath,
      },
    );
    const handle = await startHttp({ core: h.core, config: h.config, inflight: h.inflight, logger: h.logger, watch: false });
    try {
      const base = `http://127.0.0.1:${handle.port}`;

      const discovery = await fetch(`${base}/.well-known/oauth-authorization-server`);
      assert.equal(discovery.status, 200);
      assert.equal(discovery.headers.get('access-control-allow-origin'), '*');

      const regDisallowedOrigin = await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
        body: JSON.stringify({ redirect_uris: ['https://client.example.com/cb'] }),
      });
      assert.equal(regDisallowedOrigin.status, 201);
      assert.equal(regDisallowedOrigin.headers.get('access-control-allow-origin'), null);

      const regAllowedOrigin = await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://issuer.ts.net' },
        body: JSON.stringify({ redirect_uris: ['https://client.example.com/cb'] }),
      });
      assert.equal(regAllowedOrigin.status, 201);
      assert.equal(regAllowedOrigin.headers.get('access-control-allow-origin'), 'https://issuer.ts.net');
      assert.equal(regAllowedOrigin.headers.get('vary'), 'Origin');
      const dcr = await regAllowedOrigin.json() as { client_id: string };

      const { verifier, challenge } = makePkce();
      const approve = await fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: dcr.client_id,
          redirect_uri: 'https://client.example.com/cb',
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          decision: 'approve',
          secret,
        }).toString(),
        redirect: 'manual',
      });
      const code = new URL(approve.headers.get('location') ?? '').searchParams.get('code') ?? '';

      const tokRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example.com' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'https://client.example.com/cb',
          client_id: dcr.client_id,
          code_verifier: verifier,
        }).toString(),
      });
      assert.equal(tokRes.status, 200);
      assert.equal(tokRes.headers.get('access-control-allow-origin'), null);
      const t1 = await tokRes.json() as { access_token: string; refresh_token: string };

      const savedAfterIssue = JSON.parse(readFileSync(statePath, 'utf8')) as { tokens: Array<{ access_hash: string }> };
      assert.equal(savedAfterIssue.tokens.length, 128);
      const logRaw = readFileSync(h.config.logPath, 'utf8');
      const evictedLog = logRaw
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .find((r) => r.event === 'oauth_tokens_evicted');
      assert.ok(evictedLog);
      assert.equal(evictedLog.evicted, 1);

      const mcpIssuerOrigin = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${t1.access_token}`,
          Origin: 'https://issuer.ts.net',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(mcpIssuerOrigin.status, 200);

      const mcpEvilOrigin = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${t1.access_token}`,
          Origin: 'https://evil.example.com',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal(mcpEvilOrigin.status, 403);

      const rotRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://issuer.ts.net' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: t1.refresh_token,
          client_id: dcr.client_id,
        }),
      });
      assert.equal(rotRes.status, 200);
      assert.equal(rotRes.headers.get('access-control-allow-origin'), 'https://issuer.ts.net');
      const t2 = await rotRes.json() as { access_token: string; refresh_token: string };

      const reuseOld = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: t1.refresh_token,
          client_id: dcr.client_id,
        }),
      });
      assert.equal(reuseOld.status, 400);

      const rotAfterReuse = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: t2.refresh_token,
          client_id: dcr.client_id,
        }),
      });
      assert.equal(rotAfterReuse.status, 400);

      const logsAfterReuse = readFileSync(h.config.logPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const reuseLog = logsAfterReuse.find((r) => r.event === 'oauth_refresh_reuse_detected');
      assert.ok(reuseLog);
      assert.equal(reuseLog.revoked, 1);
    } finally {
      await handle.close();
    }
  } finally {
    cleanup();
  }
});
