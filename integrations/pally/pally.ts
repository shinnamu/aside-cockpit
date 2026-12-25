import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import { type DoneEvent, type DoneHook } from '../../src/aside.ts';
import { redactPublicOutput, type Logger } from '../../src/log.ts';

export const DEFAULT_PALLY_DISCOVERY_URL = 'https://api.app.pally.com/.well-known/oauth-authorization-server';
export const DEFAULT_PALLY_MCP_URL = 'https://api.app.pally.com/mcp';
export const DEFAULT_PALLY_SCOPE = 'pally';
export const PALLY_PREFIX = '[pally]';
export const ASIDE_PREFIX = '[aside]';

const EXPIRY_SKEW_MS = 60_000;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const DEFAULT_MCP_PROTOCOL_VERSION = '2025-11-25';
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 120_000;
const LOCK_RETRY_BASE_MS = 20;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function normalizeAndValidateMcpUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid MCP URL: ${raw}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(host))) {
    throw new Error(`MCP URL must use https:// (or http:// on loopback only): ${raw}`);
  }
  parsed.hash = '';
  const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname;
  parsed.pathname = pathname;
  return parsed.toString();
}

export interface FetchLikeHeaders {
  get(name: string): string | null;
}

export interface FetchLikeResponse {
  ok: boolean;
  status: number;
  headers?: FetchLikeHeaders;
  text: () => Promise<string>;
  body?: ReadableStream<Uint8Array> | null;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<FetchLikeResponse>;

export interface OAuthMetadata {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
  grant_types_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
}

export interface OAuthClientRegistration {
  client_id: string;
  client_secret?: string;
  redirect_uris: string[];
  token_endpoint_auth_method?: string;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: 'S256';
}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  token_type: string;
  scope?: string;
  expires_in?: number;
  expires_at?: number;
}

export interface PallyTokenRecord {
  access_token: string;
  refresh_token?: string;
  token_type: string;
  scope?: string;
  expires_at?: number;
  client_id: string;
  client_secret?: string;
  token_endpoint: string;
  authorization_endpoint?: string;
  registration_endpoint?: string;
  mcp_url: string;
  updated_at: string;
}

export interface McpCallResult {
  result: unknown;
  sessionId?: string;
  status: number;
  error?: unknown;
  raw?: string;
}

export interface PallyActionResult {
  ok: boolean;
  status: number;
  result?: unknown;
  text?: string;
  sessionId?: string;
  handle?: string;
  checkResult?: unknown;
  error?: string;
}

function getFetch(fetchFn?: FetchLike): FetchLike {
  return fetchFn ?? ((url, init) => fetch(url, init));
}

function equalSafe(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('Request aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Request aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function fetchWithTimeout<T>(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  consume: (res: FetchLikeResponse, signal: AbortSignal) => Promise<T>,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<T> {
  const effectiveTimeout = Math.max(1, timeoutMs);
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (init.signal) {
    if (init.signal.aborted) {
      controller.abort();
    } else {
      init.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeout);
  try {
    const res = await raceAbort(fetchFn(url, { ...init, signal: controller.signal }), controller.signal);
    return await consume(res, controller.signal);
  } catch (err) {
    if (timedOut) {
      throw new Error(`Request timed out after ${effectiveTimeout}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export function createPkcePair(): PkcePair {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge, method: 'S256' };
}

export async function discoverOAuth(
  discoveryUrl = DEFAULT_PALLY_DISCOVERY_URL,
  fetchFn?: FetchLike,
  timeoutMs?: number,
): Promise<OAuthMetadata> {
  const { ok, status, text } = await fetchWithTimeout(
    getFetch(fetchFn),
    discoveryUrl,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    },
    async (res, signal) => ({ ok: res.ok, status: res.status, text: await raceAbort(res.text(), signal) }),
    timeoutMs,
  );
  if (!ok) {
    throw new Error(`OAuth discovery failed (HTTP ${status}): ${text.slice(0, 200)}`);
  }
  const parsed = JSON.parse(text) as Partial<OAuthMetadata>;
  if (!parsed || typeof parsed.authorization_endpoint !== 'string' || typeof parsed.token_endpoint !== 'string') {
    throw new Error('OAuth discovery response missing authorization_endpoint or token_endpoint');
  }
  return parsed as OAuthMetadata;
}

export async function registerClient(opts: {
  registrationEndpoint: string;
  redirectUri: string;
  clientName?: string;
  scope?: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}): Promise<OAuthClientRegistration> {
  const body: Record<string, unknown> = {
    client_name: opts.clientName ?? 'aside-cockpit-pally',
    redirect_uris: [opts.redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...(opts.scope ? { scope: opts.scope } : {}),
  };
  const { ok, status, text } = await fetchWithTimeout(
    getFetch(opts.fetchFn),
    opts.registrationEndpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    },
    async (res, signal) => ({ ok: res.ok, status: res.status, text: await raceAbort(res.text(), signal) }),
    opts.timeoutMs,
  );
  if (!ok) {
    throw new Error(`OAuth client registration failed (HTTP ${status}): ${text.slice(0, 200)}`);
  }
  const parsed = JSON.parse(text) as Partial<OAuthClientRegistration>;
  if (!parsed || typeof parsed.client_id !== 'string' || !parsed.client_id) {
    throw new Error('OAuth client registration response missing client_id');
  }
  return {
    client_id: parsed.client_id,
    ...(typeof parsed.client_secret === 'string' ? { client_secret: parsed.client_secret } : {}),
    redirect_uris: Array.isArray(parsed.redirect_uris) ? parsed.redirect_uris : [opts.redirectUri],
    ...(typeof parsed.token_endpoint_auth_method === 'string' ? { token_endpoint_auth_method: parsed.token_endpoint_auth_method } : {}),
  };
}

function parseTokenPayload(raw: string): TokenResponse {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!parsed || typeof parsed.access_token !== 'string' || !parsed.access_token) {
    throw new Error('Token response missing access_token');
  }
  const expiresIn = typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in)
    ? parsed.expires_in
    : undefined;
  return {
    access_token: parsed.access_token,
    ...(typeof parsed.refresh_token === 'string' && parsed.refresh_token ? { refresh_token: parsed.refresh_token } : {}),
    token_type: typeof parsed.token_type === 'string' && parsed.token_type ? parsed.token_type : 'Bearer',
    ...(typeof parsed.scope === 'string' && parsed.scope ? { scope: parsed.scope } : {}),
    ...(expiresIn !== undefined ? { expires_in: expiresIn, expires_at: Date.now() + expiresIn * 1000 } : {}),
  };
}

export async function exchangeCode(opts: {
  tokenEndpoint: string;
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  codeVerifier: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}): Promise<TokenResponse> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: opts.code,
    redirect_uri: opts.redirectUri,
    client_id: opts.clientId,
    code_verifier: opts.codeVerifier,
  });
  if (opts.clientSecret) form.set('client_secret', opts.clientSecret);
  const { ok, status, text } = await fetchWithTimeout(
    getFetch(opts.fetchFn),
    opts.tokenEndpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    },
    async (res, signal) => ({ ok: res.ok, status: res.status, text: await raceAbort(res.text(), signal) }),
    opts.timeoutMs,
  );
  if (!ok) {
    throw new Error(`OAuth code exchange failed (HTTP ${status}): ${text.slice(0, 200)}`);
  }
  return parseTokenPayload(text);
}

export async function refreshAccessToken(opts: {
  tokenEndpoint: string;
  refreshToken: string;
  clientId: string;
  clientSecret?: string;
  scope?: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}): Promise<TokenResponse> {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: opts.refreshToken,
    client_id: opts.clientId,
  });
  if (opts.clientSecret) form.set('client_secret', opts.clientSecret);
  if (opts.scope) form.set('scope', opts.scope);
  const { ok, status, text } = await fetchWithTimeout(
    getFetch(opts.fetchFn),
    opts.tokenEndpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    },
    async (res, signal) => ({ ok: res.ok, status: res.status, text: await raceAbort(res.text(), signal) }),
    opts.timeoutMs,
  );
  if (!ok) {
    throw new Error(`OAuth token refresh failed (HTTP ${status}): ${text.slice(0, 200)}`);
  }
  return parseTokenPayload(text);
}

export function loadTokenRecord(path: string): PallyTokenRecord | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<PallyTokenRecord>;
    if (!parsed || typeof parsed.access_token !== 'string' || typeof parsed.client_id !== 'string' || typeof parsed.token_endpoint !== 'string') {
      return null;
    }
    return {
      access_token: parsed.access_token,
      ...(typeof parsed.refresh_token === 'string' ? { refresh_token: parsed.refresh_token } : {}),
      token_type: typeof parsed.token_type === 'string' ? parsed.token_type : 'Bearer',
      ...(typeof parsed.scope === 'string' ? { scope: parsed.scope } : {}),
      ...(typeof parsed.expires_at === 'number' ? { expires_at: parsed.expires_at } : {}),
      client_id: parsed.client_id,
      ...(typeof parsed.client_secret === 'string' ? { client_secret: parsed.client_secret } : {}),
      token_endpoint: parsed.token_endpoint,
      ...(typeof parsed.authorization_endpoint === 'string' ? { authorization_endpoint: parsed.authorization_endpoint } : {}),
      ...(typeof parsed.registration_endpoint === 'string' ? { registration_endpoint: parsed.registration_endpoint } : {}),
      mcp_url: typeof parsed.mcp_url === 'string' && parsed.mcp_url ? parsed.mcp_url : DEFAULT_PALLY_MCP_URL,
      updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveTokenRecord(path: string, rec: PallyTokenRecord): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

function parseSingleSseFrame(frame: string): Record<string, unknown> | undefined {
  const dataLines = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => (line.startsWith('data: ') ? line.slice(6) : line.slice(5)));
  if (dataLines.length === 0) return undefined;
  try {
    const msg = JSON.parse(dataLines.join('\n')) as unknown;
    if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
      return msg as Record<string, unknown>;
    }
  } catch {}
  return undefined;
}

function isMatchingRpcResponse(rec: Record<string, unknown>, requestId: number): boolean {
  return rec.id === requestId && ('result' in rec || 'error' in rec);
}

function parseSseFrames(raw: string, requestId?: number): Record<string, unknown> | undefined {
  let candidate: Record<string, unknown> | undefined;
  let fallback: Record<string, unknown> | undefined;
  for (const frame of raw.split(/\r?\n\r?\n/)) {
    const rec = parseSingleSseFrame(frame);
    if (!rec) continue;
    if (requestId !== undefined && isMatchingRpcResponse(rec, requestId)) {
      return rec;
    }
    fallback = rec;
    if ('result' in rec || 'error' in rec) candidate = rec;
  }
  return requestId !== undefined ? undefined : (candidate ?? fallback);
}

async function readSseForRequestId(
  stream: ReadableStream<Uint8Array>,
  requestId: number,
  signal: AbortSignal,
): Promise<{ rpc: Record<string, unknown> | undefined; raw: string }> {
  const reader = stream.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder();
  const rawChunks: string[] = [];
  let buffer = '';
  let matched: Record<string, unknown> | undefined;

  const drain = (final: boolean) => {
    while (!matched) {
      const sep = /\r?\n\r?\n/.exec(buffer);
      if (!sep) break;
      const frame = buffer.slice(0, sep.index);
      buffer = buffer.slice(sep.index + sep[0].length);
      const msg = parseSingleSseFrame(frame);
      if (msg && isMatchingRpcResponse(msg, requestId)) {
        matched = msg;
        return;
      }
    }
    if (!matched && final && buffer.trim()) {
      const msg = parseSingleSseFrame(buffer);
      if (msg && isMatchingRpcResponse(msg, requestId)) {
        matched = msg;
      }
    }
  };

  try {
    while (!matched) {
      const { value, done } = await raceAbort(reader.read(), signal);
      if (value) {
        const chunk = decoder.decode(value, { stream: true });
        rawChunks.push(chunk);
        buffer += chunk;
        drain(false);
        if (matched) break;
      }
      if (done) {
        const tail = decoder.decode();
        if (tail) {
          rawChunks.push(tail);
          buffer += tail;
        }
        drain(true);
        break;
      }
    }
    return { rpc: matched, raw: rawChunks.join('') };
  } finally {
    signal.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => {});
  }
}

function formatRpcError(rpcError: unknown): string {
  if (rpcError && typeof rpcError === 'object' && typeof (rpcError as Record<string, unknown>).message === 'string') {
    return (rpcError as { message: string }).message;
  }
  if (typeof rpcError === 'string') return rpcError;
  return JSON.stringify(rpcError);
}

export async function callPallyMcp(opts: {
  mcpUrl?: string;
  accessToken: string;
  method: string;
  params?: Record<string, unknown>;
  fetchFn?: FetchLike;
  sessionId?: string;
  protocolVersion?: string;
  id?: number | null;
  notification?: boolean;
  timeoutMs?: number;
}): Promise<McpCallResult> {
  const url = opts.mcpUrl || DEFAULT_PALLY_MCP_URL;
  const isNotification = opts.notification === true || opts.id === null;
  const requestId = isNotification ? undefined : (opts.id ?? 1);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(opts.sessionId ? { 'Mcp-Session-Id': opts.sessionId } : {}),
    ...(opts.protocolVersion ? { 'MCP-Protocol-Version': opts.protocolVersion } : {}),
  };
  const payload = isNotification
    ? {
        jsonrpc: '2.0',
        method: opts.method,
        ...(opts.params !== undefined ? { params: opts.params } : {}),
      }
    : {
        jsonrpc: '2.0',
        id: requestId,
        method: opts.method,
        params: opts.params ?? {},
      };

  return fetchWithTimeout(
    getFetch(opts.fetchFn),
    url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    },
    async (res, signal): Promise<McpCallResult> => {
      const nextSessionId = res.headers?.get('mcp-session-id') ?? opts.sessionId;
      const contentType = (res.headers?.get('content-type') ?? '').toLowerCase();

      if (res.status === 401) {
        let raw = '';
        if (contentType.includes('text/event-stream') && res.body) {
          await res.body.cancel().catch(() => {});
        } else {
          raw = await raceAbort(res.text(), signal).catch(() => '');
        }
        return { result: undefined, sessionId: nextSessionId, status: 401, error: 'unauthorized', raw };
      }

      if (requestId === undefined) {
        let raw = '';
        if (contentType.includes('text/event-stream') && res.body) {
          await res.body.cancel().catch(() => {});
        } else {
          raw = await raceAbort(res.text(), signal);
        }
        if (!res.ok) {
          return {
            result: undefined,
            sessionId: nextSessionId,
            status: res.status,
            error: raw.slice(0, 200) || `HTTP ${res.status}`,
            raw,
          };
        }
        return { result: undefined, sessionId: nextSessionId, status: res.status, raw };
      }

      let raw = '';
      let rpc: Record<string, unknown> | undefined;
      if (contentType.includes('text/event-stream')) {
        if (res.body) {
          const streamed = await readSseForRequestId(res.body, requestId, signal);
          rpc = streamed.rpc;
          raw = streamed.raw;
        } else {
          raw = await raceAbort(res.text(), signal);
          rpc = parseSseFrames(raw, requestId);
        }
      } else {
        raw = await raceAbort(res.text(), signal);
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            rpc = parsed as Record<string, unknown>;
          }
        } catch {
          rpc = parseSseFrames(raw, requestId);
        }
      }

      if (!res.ok) {
        return {
          result: undefined,
          sessionId: nextSessionId,
          status: res.status,
          error: rpc?.error ?? (raw.slice(0, 200) || `HTTP ${res.status}`),
          raw,
        };
      }

      if (!rpc || !isMatchingRpcResponse(rpc, requestId)) {
        throw new Error(`Invalid JSON-RPC response for ${opts.method} (expected id ${requestId}): ${raw.slice(0, 200) || 'empty response'}`);
      }
      if ('error' in rpc && rpc.error !== undefined && rpc.error !== null) {
        throw new Error(`MCP JSON-RPC error (${opts.method}): ${formatRpcError(rpc.error)}`);
      }
      if (rpc.result && typeof rpc.result === 'object' && !Array.isArray(rpc.result) && (rpc.result as Record<string, unknown>).isError === true) {
        const toolErrText = extractMcpText(rpc.result) ?? 'MCP tool returned isError: true';
        throw new Error(toolErrText);
      }

      return {
        result: rpc.result,
        sessionId: nextSessionId,
        status: res.status,
        raw,
      };
    },
    opts.timeoutMs,
  );
}

function extractMcpText(result: unknown): string | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const rec = result as Record<string, unknown>;
  if (!Array.isArray(rec.content)) return undefined;
  const texts: string[] = [];
  const fallbackTexts: string[] = [];
  for (const item of rec.content) {
    if (item && typeof item === 'object' && (item as Record<string, unknown>).type === 'text' && typeof (item as Record<string, unknown>).text === 'string') {
      const textVal = (item as { text: string }).text;
      const annotations = (item as { annotations?: { audience?: unknown } }).annotations;
      const audience = Array.isArray(annotations?.audience) ? annotations.audience : null;
      if (audience && audience.length === 1 && audience[0] === 'assistant') {
        fallbackTexts.push(textVal);
      } else {
        texts.push(textVal);
      }
    }
  }
  const chosen = texts.length > 0 ? texts : fallbackTexts;
  return chosen.length > 0 ? chosen.join('\n') : undefined;
}

const FAILED_JOB_STATUSES = new Set(['failed', 'error', 'cancelled', 'canceled', 'timeout', 'timed_out']);
const SUCCESS_JOB_STATUSES = new Set(['complete', 'completed', 'done', 'succeeded', 'ok']);

function extractHandleState(result: unknown): { handle?: string; terminal: boolean; failed: boolean; errorMessage?: string } {
  const inspectObj = (obj: Record<string, unknown>): { handle?: string; terminal: boolean; failed: boolean; errorMessage?: string } => {
    const handleKeys = ['turn_id', 'handle', 'job_id', 'task_id', 'run_id', 'id'];
    let handle: string | undefined;
    for (const key of handleKeys) {
      if (typeof obj[key] === 'string' && obj[key].trim()) {
        handle = obj[key].trim();
        break;
      }
    }
    const status = typeof obj.status === 'string' ? obj.status.toLowerCase() : '';
    const hasErrorField = typeof obj.error === 'string' ? obj.error.trim().length > 0 : Boolean(obj.error);
    const failed = FAILED_JOB_STATUSES.has(status) || hasErrorField;
    const errorMessage = typeof obj.error === 'string' && obj.error.trim()
      ? obj.error.trim()
      : failed
        ? `Pally job ended with status: ${status || 'error'}`
        : undefined;
    const terminal = obj.done === true || SUCCESS_JOB_STATUSES.has(status) || failed;
    return { handle, terminal, failed, ...(errorMessage ? { errorMessage } : {}) };
  };

  const text = extractMcpText(result);
  if (text) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const fromText = inspectObj(parsed as Record<string, unknown>);
        if (fromText.handle || fromText.terminal || fromText.failed) return fromText;
      }
    } catch {}
  }

  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    if (rec.structuredContent && typeof rec.structuredContent === 'object' && !Array.isArray(rec.structuredContent)) {
      const fromStructured = inspectObj(rec.structuredContent as Record<string, unknown>);
      if (fromStructured.handle || fromStructured.terminal || fromStructured.failed) return fromStructured;
    }
    return inspectObj(rec);
  }
  return { terminal: false, failed: false };
}

async function withFileLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const owner = randomBytes(12).toString('hex');
  let attempt = 0;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, owner, created_at: Date.now() }) + '\n');
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw err;
      }
      let shouldRetryImmediately = false;
      try {
        const st = statSync(lockPath);
        let holderPid = 0;
        try {
          const rawLock = readFileSync(lockPath, 'utf8').trim();
          if (/^\d+$/.test(rawLock)) {
            holderPid = Number(rawLock);
          } else {
            const parsed = JSON.parse(rawLock) as { pid?: unknown };
            if (typeof parsed.pid === 'number') holderPid = parsed.pid;
          }
        } catch {}
        const pidDead = holderPid > 0 && !isPidAlive(holderPid);
        const expired = holderPid === 0 && Date.now() - st.mtimeMs > LOCK_STALE_MS;
        if (pidDead || expired) {
          try {
            unlinkSync(lockPath);
            shouldRetryImmediately = true;
          } catch (unlinkErr) {
            if ((unlinkErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
              shouldRetryImmediately = true;
            }
          }
        }
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
          shouldRetryImmediately = true;
        }
      }
      if (shouldRetryImmediately) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out acquiring token lock ${lockPath}`);
      }
      const delay = Math.min(remaining, LOCK_RETRY_BASE_MS * Math.min(8, attempt + 1));
      attempt++;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as { owner?: unknown };
      if (parsed.owner === owner) {
        unlinkSync(lockPath);
      }
    } catch {}
  }
}

export async function refreshRecord(tokenPath: string, rec: PallyTokenRecord, fetchFn?: FetchLike): Promise<PallyTokenRecord> {
  if (!rec.refresh_token) {
    throw new Error('Access token expired and no refresh_token is available; run login again');
  }
  return withFileLock(`${tokenPath}.lock`, async () => {
    const onDisk = loadTokenRecord(tokenPath);
    if (onDisk) {
      const diskHasValidExpiry = onDisk.expires_at === undefined || onDisk.expires_at - Date.now() >= EXPIRY_SKEW_MS;
      const diskHasNewerExpiry =
        onDisk.expires_at !== undefined &&
        onDisk.expires_at - Date.now() >= EXPIRY_SKEW_MS &&
        (rec.expires_at === undefined || onDisk.expires_at > rec.expires_at);
      const diskHasDifferentAccess = diskHasValidExpiry && onDisk.access_token !== rec.access_token;
      const diskHasDifferentRefresh =
        onDisk.refresh_token !== undefined && onDisk.refresh_token !== rec.refresh_token;
      if (diskHasNewerExpiry || diskHasDifferentAccess || diskHasDifferentRefresh) {
        return onDisk;
      }
    }
    const current = onDisk ?? rec;
    if (!current.refresh_token) {
      throw new Error('Access token expired and no refresh_token is available; run login again');
    }
    const refreshed = await refreshAccessToken({
      tokenEndpoint: current.token_endpoint,
      refreshToken: current.refresh_token,
      clientId: current.client_id,
      clientSecret: current.client_secret,
      scope: current.scope,
      fetchFn,
    });
    const next: PallyTokenRecord = {
      ...current,
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token ?? current.refresh_token,
      token_type: refreshed.token_type,
      ...(refreshed.scope ? { scope: refreshed.scope } : {}),
      ...(refreshed.expires_at !== undefined ? { expires_at: refreshed.expires_at } : {}),
      updated_at: new Date().toISOString(),
    };
    saveTokenRecord(tokenPath, next);
    return next;
  });
}

async function withAuthorizedMcpSession(
  opts: { tokenPath: string; mcpUrl?: string; fetchFn?: FetchLike; timeoutMs?: number },
  fn: (ctx: { accessToken: string; mcpUrl: string; sessionId?: string; protocolVersion: string }) => Promise<McpCallResult>,
): Promise<McpCallResult> {
  let rec = loadTokenRecord(opts.tokenPath);
  if (!rec) {
    throw new Error(`No Pally OAuth token found at ${opts.tokenPath}; run login first`);
  }
  const storedMcpUrl = normalizeAndValidateMcpUrl(rec.mcp_url || DEFAULT_PALLY_MCP_URL);
  const mcpUrl = opts.mcpUrl ? normalizeAndValidateMcpUrl(opts.mcpUrl) : storedMcpUrl;
  if (mcpUrl !== storedMcpUrl) {
    throw new Error(`MCP URL mismatch: token is bound to ${storedMcpUrl}, refusing to send token to ${mcpUrl}; run login again`);
  }
  if (rec.expires_at !== undefined && rec.expires_at - Date.now() < EXPIRY_SKEW_MS && rec.refresh_token) {
    rec = await refreshRecord(opts.tokenPath, rec, opts.fetchFn);
  }

  const runOnce = async (token: string): Promise<McpCallResult> => {
    const init = await callPallyMcp({
      mcpUrl,
      accessToken: token,
      method: 'initialize',
      params: {
        protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'aside-cockpit-pally', version: '0.1.13' },
      },
      fetchFn: opts.fetchFn,
      id: 1,
      timeoutMs: opts.timeoutMs,
    });
    if (init.status === 401 || init.error) return init;
    const negotiated =
      init.result &&
      typeof init.result === 'object' &&
      !Array.isArray(init.result) &&
      typeof (init.result as Record<string, unknown>).protocolVersion === 'string' &&
      (init.result as Record<string, unknown>).protocolVersion
        ? ((init.result as Record<string, unknown>).protocolVersion as string)
        : DEFAULT_MCP_PROTOCOL_VERSION;
    const notified = await callPallyMcp({
      mcpUrl,
      accessToken: token,
      method: 'notifications/initialized',
      sessionId: init.sessionId,
      protocolVersion: negotiated,
      notification: true,
      fetchFn: opts.fetchFn,
      timeoutMs: opts.timeoutMs,
    });
    if (notified.status === 401 || notified.error) return notified;
    return fn({
      accessToken: token,
      mcpUrl,
      sessionId: notified.sessionId ?? init.sessionId,
      protocolVersion: negotiated,
    });
  };

  let res = await runOnce(rec.access_token);
  if (res.status === 401 && rec.refresh_token) {
    rec = await refreshRecord(opts.tokenPath, rec, opts.fetchFn);
    res = await runOnce(rec.access_token);
  }
  return res;
}

export async function sendPallyMessage(opts: {
  tokenPath: string;
  message: string;
  mcpUrl?: string;
  fetchFn?: FetchLike;
  wait?: boolean;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  timeoutMs?: number;
  args?: Record<string, unknown>;
}): Promise<PallyActionResult> {
  let activeToken = '';
  let activeMcpUrl = '';
  let activeProtocolVersion = DEFAULT_MCP_PROTOCOL_VERSION;
  const callRes = await withAuthorizedMcpSession(opts, async (ctx) => {
    activeToken = ctx.accessToken;
    activeMcpUrl = ctx.mcpUrl;
    activeProtocolVersion = ctx.protocolVersion;
    return callPallyMcp({
      mcpUrl: ctx.mcpUrl,
      accessToken: ctx.accessToken,
      sessionId: ctx.sessionId,
      protocolVersion: ctx.protocolVersion,
      method: 'tools/call',
      params: {
        name: 'message_pally',
        arguments: { text: opts.message, ...(opts.args ?? {}) },
      },
      fetchFn: opts.fetchFn,
      id: 2,
      timeoutMs: opts.timeoutMs,
    });
  });

  if (callRes.error || callRes.status < 200 || callRes.status >= 300) {
    return {
      ok: false,
      status: callRes.status,
      sessionId: callRes.sessionId,
      error: typeof callRes.error === 'string' ? callRes.error : JSON.stringify(callRes.error ?? 'call_failed'),
    };
  }

  const text = extractMcpText(callRes.result);
  const initialState = extractHandleState(callRes.result);
  if (initialState.failed) {
    return {
      ok: false,
      status: callRes.status,
      result: callRes.result,
      ...(text !== undefined ? { text } : {}),
      sessionId: callRes.sessionId,
      ...(initialState.handle ? { handle: initialState.handle } : {}),
      error: initialState.errorMessage ?? 'pally_job_failed',
    };
  }
  if (!opts.wait || !initialState.handle || initialState.terminal) {
    return {
      ok: true,
      status: callRes.status,
      result: callRes.result,
      ...(text !== undefined ? { text } : {}),
      sessionId: callRes.sessionId,
      ...(initialState.handle ? { handle: initialState.handle } : {}),
    };
  }

  const pollIntervalMs = opts.pollIntervalMs ?? 2000;
  const deadline = Date.now() + (opts.maxWaitMs ?? 60_000);
  let sessionId = callRes.sessionId;
  let lastCheck: unknown = callRes.result;
  let idCounter = 3;

  while (true) {
    const remainingBeforeSleep = deadline - Date.now();
    if (remainingBeforeSleep <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remainingBeforeSleep)));
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const poll = await callPallyMcp({
      mcpUrl: activeMcpUrl,
      accessToken: activeToken,
      sessionId,
      protocolVersion: activeProtocolVersion,
      method: 'tools/call',
      params: {
        name: 'check_pally',
        arguments: { turn_id: initialState.handle },
      },
      fetchFn: opts.fetchFn,
      id: idCounter++,
      timeoutMs: remaining,
    });
    sessionId = poll.sessionId;
    if (poll.error || poll.status < 200 || poll.status >= 300) {
      return {
        ok: false,
        status: poll.status,
        sessionId,
        handle: initialState.handle,
        result: callRes.result,
        error: typeof poll.error === 'string' ? poll.error : JSON.stringify(poll.error ?? 'check_failed'),
      };
    }
    lastCheck = poll.result;
    const polledState = extractHandleState(poll.result);
    if (polledState.terminal) {
      if (polledState.failed) {
        return {
          ok: false,
          status: poll.status,
          result: callRes.result,
          checkResult: poll.result,
          text: extractMcpText(poll.result) ?? text,
          sessionId,
          handle: initialState.handle,
          error: polledState.errorMessage ?? 'pally_job_failed',
        };
      }
      return {
        ok: true,
        status: poll.status,
        result: callRes.result,
        checkResult: poll.result,
        text: extractMcpText(poll.result) ?? text,
        sessionId,
        handle: initialState.handle,
      };
    }
  }

  return {
    ok: false,
    status: callRes.status,
    result: callRes.result,
    checkResult: lastCheck,
    text: extractMcpText(lastCheck) ?? text,
    sessionId,
    handle: initialState.handle,
    error: 'Timed out waiting for Pally job to complete',
  };
}

export async function checkPallyJob(opts: {
  tokenPath: string;
  handle?: string;
  turnId?: string;
  mcpUrl?: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  args?: Record<string, unknown>;
}): Promise<PallyActionResult> {
  const turnId = (opts.turnId ?? opts.handle)?.trim() || undefined;
  const callRes = await withAuthorizedMcpSession(opts, async (ctx) =>
    callPallyMcp({
      mcpUrl: ctx.mcpUrl,
      accessToken: ctx.accessToken,
      sessionId: ctx.sessionId,
      protocolVersion: ctx.protocolVersion,
      method: 'tools/call',
      params: {
        name: 'check_pally',
        arguments: { ...(turnId ? { turn_id: turnId } : {}), ...(opts.args ?? {}) },
      },
      fetchFn: opts.fetchFn,
      id: 2,
      timeoutMs: opts.timeoutMs,
    }),
  );

  if (callRes.error || callRes.status < 200 || callRes.status >= 300) {
    return {
      ok: false,
      status: callRes.status,
      sessionId: callRes.sessionId,
      ...(turnId ? { handle: turnId } : {}),
      error: typeof callRes.error === 'string' ? callRes.error : JSON.stringify(callRes.error ?? 'check_failed'),
    };
  }
  const text = extractMcpText(callRes.result);
  return {
    ok: true,
    status: callRes.status,
    result: callRes.result,
    ...(text !== undefined ? { text } : {}),
    sessionId: callRes.sessionId,
    ...(turnId ? { handle: turnId } : {}),
  };
}

export async function runLoginFlow(opts: {
  tokenPath: string;
  discoveryUrl?: string;
  mcpUrl?: string;
  scope?: string;
  port?: number;
  timeoutMs?: number;
  onAuthorizeUrl?: (url: string) => void;
  fetchFn?: FetchLike;
}): Promise<{ tokenPath: string; authorizeUrl: string; record: PallyTokenRecord }> {
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const deadline = Date.now() + timeoutMs;
  const meta = await discoverOAuth(
    opts.discoveryUrl ?? DEFAULT_PALLY_DISCOVERY_URL,
    opts.fetchFn,
    Math.max(1, deadline - Date.now()),
  );
  if (!meta.registration_endpoint) {
    throw new Error('OAuth metadata missing registration_endpoint');
  }
  const scope = opts.scope ?? meta.scopes_supported?.[0] ?? DEFAULT_PALLY_SCOPE;
  const mcpUrl = normalizeAndValidateMcpUrl(opts.mcpUrl ?? DEFAULT_PALLY_MCP_URL);
  const pkce = createPkcePair();
  const state = randomBytes(16).toString('base64url');

  let settleCallback!: (val: { code: string }) => void;
  let failCallback!: (err: Error) => void;
  const callbackPromise = new Promise<{ code: string }>((resolve, reject) => {
    settleCallback = resolve;
    failCallback = reject;
  });
  callbackPromise.catch(() => {});

  let callbackDone = false;
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || parsed.pathname !== '/callback') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    if (callbackDone) {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Callback already processed.');
      return;
    }
    const err = parsed.searchParams.get('error');
    if (err) {
      callbackDone = true;
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><html><body><h1>Authorization Failed</h1><p>You may close this tab.</p></body></html>');
      failCallback(new Error(`OAuth authorization error: ${err}`));
      return;
    }
    const returnedState = parsed.searchParams.get('state') ?? '';
    const code = parsed.searchParams.get('code') ?? '';
    if (!returnedState || !equalSafe(returnedState, state)) {
      callbackDone = true;
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><html><body><h1>State Mismatch</h1><p>Authorization aborted.</p></body></html>');
      failCallback(new Error('OAuth callback state mismatch'));
      return;
    }
    if (!code) {
      callbackDone = true;
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><html><body><h1>Missing Code</h1><p>Authorization failed.</p></body></html>');
      failCallback(new Error('OAuth callback missing authorization code'));
      return;
    }
    callbackDone = true;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<!doctype html><html><body><h1>Authorization Complete</h1><p>You may close this tab.</p></body></html>');
    settleCallback({ code });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addr = server.address();
    const actualPort = addr && typeof addr === 'object' ? addr.port : (opts.port ?? 0);
    const redirectUri = `http://127.0.0.1:${actualPort}/callback`;

    const dcrRemaining = deadline - Date.now();
    if (dcrRemaining <= 0) {
      throw new Error(`Timed out during OAuth login after ${Math.round(timeoutMs / 1000)}s`);
    }
    const client = await registerClient({
      registrationEndpoint: meta.registration_endpoint,
      redirectUri,
      scope,
      fetchFn: opts.fetchFn,
      timeoutMs: dcrRemaining,
    });

    const authUrl = new URL(meta.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('code_challenge', pkce.challenge);
    authUrl.searchParams.set('code_challenge_method', pkce.method);
    authUrl.searchParams.set('state', state);
    if (scope) authUrl.searchParams.set('scope', scope);

    const authorizeUrl = authUrl.toString();
    opts.onAuthorizeUrl?.(authorizeUrl);

    const cbRemaining = deadline - Date.now();
    if (cbRemaining <= 0) {
      throw new Error(`Timed out waiting for OAuth callback after ${Math.round(timeoutMs / 1000)}s`);
    }
    const { code } = await Promise.race([
      callbackPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (!callbackDone) {
            callbackDone = true;
            reject(new Error(`Timed out waiting for OAuth callback after ${Math.round(timeoutMs / 1000)}s`));
          }
        }, cbRemaining);
      }),
    ]);

    const exchRemaining = deadline - Date.now();
    if (exchRemaining <= 0) {
      throw new Error(`Timed out during OAuth token exchange after ${Math.round(timeoutMs / 1000)}s`);
    }
    const tokens = await exchangeCode({
      tokenEndpoint: meta.token_endpoint,
      code,
      redirectUri,
      clientId: client.client_id,
      clientSecret: client.client_secret,
      codeVerifier: pkce.verifier,
      fetchFn: opts.fetchFn,
      timeoutMs: exchRemaining,
    });

    const record: PallyTokenRecord = {
      access_token: tokens.access_token,
      ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
      token_type: tokens.token_type,
      ...(tokens.scope ?? scope ? { scope: tokens.scope ?? scope } : {}),
      ...(tokens.expires_at !== undefined ? { expires_at: tokens.expires_at } : {}),
      client_id: client.client_id,
      ...(client.client_secret ? { client_secret: client.client_secret } : {}),
      token_endpoint: meta.token_endpoint,
      authorization_endpoint: meta.authorization_endpoint,
      registration_endpoint: meta.registration_endpoint,
      mcp_url: mcpUrl,
      updated_at: new Date().toISOString(),
    };
    await withFileLock(`${opts.tokenPath}.lock`, async () => {
      saveTokenRecord(opts.tokenPath, record);
    });
    return { tokenPath: opts.tokenPath, authorizeUrl, record };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export interface PallyOnDoneOptions {
  tokenPath: string;
  mcpUrl?: string;
  alertsPath?: string;
  logger?: Logger;
  fetchFn?: FetchLike;
  maxAttempts?: number;
  timeoutMs?: number;
}

function summarizeForPush(text: unknown, maxLines = 3, maxChars = 360): { summary: string; truncated: boolean } {
  const raw = redactPublicOutput(String(text ?? '').trim());
  if (!raw) return { summary: 'No output returned.', truncated: false };
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  let truncated = lines.length > maxLines;
  let joined = lines.slice(0, maxLines).join('\n');
  if (joined.length > maxChars) {
    joined = joined.slice(0, maxChars - 3).trimEnd() + '...';
    truncated = true;
  } else if (truncated) {
    joined = joined + '...';
  }
  return { summary: joined, truncated };
}

function sanitizePushError(raw: string): string {
  return redactPublicOutput(raw, 200);
}

export function buildPallyCompletionMessage(event: DoneEvent): string {
  const fallbackSummary = event.session_id
    ? `Session ${event.session_id} finished (${event.status}).`
    : `Task finished (${event.status}).`;
  const rawSummary = event.error || event.answer || fallbackSummary;
  const { summary, truncated } = summarizeForPush(rawSummary, 3, 360);
  const title = event.title ? redactPublicOutput(event.title.trim()) : '';
  const headParts = [ASIDE_PREFIX, `[${event.status}]`];
  if (event.session_id) headParts.push(`session_id=${event.session_id}`);
  const header = title ? `${headParts.join(' ')} ${title}` : headParts.join(' ');
  const lines = [header, summary];
  if (event.blocked) {
    lines.push('Blocked by guardrails; report to user without resuming.');
  }
  if (truncated && event.session_id) {
    lines.push(`Call session_inspect(session_id="${event.session_id}") for full output.`);
  }
  return lines.join('\n');
}

export function createPallyOnDone(opts: PallyOnDoneOptions): DoneHook {
  const maxAttempts = opts.maxAttempts ?? 3;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const attempts = new Map<string, number>();

  return async (event: DoneEvent): Promise<boolean> => {
    if (!event.backgrounded) return true;
    if (!loadTokenRecord(opts.tokenPath)) {
      opts.logger?.alert({
        event: 'pally_push_skipped',
        reason: 'missing_token',
        session_id: event.session_id,
      }, opts.alertsPath);
      attempts.delete(event.run_id);
      return true;
    }

    const message = buildPallyCompletionMessage(event);
    let res: PallyActionResult;
    try {
      res = await sendPallyMessage({
        tokenPath: opts.tokenPath,
        mcpUrl: opts.mcpUrl,
        message,
        wait: false,
        fetchFn: opts.fetchFn,
        timeoutMs,
      });
    } catch (err) {
      res = {
        ok: false,
        status: 0,
        error: sanitizePushError(String((err as Error)?.message ?? err)),
      };
    }

    if (res.ok) {
      opts.logger?.log({
        event: 'pally_push',
        http_status: res.status,
        push_status: event.status,
        session_id: event.session_id,
      });
      attempts.delete(event.run_id);
      return true;
    }

    opts.logger?.alert({
      event: 'pally_push_failed',
      error: sanitizePushError(res.error ?? 'unknown_error'),
      http_status: res.status,
      session_id: event.session_id,
    }, opts.alertsPath);

    const nextCount = (attempts.get(event.run_id) ?? 0) + 1;
    if (nextCount >= maxAttempts) {
      attempts.delete(event.run_id);
      return true;
    }
    attempts.set(event.run_id, nextCount);
    return false;
  };
}
