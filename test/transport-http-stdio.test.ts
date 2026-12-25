import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { startHttp } from '../src/http.ts';
import { createTestHarness, makeTempDir } from './helpers.ts';

async function postMcp(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    for (const line of text.split('\n')) {
      if (line.startsWith('data: ')) {
        try {
          json = JSON.parse(line.slice(6));
          break;
        } catch {}
      }
    }
  }
  return { status: res.status, text, json };
}

test('Streamable HTTP serves stateless MCP, enforces auth/host/limits, and logs clientInfo/capabilities/requestMeta/cancelled', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 's'.repeat(32);
    const h = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'session' && args[1] === 'list') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ sessions: [{ id: 'ses_http_1', status: 'idle', title: 'Demo' }] }),
            stderr: '',
            timedOut: false,
          };
        }
        if (args[0] === 'memory' && args[1] === 'show') {
          return { code: 1, signal: null, stdout: '', stderr: 'No such note', timedOut: false };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_SECRET: secret, ASIDE_COCKPIT_PORT: '0', ASIDE_COCKPIT_ALLOW_MEMORY: 'true' },
    );

    const httpHandle = await startHttp({
      core: h.core,
      config: h.config,
      inflight: h.inflight,
      logger: h.logger,
      watch: false,
      requestMeta: (header) => {
        const uid = header('x-client-user');
        return uid ? { client_user: uid } : {};
      },
    });

    try {
      const base = `http://127.0.0.1:${httpHandle.port}`;
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);
      const healthJson = await health.json() as { ok: boolean; permission: string; tools: string[] };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.permission, 'guard');
      assert.equal(healthJson.tools.length, 9);

      const unauth = await postMcp(`${base}/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
      assert.equal(unauth.status, 401);

      const badAuth = await postMcp(`${base}/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, {
        Authorization: 'Bearer wrong-token',
      });
      assert.equal(badAuth.status, 401);

      const authHeaders = {
        Authorization: `Bearer ${secret}`,
        'X-Client-User': 'user-42',
      };

      const initRes = await postMcp(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: { sampling: {} },
          clientInfo: { name: 'remote-client', version: '2.0' },
        },
      }, authHeaders);
      assert.equal(initRes.status, 200);

      const secretPathRes = await postMcp(`${base}/${secret}/mcp`, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }, authHeaders);
      assert.equal(secretPathRes.status, 404);

      const secretTrailingRes = await postMcp(`${base}/${secret}/mcp/`, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }, authHeaders);
      assert.equal(secretTrailingRes.status, 404);

      const okCall = await postMcp(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'session_list', arguments: { limit: 5 } },
      }, authHeaders);
      assert.equal(okCall.status, 200);
      const okRpc = okCall.json as { result: { content: Array<{ text: string }> } };
      assert.equal(JSON.parse(okRpc.result.content[0].text).total, 1);

      const errCall = await postMcp(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'memory_read', arguments: { path: '../secret.md' } },
      }, authHeaders);
      assert.equal(errCall.status, 200);
      const errRpc = errCall.json as { result: { isError: boolean; content: Array<{ text: string }> } };
      assert.equal(errRpc.result.isError, true);
      assert.equal(JSON.parse(errRpc.result.content[0].text).error, 'invalid_path');

      const cancelRes = await postMcp(`${base}/mcp`, {
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 99, reason: 'client_timeout' },
      }, authHeaders);
      assert.ok(cancelRes.status >= 200 && cancelRes.status < 300);

      const logs = readFileSync(h.config.logPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const initLog = logs.find((r) => r.event === 'rpc_request' && r.method === 'initialize');
      assert.ok(initLog);
      assert.deepEqual(initLog.clientInfo, { name: 'remote-client', version: '2.0' });
      assert.deepEqual(initLog.capabilities, { sampling: {} });
      assert.equal(initLog.client_user, 'user-42');

      const cancelLog = logs.find((r) => r.event === 'rpc_cancelled');
      assert.ok(cancelLog);
      assert.equal(cancelLog.requestId, 99);
      assert.equal(cancelLog.reason, 'client_timeout');
    } finally {
      await httpHandle.close();
    }
  } finally {
    cleanup();
  }
});

test('stdio MCP entrypoint serves initialize and tools/list over stdin/stdout without polluting stdout', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const cliPath = join(process.cwd(), 'src', 'cli.ts');
    const child = spawn(process.execPath, [cliPath, 'serve', '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ASIDE_COCKPIT_STATE_DIR: dir,
      },
    });

    const lines: string[] = [];
    let buf = '';
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) lines.push(line);
        idx = buf.indexOf('\n');
      }
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'stdio-test', version: '1.0' } },
      }) + '\n',
    );
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'memory_read', arguments: { path: '../stdio-secret-value' } },
    }) + '\n');
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'memory_search', arguments: { query: 'x' } },
    }) + '\n');

    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`stdio timeout; lines=${lines.length}`)), 5000);
      const iv = setInterval(() => {
        if (lines.length >= 4) {
          clearTimeout(deadline);
          clearInterval(iv);
          resolve();
        }
      }, 20);
    });

    child.kill('SIGTERM');
    const parsedLines = lines.map((l) => JSON.parse(l) as { id?: number; result: Record<string, unknown> });
    const listMsg = parsedLines.find((m) => m.id === 2) as { result: { tools: Array<{ name: string }> } };
    assert.equal(listMsg.result.tools.length, 9);
    assert.equal(listMsg.result.tools[0].name, 'exec');

    const badSearchMsg = parsedLines.find((m) => m.id === 4) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(badSearchMsg.result.isError, true);
    assert.match(badSearchMsg.result.content[0].text, /^Input validation error:/);
    assert.equal(badSearchMsg.result.content[0].text.includes('Example:'), false);

    const stdioLogText = readFileSync(join(dir, 'cockpit.jsonl'), 'utf8');
    const stdioLogs = stdioLogText.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const callLog = stdioLogs.find((r) => r.event === 'rpc_request' && r.method === 'tools/call');
    assert.ok(callLog);
    assert.equal(callLog.tool, 'memory_read');
    assert.deepEqual(callLog.argKeys, ['path']);
    assert.equal(stdioLogText.includes('stdio-secret-value'), false);
  } finally {
    cleanup();
  }
});

async function postModernToolCall(
  url: string,
  secret: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
  progressToken?: string | number,
) {
  const meta: Record<string, unknown> = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  if (progressToken !== undefined) meta.progressToken = progressToken;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': 'tools/call',
      'Mcp-Name': name,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: meta,
      },
    }),
  });
  return res;
}

function parseSseMessages(raw: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const frame of raw.split('\n\n')) {
    const dataLines = frame
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => line.slice(6));
    if (dataLines.length === 0) continue;
    out.push(JSON.parse(dataLines.join('\n')) as Record<string, unknown>);
  }
  return out;
}

test('Streamable HTTP upgrades to SSE for progressToken notifications and keeps JSON without progressToken', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 't'.repeat(32);
    let releaseExec!: () => void;
    let execGate = new Promise<void>((r) => { releaseExec = r; });
    let lateEmitter: ((line: string) => void) | undefined;

    const h = createTestHarness(
      dir,
      async (_cmd, args, opts) => {
        if (args[0] === 'session' && args[1] === 'list') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ sessions: [{ id: 'ses_json_1', status: 'idle', title: 'List' }] }),
            stderr: '',
            timedOut: false,
          };
        }
        if (args[0] === 'exec') {
          const prompt = args[args.length - 1];
          if (prompt === 'stream-complete') {
            opts.onStderrLine?.('Step 1: opening tab');
            await execGate;
            opts.onStderrLine?.('Step 2: extracting answer');
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({ session: { id: 'ses_sse_1' }, outcome: 'completed', answer: 'Streamed OK' }),
              stderr: '',
              timedOut: false,
            };
          }
          if (prompt === 'json-no-token') {
            opts.onStderrLine?.('Internal stderr ignored without token');
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({ session: { id: 'ses_json_2' }, outcome: 'completed', answer: 'JSON OK' }),
              stderr: '',
              timedOut: false,
            };
          }
          if (prompt === 'stream-timeout') {
            lateEmitter = opts.onStderrLine;
            opts.onStderrLine?.('Working before cutoff');
            opts.onStderrLine?.('Still working');
            return {
              code: null,
              signal: null,
              stdout: JSON.stringify({ session: { id: 'ses_sse_timeout' } }),
              stderr: '',
              timedOut: true,
            };
          }
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_SECRET: secret, ASIDE_COCKPIT_PORT: '0', ASIDE_COCKPIT_ALLOW_MEMORY: 'true' },
    );

    const httpHandle = await startHttp({
      core: h.core,
      config: h.config,
      inflight: h.inflight,
      logger: h.logger,
      watch: false,
    });

    try {
      const base = `http://127.0.0.1:${httpHandle.port}`;

      const listRes = await postModernToolCall(`${base}/mcp`, secret, 10, 'session_list', { limit: 5 });
      assert.equal(listRes.status, 200);
      assert.match(listRes.headers.get('content-type') ?? '', /^application\/json\b/);
      const listJson = await listRes.json() as { result: { content: Array<{ text: string }> } };
      assert.equal(JSON.parse(listJson.result.content[0].text).total, 1);

      const noTokenExecRes = await postModernToolCall(`${base}/mcp`, secret, 11, 'exec', { prompt: 'json-no-token' });
      assert.equal(noTokenExecRes.status, 200);
      assert.match(noTokenExecRes.headers.get('content-type') ?? '', /^application\/json\b/);
      const noTokenJson = await noTokenExecRes.json() as { result: { content: Array<{ text: string }> } };
      assert.equal(JSON.parse(noTokenJson.result.content[0].text).answer, 'JSON OK');

      const sseRes = await postModernToolCall(`${base}/mcp`, secret, 12, 'exec', { prompt: 'stream-complete' }, 'tok-stream-1');
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get('content-type') ?? '', /^text\/event-stream\b/);
      assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
      assert.ok(sseRes.body);

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let rawStream = '';
      while (!rawStream.includes('Step 1: opening tab')) {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        rawStream += decoder.decode(value, { stream: true });
      }
      releaseExec();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        rawStream += decoder.decode(value, { stream: true });
      }
      rawStream += decoder.decode();

      const sseMessages = parseSseMessages(rawStream);
      const progressMsgs = sseMessages.filter((m) => m.method === 'notifications/progress');
      const resultMsg = sseMessages.find((m) => m.id === 12) as { result?: { content: Array<{ text: string }> } } | undefined;
      assert.equal(progressMsgs.length, 2);
      assert.deepEqual(progressMsgs[0].params, {
        progressToken: 'tok-stream-1',
        progress: 1,
        message: 'Step 1: opening tab',
      });
      assert.deepEqual(progressMsgs[1].params, {
        progressToken: 'tok-stream-1',
        progress: 2,
        message: 'Step 2: extracting answer',
      });
      assert.ok(resultMsg?.result);
      assert.equal(JSON.parse(resultMsg.result.content[0].text).answer, 'Streamed OK');

      const timeoutRes = await postModernToolCall(`${base}/mcp`, secret, 13, 'exec', { prompt: 'stream-timeout', timeout_sec: 1 }, 99);
      assert.equal(timeoutRes.status, 200);
      assert.match(timeoutRes.headers.get('content-type') ?? '', /^text\/event-stream\b/);
      const timeoutText = await timeoutRes.text();
      lateEmitter?.('Emitted after settlement');

      const timeoutMsgs = parseSseMessages(timeoutText);
      const timeoutProgress = timeoutMsgs.filter((m) => m.method === 'notifications/progress');
      const timeoutResult = timeoutMsgs.find((m) => m.id === 13) as { result?: { content: Array<{ text: string }> } } | undefined;
      assert.equal(timeoutProgress.length, 2);
      assert.deepEqual(timeoutProgress[0].params, { progressToken: 99, progress: 1, message: 'Working before cutoff' });
      assert.deepEqual(timeoutProgress[1].params, { progressToken: 99, progress: 2, message: 'Still working' });
      assert.ok(timeoutResult?.result);
      const timeoutPayload = JSON.parse(timeoutResult.result.content[0].text) as Record<string, unknown>;
      assert.equal(timeoutPayload.status, 'running');
      assert.equal(timeoutPayload.backgrounded, true);
      assert.equal(timeoutPayload.session_id, 'ses_sse_timeout');
    } finally {
      await httpHandle.close();
    }
  } finally {
    cleanup();
  }
});

test('Streamable HTTP logs tool and argKeys on rpc_request and emits tool_rejected only on pre-handler rejections', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 'r'.repeat(32);
    const h = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'memory' && args[1] === 'show') {
          return { code: 1, signal: null, stdout: '', stderr: 'No such note', timedOut: false };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_SECRET: secret, ASIDE_COCKPIT_PORT: '0', ASIDE_COCKPIT_ALLOW_MEMORY: 'true' },
    );

    const httpHandle = await startHttp({
      core: h.core,
      config: h.config,
      inflight: h.inflight,
      logger: h.logger,
      watch: false,
      requestMeta: (header) => {
        const uid = header('x-client-user');
        return uid ? { client_user: uid } : {};
      },
    });

    try {
      const base = `http://127.0.0.1:${httpHandle.port}`;
      const authHeaders = {
        Authorization: `Bearer ${secret}`,
        'X-Client-User': 'diag-user',
      };

      const strictRes = await postMcp(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'exec', arguments: { prompt: 'secret-prompt-val', extra_bad: 'secret-extra-val' } },
      }, authHeaders);
      assert.equal(strictRes.status, 200);

      const maxQueriesRes = await postMcp(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: {
          name: 'memory_search',
          arguments: { queries: ['q1-secret', 'q2-secret', 'q3-secret', 'q4-secret'] },
        },
      }, authHeaders);
      assert.equal(maxQueriesRes.status, 200);

      const unknownRes = await postMcp(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: { name: 'missing_tool', arguments: { foo: 'secret-foo-val' } },
      }, authHeaders);
      assert.equal(unknownRes.status, 200);

      const sseRejectedRes = await postModernToolCall(
        `${base}/mcp`,
        secret,
        24,
        'memory_search',
        { queries: ['s1', 's2', 's3', 's4'] },
        'tok-rej-1',
      );
      assert.equal(sseRejectedRes.status, 200);
      await sseRejectedRes.text();

      const handlerErrRes = await postMcp(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 25,
        method: 'tools/call',
        params: { name: 'memory_read', arguments: { path: 'missing-note.md' } },
      }, authHeaders);
      assert.equal(handlerErrRes.status, 200);
      const handlerRpc = handlerErrRes.json as { result: { isError: boolean; content: Array<{ text: string }> } };
      assert.equal(handlerRpc.result.isError, true);
      assert.equal(JSON.parse(handlerRpc.result.content[0].text).error, 'aside_cli_error');

      const badQueryAliasRes = await postMcp(`${base}/mcp`, {
        jsonrpc: '2.0',
        id: 26,
        method: 'tools/call',
        params: { name: 'memory_search', arguments: { query: 'x' } },
      }, authHeaders);
      assert.equal(badQueryAliasRes.status, 200);
      const badQueryRpc = badQueryAliasRes.json as { result: { isError: boolean; content: Array<{ text: string }> } };
      assert.equal(badQueryRpc.result.isError, true);
      assert.match(badQueryRpc.result.content[0].text, /^Input validation error:/);
      assert.equal(badQueryRpc.result.content[0].text.includes('Example:'), false);

      const logRaw = readFileSync(h.config.logPath, 'utf8');
      const logs = logRaw.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

      const rpcReqs = logs.filter((r) => r.event === 'rpc_request' && r.method === 'tools/call');
      assert.equal(rpcReqs.length, 6);
      assert.equal(rpcReqs[0].tool, 'exec');
      assert.deepEqual(rpcReqs[0].argKeys, ['prompt', 'extra_bad']);
      assert.equal(rpcReqs[1].tool, 'memory_search');
      assert.deepEqual(rpcReqs[1].argKeys, ['queries']);
      assert.equal(rpcReqs[2].tool, 'missing_tool');
      assert.deepEqual(rpcReqs[2].argKeys, ['foo']);

      for (const secretVal of ['secret-prompt-val', 'secret-extra-val', 'q1-secret', 'secret-foo-val', 'missing-note.md']) {
        assert.equal(logRaw.includes(secretVal), false, `log leaked arg value: ${secretVal}`);
      }

      const rejected = logs.filter((r) => r.event === 'tool_rejected');
      assert.equal(rejected.length, 5);
      assert.equal(rejected[0].tool, 'exec');
      assert.deepEqual(rejected[0].argKeys, ['prompt', 'extra_bad']);
      assert.equal(rejected[0].client_user, 'diag-user');
      assert.match(String(rejected[0].error), /^Input validation error:/);

      assert.equal(rejected[1].tool, 'memory_search');
      assert.deepEqual(rejected[1].argKeys, ['queries']);
      assert.match(String(rejected[1].error), /^Input validation error:/);

      assert.equal(rejected[2].tool, 'missing_tool');
      assert.deepEqual(rejected[2].argKeys, ['foo']);
      assert.equal(rejected[2].code, -32602);
      assert.match(String(rejected[2].error), /not found/i);

      assert.equal(rejected[3].tool, 'memory_search');
      assert.match(String(rejected[3].error), /^Input validation error:/);

      assert.equal(rejected[4].tool, 'memory_search');
      assert.deepEqual(rejected[4].argKeys, ['query']);
      assert.equal(rejected[4].code, 'input_validation');
      assert.match(String(rejected[4].error), /^Input validation error:/);
    } finally {
      await httpHandle.close();
    }
  } finally {
    cleanup();
  }
});

function rawHttpPost(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolveReq({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on('error', rejectReq);
    req.end(JSON.stringify(body));
  });
}

test('HTTP security hardening: loopback-only --no-auth, ASIDE_COCKPIT_PATH, Host rejection, 401 unauthorized, and path traversal', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const hBad = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_NO_AUTH: 'true',
      ASIDE_COCKPIT_BIND: '0.0.0.0',
      ASIDE_COCKPIT_PORT: '0',
    });
    await assert.rejects(
      () => startHttp({ core: hBad.core, config: hBad.config, inflight: hBad.inflight, logger: hBad.logger, watch: false }),
      /loopback/i,
    );

    const hLocalNoAuth = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_NO_AUTH: 'true',
      ASIDE_COCKPIT_BIND: '127.0.0.1',
      ASIDE_COCKPIT_PORT: '0',
    });
    const noAuthHandle = await startHttp({
      core: hLocalNoAuth.core,
      config: hLocalNoAuth.config,
      inflight: hLocalNoAuth.inflight,
      logger: hLocalNoAuth.logger,
      watch: false,
    });
    try {
      const res = await postMcp(`http://127.0.0.1:${noAuthHandle.port}/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
      assert.equal(res.status, 200);
    } finally {
      await noAuthHandle.close();
    }

    const secret = 'x'.repeat(32);
    const hCustom = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: secret,
      ASIDE_COCKPIT_PORT: '0',
      ASIDE_COCKPIT_PATH: 'custom/mcp/',
    });
    const customHandle = await startHttp({
      core: hCustom.core,
      config: hCustom.config,
      inflight: hCustom.inflight,
      logger: hCustom.logger,
      watch: false,
    });
    try {
      const auth = { Authorization: `Bearer ${secret}` };
      const listBody = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

      const customOk = await rawHttpPost(customHandle.port, '/custom/mcp', auth, listBody);
      assert.equal(customOk.status, 200);

      const customSlashOk = await rawHttpPost(customHandle.port, '/custom/mcp/', auth, listBody);
      assert.equal(customSlashOk.status, 200);

      const defaultPath404 = await rawHttpPost(customHandle.port, '/mcp', auth, listBody);
      assert.equal(defaultPath404.status, 404);

      const secretPath404 = await rawHttpPost(customHandle.port, `/${secret}/mcp`, auth, listBody);
      assert.equal(secretPath404.status, 404);

      const missingAuth = await rawHttpPost(customHandle.port, '/custom/mcp', {}, listBody);
      assert.equal(missingAuth.status, 401);

      const wrongAuth = await rawHttpPost(customHandle.port, '/custom/mcp', { Authorization: `Bearer ${'y'.repeat(32)}` }, listBody);
      assert.equal(wrongAuth.status, 401);

      const badHost = await rawHttpPost(customHandle.port, '/custom/mcp', { ...auth, Host: 'evil.example.com' }, listBody);
      assert.equal(badHost.status, 403);

      for (const trav of ['/custom/mcp/../health', '/../custom/mcp', '/%2e%2e/custom/mcp', '/custom/mcp/%2e%2e']) {
        const travRes = await rawHttpPost(customHandle.port, trav, auth, listBody);
        assert.equal(travRes.status, 404, `expected 404 for ${trav}, got ${travRes.status}`);
      }
    } finally {
      await customHandle.close();
    }

    const rootCfg = loadConfig({
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside',
      ASIDE_COCKPIT_SECRET: secret,
      ASIDE_COCKPIT_PORT: '0',
      ASIDE_COCKPIT_PATH: '/',
    });
    const rootHandle = await startHttp({
      core: hCustom.core,
      config: rootCfg,
      inflight: hCustom.inflight,
      logger: hCustom.logger,
      watch: false,
    });
    try {
      const rootOk = await rawHttpPost(rootHandle.port, '/', { Authorization: `Bearer ${secret}` }, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });
      assert.equal(rootOk.status, 200);
    } finally {
      await rootHandle.close();
    }
  } finally {
    cleanup();
  }
});

test('startHttp enforces startup auth invariants, fail-closed empty allowedHosts, and Origin validation on POST/GET/DELETE', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const hMissingSecret = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_PORT: '0',
    });
    await assert.rejects(
      () => startHttp({ core: hMissingSecret.core, config: hMissingSecret.config, inflight: hMissingSecret.inflight, logger: hMissingSecret.logger, watch: false }),
      /ASIDE_COCKPIT_SECRET/,
    );

    const hShortSecret = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: 'short-secret',
      ASIDE_COCKPIT_PORT: '0',
    });
    await assert.rejects(
      () => startHttp({ core: hShortSecret.core, config: hShortSecret.config, inflight: hShortSecret.inflight, logger: hShortSecret.logger, watch: false }),
      /ASIDE_COCKPIT_SECRET/,
    );

    const secret = 'o'.repeat(32);
    const hEmptyHosts = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: secret,
      ASIDE_COCKPIT_PORT: '0',
    });
    const emptyHostsCfg = { ...hEmptyHosts.config, allowedHosts: [] };
    const emptyHandle = await startHttp({
      core: hEmptyHosts.core,
      config: emptyHostsCfg,
      inflight: hEmptyHosts.inflight,
      logger: hEmptyHosts.logger,
      watch: false,
    });
    try {
      const deniedEmpty = await rawHttpPost(emptyHandle.port, '/mcp', { Authorization: `Bearer ${secret}` }, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });
      assert.equal(deniedEmpty.status, 403);
    } finally {
      await emptyHandle.close();
    }

    const hOrigin = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }), {
      ASIDE_COCKPIT_SECRET: secret,
      ASIDE_COCKPIT_PORT: '0',
      ASIDE_COCKPIT_ALLOWED_HOSTS: '127.0.0.1,localhost,allowed.example.com',
    });
    const originHandle = await startHttp({
      core: hOrigin.core,
      config: hOrigin.config,
      inflight: hOrigin.inflight,
      logger: hOrigin.logger,
      watch: true,
      watchMs: 25,
    });
    try {
      const base = `http://127.0.0.1:${originHandle.port}`;
      const auth = { Authorization: `Bearer ${secret}` };
      const body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

      const badPost = await postMcp(`${base}/mcp`, body, { ...auth, Origin: 'https://evil.example.com' });
      assert.equal(badPost.status, 403);

      const nullOriginPost = await postMcp(`${base}/mcp`, body, { ...auth, Origin: 'null' });
      assert.equal(nullOriginPost.status, 403);

      const badGet = await fetch(`${base}/mcp`, {
        method: 'GET',
        headers: { ...auth, Origin: 'https://evil.example.com' },
      });
      assert.equal(badGet.status, 403);

      const badDelete = await fetch(`${base}/mcp`, {
        method: 'DELETE',
        headers: { ...auth, Origin: 'https://evil.example.com' },
      });
      assert.equal(badDelete.status, 403);

      const okPost = await postMcp(`${base}/mcp`, body, { ...auth, Origin: 'https://allowed.example.com' });
      assert.equal(okPost.status, 200);

      const okLocalPost = await postMcp(`${base}/mcp`, body, { ...auth, Origin: `http://127.0.0.1:${originHandle.port}` });
      assert.equal(okLocalPost.status, 200);

      const okDelete = await fetch(`${base}/mcp`, {
        method: 'DELETE',
        headers: { ...auth, Origin: 'http://localhost:3000' },
      });
      assert.equal(okDelete.status, 200);

      const tOld = new Date(Date.now() - 8 * 3600_000);
      const stale = hOrigin.inflight.preregister({ prompt: 'Polling-only stale task', now: tOld });
      hOrigin.inflight.attach(stale.run_id, 'ses_stale_http', tOld);
      await new Promise((r) => setTimeout(r, 80));
      const afterClean = hOrigin.inflight.bySession('ses_stale_http');
      assert.equal(afterClean?.status, 'expired');
    } finally {
      await originHandle.close();
    }
  } finally {
    cleanup();
  }
});
