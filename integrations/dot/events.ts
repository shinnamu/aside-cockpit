import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { type DoneEvent, type DoneHook } from '../../src/aside.ts';
import { type Logger } from '../../src/log.ts';
import { type EventsSlot, type ServerSlots } from '../../src/server.ts';

export const TASK_COMPLETED_EVENT = 'task.completed';
export const MIN_SUBSCRIPTION_TTL_MS = 60_000;
export const DEFAULT_SUBSCRIPTION_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_SUBSCRIPTION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_VERIFY_CACHE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_SUBSCRIPTIONS = 16;
export const HARD_MAX_SUBSCRIPTIONS = 64;
export const DEFAULT_MAX_DELIVERY_ATTEMPTS = 3;
export const CALLBACK_ENDPOINT_ERROR = -32015;

const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_SERVER_ERROR = -32000;
const SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const CURSOR_RE = /^[A-Za-z0-9_.:=-]{1,128}$/;
const SUBSCRIPTION_ID_RE = /^sub_[a-f0-9]{32}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const TERMINAL_STATUSES = new Set<TerminalStatus>(['completed', 'blocked', 'error']);
const MAX_URL_LENGTH = 2048;
const MAX_EVENT_CACHE = 512;
const MAX_VERIFY_CACHE = 256;
const DEFAULT_TRANSPORT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_REQUEST_BYTES = 256 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 4096;

export type TerminalStatus = 'completed' | 'blocked' | 'error';
export type CallbackFailureReason = 'challenge_failed' | 'timeout' | 'http_error' | 'invalid_url';

export interface TaskCompletedFilter {
  requestId?: string;
  status?: TerminalStatus;
}

export interface WebhookTransportRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: Buffer;
}

export interface WebhookTransportResponse {
  status: number;
  body?: string;
}

export type WebhookTransport = (req: WebhookTransportRequest) => Promise<WebhookTransportResponse>;

export type LookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>;

export type HttpsRequestFn = (
  options: HttpsRequestOptions,
  callback: (res: IncomingMessage) => void,
) => ClientRequest;

export interface SafeWebhookTransportOptions {
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRequestBytes?: number;
  lookup?: LookupFn;
  requestFn?: HttpsRequestFn;
}

export interface StoredSubscription {
  subscriptionId: string;
  name: typeof TASK_COMPLETED_EVENT;
  arguments: TaskCompletedFilter;
  delivery: {
    mode: 'webhook';
    url: string;
    secret: string;
  };
  cursor?: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

interface StoredEventsState {
  version: 1;
  accountId: string;
  seatId: string;
  seq: number;
  subscriptions: StoredSubscription[];
}

export interface DotEventsOptions {
  accountId: string;
  seatId: string;
  stateDir?: string;
  statePath?: string;
  allowedOrigin?: string;
  allowedOrigins?: readonly string[];
  allowedPathPrefix?: string;
  transport: WebhookTransport;
  ttlMs?: number;
  verifyCacheTtlMs?: number;
  maxSubscriptions?: number;
  maxDeliveryAttempts?: number;
  now?: () => number;
  logger?: Logger;
}

export interface DotEventsAdapter {
  readonly accountId: string;
  readonly seatId: string;
  readonly statePath: string;
  readonly allowedOrigin?: string;
  readonly allowedOrigins?: readonly string[];
  readonly eventsSlot: EventsSlot;
  readonly slots: ServerSlots;
  readonly onDone: DoneHook;
  listSubscriptions: () => Array<{
    subscriptionId: string;
    name: typeof TASK_COMPLETED_EVENT;
    arguments: TaskCompletedFilter;
    cursor?: string;
    expiresAt: string;
  }>;
  pruneStale: () => Promise<number>;
}

class EventsRpcError extends Error {
  readonly code: number;
  readonly publicMessage: string;
  readonly publicData?: Record<string, unknown>;
  constructor(code: number, publicMessage: string, publicData?: Record<string, unknown>) {
    super(publicMessage);
    this.code = code;
    this.publicMessage = publicMessage;
    this.publicData = publicData;
  }
}

class WebhookTransportError extends Error {
  readonly code: 'INVALID_URL' | 'TIMEOUT' | 'HTTP_ERROR';
  constructor(code: 'INVALID_URL' | 'TIMEOUT' | 'HTTP_ERROR', message: string) {
    super(message);
    this.code = code;
  }
}

export const TASK_COMPLETED_DEFINITION = {
  name: TASK_COMPLETED_EVENT,
  description: 'Emitted when a task reaches a terminal state with its session_id (as requestId) and terminal status. Pass requestId to session_inspect to read the result.',
  delivery: ['webhook'],
  inputSchema: {
    type: 'object',
    properties: {
      requestId: {
        type: 'string',
        minLength: 1,
        maxLength: 128,
        pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$',
        description: 'Optional session_id returned by exec to filter notifications to a single task.',
      },
      status: {
        type: 'string',
        enum: ['completed', 'blocked', 'error'],
        description: 'Optional terminal status filter.',
      },
    },
    additionalProperties: false,
  },
  payloadSchema: {
    type: 'object',
    properties: {
      requestId: {
        type: 'string',
        description: 'Session identifier (session_id from exec) to pass to session_inspect.',
      },
      status: {
        type: 'string',
        enum: ['completed', 'blocked', 'error'],
        description: 'Terminal status of the task.',
      },
    },
    required: ['requestId', 'status'],
    additionalProperties: false,
  },
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function equalSafe(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function assertScopeId(label: string, raw: unknown): string {
  if (typeof raw !== 'string' || !SCOPE_ID_RE.test(raw)) {
    throw new Error(`Invalid ${label}: expected scoped identifier`);
  }
  return raw;
}

function isDisallowedHost(hostname: string): boolean {
  const low = hostname.toLowerCase();
  if (low.startsWith('[') || low.includes(':')) return true;
  if (IPV4_RE.test(low)) return true;
  if (low === 'localhost' || low.endsWith('.localhost') || low.endsWith('.local') || low.endsWith('.internal')) {
    return true;
  }
  return !HOSTNAME_RE.test(low);
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

function expandIpv6Groups(ip: string): number[] | null {
  let addr = ip.toLowerCase();
  const lastColon = addr.lastIndexOf(':');
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const rawGroups = halves.length === 2
    ? [...left, ...new Array<string>(missing).fill('0'), ...right]
    : left;
  if (rawGroups.length !== 8) return null;
  const groups: number[] = [];
  for (const g of rawGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

export function isPublicIpAddress(rawIp: string): boolean {
  if (typeof rawIp !== 'string') return false;
  const ip = rawIp.trim();
  if (!ip || ip.includes('%')) return false;
  const family = isIP(ip);
  if (family === 4) {
    const octets = parseIpv4Octets(ip);
    if (!octets) return false;
    const [a, b, c] = octets;
    if (a === 0) return false;
    if (a === 10) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 0 && c === 0) return false;
    if (a === 192 && b === 0 && c === 2) return false;
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a >= 224) return false;
    return true;
  }
  if (family === 6) {
    const g = expandIpv6Groups(ip);
    if (!g) return false;
    const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (allZeroPrefix && g[5] === 0) return false;
    if (allZeroPrefix && g[5] === 0xffff) {
      const a = (g[6] >> 8) & 0xff;
      const b = g[6] & 0xff;
      const c = (g[7] >> 8) & 0xff;
      const d = g[7] & 0xff;
      return isPublicIpAddress(`${a}.${b}.${c}.${d}`);
    }
    if ((g[0] & 0xffc0) === 0xfe80) return false;
    if ((g[0] & 0xfe00) === 0xfc00) return false;
    if ((g[0] & 0xff00) === 0xff00) return false;
    if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
    return true;
  }
  return false;
}

export function createSafeWebhookTransport(opts: SafeWebhookTransportOptions = {}): WebhookTransport {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS;
  const maxRequestBytes = opts.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  const maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('timeoutMs must be a positive integer');
  }
  if (!Number.isInteger(maxRequestBytes) || maxRequestBytes <= 0) {
    throw new Error('maxRequestBytes must be a positive integer');
  }
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error('maxResponseBytes must be a positive integer');
  }
  const lookup: LookupFn = opts.lookup ?? ((hostname, options) => dnsLookup(hostname, options));
  const requestFn: HttpsRequestFn = opts.requestFn ?? ((options, callback) => httpsRequest(options, callback));

  return async (req: WebhookTransportRequest): Promise<WebhookTransportResponse> => {
    if (!Buffer.isBuffer(req.body)) {
      throw new WebhookTransportError('HTTP_ERROR', 'Webhook request body must be a Buffer');
    }
    if (req.body.byteLength > maxRequestBytes) {
      throw new WebhookTransportError('HTTP_ERROR', 'Webhook request body exceeds maxRequestBytes');
    }
    let parsed: URL;
    try {
      parsed = new URL(req.url);
    } catch {
      throw new WebhookTransportError('INVALID_URL', 'Invalid webhook URL');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
      throw new WebhookTransportError('INVALID_URL', 'Invalid webhook URL');
    }
    if (isDisallowedHost(parsed.hostname)) {
      throw new WebhookTransportError('INVALID_URL', 'Webhook host is not allowed');
    }

    const deadline = Date.now() + timeoutMs;
    const lookupRemaining = Math.max(1, deadline - Date.now());
    let lookupTimer: ReturnType<typeof setTimeout> | undefined;
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await Promise.race([
        lookup(parsed.hostname, { all: true, verbatim: true }),
        new Promise<never>((_, reject) => {
          lookupTimer = setTimeout(() => {
            reject(new WebhookTransportError('TIMEOUT', 'Webhook DNS lookup timed out'));
          }, lookupRemaining);
        }),
      ]);
    } catch (err) {
      if (err instanceof WebhookTransportError) throw err;
      throw new WebhookTransportError('HTTP_ERROR', 'Webhook DNS lookup failed');
    } finally {
      if (lookupTimer !== undefined) clearTimeout(lookupTimer);
    }

    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw new WebhookTransportError('INVALID_URL', 'Webhook host did not resolve to any address');
    }
    for (const entry of addresses) {
      if (!entry || typeof entry.address !== 'string' || !isPublicIpAddress(entry.address)) {
        throw new WebhookTransportError('INVALID_URL', 'Webhook host resolves to a non-public address');
      }
    }

    const selected = addresses[0];
    const validatedIp = selected.address;
    const family = isIP(validatedIp) === 6 ? 6 : 4;
    const port = parsed.port ? Number(parsed.port) : 443;
    const path = `${parsed.pathname}${parsed.search}`;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const low = k.toLowerCase();
      if (low === 'host' || low === 'content-length') continue;
      headers[k] = v;
    }
    headers.Host = parsed.host;
    headers['Content-Length'] = String(req.body.byteLength);

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new WebhookTransportError('TIMEOUT', 'Webhook request timed out');
    }

    return new Promise<WebhookTransportResponse>((resolve, reject) => {
      let settled = false;
      let outReq: ClientRequest | undefined;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        outReq?.destroy();
        done(() => reject(new WebhookTransportError('TIMEOUT', 'Webhook request timed out')));
      }, remainingMs);

      try {
        outReq = requestFn({
          protocol: 'https:',
          host: validatedIp,
          hostname: validatedIp,
          port,
          path,
          method: req.method,
          servername: parsed.hostname,
          family,
          rejectUnauthorized: true,
          headers,
          timeout: remainingMs,
        }, (res) => {
          const status = typeof res.statusCode === 'number' ? res.statusCode : 0;
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
            total += buf.byteLength;
            if (total > maxResponseBytes) {
              res.destroy();
              done(() => reject(new WebhookTransportError('HTTP_ERROR', 'Webhook response exceeded maxResponseBytes')));
              return;
            }
            chunks.push(buf);
          });
          res.on('end', () => {
            done(() => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
          });
          res.on('error', () => {
            done(() => reject(new WebhookTransportError('HTTP_ERROR', 'Webhook response error')));
          });
        });
      } catch {
        done(() => reject(new WebhookTransportError('HTTP_ERROR', 'Webhook request failed')));
        return;
      }

      outReq.on('timeout', () => {
        outReq?.destroy();
        done(() => reject(new WebhookTransportError('TIMEOUT', 'Webhook request timed out')));
      });
      outReq.on('error', () => {
        done(() => reject(new WebhookTransportError('HTTP_ERROR', 'Webhook request error')));
      });
      outReq.end(req.body);
    });
  };
}

export function normalizeAllowedOrigin(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim()) {
    throw new Error('allowedOrigin must be a non-empty https:// origin');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('allowedOrigin must be a valid https:// origin');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('allowedOrigin must use https://');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('allowedOrigin must be an exact origin without credentials, path, query, or fragment');
  }
  if (isDisallowedHost(parsed.hostname)) {
    throw new Error('allowedOrigin host must be a non-local DNS hostname');
  }
  return parsed.origin;
}

function normalizeAllowedOrigins(input: {
  allowedOrigin?: string;
  allowedOrigins?: readonly string[];
}): string[] | undefined {
  if (input.allowedOrigin === undefined && input.allowedOrigins === undefined) {
    return undefined;
  }
  const list: string[] = [];
  if (input.allowedOrigin !== undefined) {
    list.push(normalizeAllowedOrigin(input.allowedOrigin));
  }
  if (input.allowedOrigins !== undefined) {
    if (!Array.isArray(input.allowedOrigins)) {
      throw new Error('allowedOrigins must be an array of https:// origins');
    }
    for (const raw of input.allowedOrigins) {
      list.push(normalizeAllowedOrigin(raw));
    }
  }
  const deduped = Array.from(new Set(list));
  if (deduped.length === 0) {
    throw new Error('allowedOrigins must contain at least one valid https:// origin');
  }
  return deduped;
}

function normalizePathPrefix(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!raw.startsWith('/') || raw.includes('\\') || raw.includes('?') || raw.includes('#')) {
    throw new Error('allowedPathPrefix must start with / and exclude query, fragment, or backslash');
  }
  const segs = raw.split('/');
  if (segs.some((s) => {
    const low = s.toLowerCase();
    return low === '..' || low === '%2e%2e' || low === '.%2e' || low === '%2e.';
  })) {
    throw new Error('allowedPathPrefix must not contain path traversal segments');
  }
  return raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
}

export function validateDeliveryUrl(
  rawUrl: unknown,
  allowedOrigins?: string | readonly string[],
  allowedPathPrefix?: string,
): string {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl !== rawUrl.trim() || rawUrl.length > MAX_URL_LENGTH) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid delivery url');
  }
  const rawPath = rawUrl.split(/[?#]/, 1)[0];
  if (rawPath.includes('\\')) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid delivery url');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid delivery url');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid delivery url');
  }
  if (isDisallowedHost(parsed.hostname)) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Delivery url host is not allowed');
  }
  if (allowedOrigins !== undefined) {
    const allow = typeof allowedOrigins === 'string' ? [allowedOrigins] : allowedOrigins;
    if (!allow.includes(parsed.origin)) {
      throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Delivery url origin is not allowed');
    }
  }
  const afterScheme = rawPath.slice('https://'.length);
  const slashIdx = afterScheme.indexOf('/');
  const rawPathname = slashIdx >= 0 ? afterScheme.slice(slashIdx) : '/';
  if (rawPathname.split('/').some((seg) => {
    const low = seg.toLowerCase();
    return low === '..' || low === '%2e%2e' || low === '.%2e' || low === '%2e.';
  })) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid delivery url path');
  }
  if (allowedPathPrefix && allowedPathPrefix !== '/') {
    if (parsed.pathname !== allowedPathPrefix && !parsed.pathname.startsWith(`${allowedPathPrefix}/`)) {
      throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Delivery url path is not allowed');
    }
  }
  return parsed.toString();
}

export function parseWebhookSecret(rawSecret: unknown): Buffer {
  if (typeof rawSecret !== 'string' || !rawSecret.startsWith('whsec_')) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid webhook secret format');
  }
  const b64 = rawSecret.slice('whsec_'.length);
  if (!b64 || b64.length % 4 !== 0 || !BASE64_RE.test(b64)) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid webhook secret format');
  }
  const key = Buffer.from(b64, 'base64');
  if (key.toString('base64') !== b64 || key.length < 16 || key.length > 128) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid webhook secret format');
  }
  return key;
}

export function signStandardWebhook(input: {
  webhookId: string;
  webhookTimestamp: string;
  body: Buffer;
  secret: string;
}): string {
  if (!input.webhookId || input.webhookId.includes('.') || /\s/.test(input.webhookId)) {
    throw new Error('Invalid webhook-id');
  }
  if (!/^\d{1,15}$/.test(input.webhookTimestamp)) {
    throw new Error('Invalid webhook-timestamp');
  }
  if (!Buffer.isBuffer(input.body)) {
    throw new Error('Webhook body must be a Buffer');
  }
  const key = parseWebhookSecret(input.secret);
  const signedBytes = Buffer.concat([
    Buffer.from(`${input.webhookId}.${input.webhookTimestamp}.`, 'utf8'),
    input.body,
  ]);
  const digest = createHmac('sha256', key).update(signedBytes).digest('base64');
  return `v1,${digest}`;
}

export function verifyStandardWebhookSignature(input: {
  webhookId: string;
  webhookTimestamp: string;
  body: Buffer;
  secret: string;
  signature: string;
}): boolean {
  if (!input.signature || typeof input.signature !== 'string') return false;
  let expected: string;
  try {
    expected = signStandardWebhook({
      webhookId: input.webhookId,
      webhookTimestamp: input.webhookTimestamp,
      body: input.body,
      secret: input.secret,
    });
  } catch {
    return false;
  }
  const parts = input.signature.trim().split(/\s+/).filter(Boolean);
  for (const part of parts) {
    if (equalSafe(part, expected)) return true;
  }
  return false;
}

function deriveSubscriptionId(input: {
  accountId: string;
  seatId: string;
  name: typeof TASK_COMPLETED_EVENT;
  args: TaskCompletedFilter;
  url: string;
}): string {
  const canonical = JSON.stringify([
    'dot-mcp-events-v1',
    input.accountId,
    input.seatId,
    input.name,
    input.args.requestId ?? null,
    input.args.status ?? null,
    input.url,
  ]);
  return `sub_${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 32)}`;
}

function deriveEventId(input: {
  accountId: string;
  seatId: string;
  requestId: string;
  runId: string;
  status: TerminalStatus;
}): string {
  const canonical = JSON.stringify([
    'dot-mcp-event-v2',
    input.accountId,
    input.seatId,
    TASK_COMPLETED_EVENT,
    input.requestId,
    input.runId,
    input.status,
  ]);
  return `evt_${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 32)}`;
}

function parseTaskCompletedFilter(raw: unknown): TaskCompletedFilter {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid arguments');
  }
  const out: TaskCompletedFilter = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'requestId') {
      if (typeof v !== 'string' || !REQUEST_ID_RE.test(v)) {
        throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid requestId filter');
      }
      out.requestId = v;
    } else if (k === 'status') {
      if (typeof v !== 'string' || !TERMINAL_STATUSES.has(v as TerminalStatus)) {
        throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid status filter');
      }
      out.status = v as TerminalStatus;
    } else {
      throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Unsupported filter argument');
    }
  }
  return out;
}

function validateSubscribeParams(
  raw: Record<string, unknown>,
  allowedOrigins: readonly string[] | undefined,
  allowedPathPrefix?: string,
): {
  name: typeof TASK_COMPLETED_EVENT;
  args: TaskCompletedFilter;
  url: string;
  secret: string;
  ttlMs?: number;
} {
  for (const key of Object.keys(raw)) {
    if (key !== 'name' && key !== 'arguments' && key !== 'delivery' && key !== 'cursor' && key !== 'ttlMs') {
      throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Unsupported subscribe parameter');
    }
  }
  if (raw.name !== TASK_COMPLETED_EVENT) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Unsupported event name');
  }
  const args = parseTaskCompletedFilter(raw.arguments);
  if (!isPlainObject(raw.delivery)) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid delivery configuration');
  }
  for (const key of Object.keys(raw.delivery)) {
    if (key !== 'mode' && key !== 'url' && key !== 'secret') {
      throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Unsupported delivery field');
    }
  }
  if (raw.delivery.mode !== 'webhook') {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Unsupported delivery mode');
  }
  const url = validateDeliveryUrl(raw.delivery.url, allowedOrigins, allowedPathPrefix);
  parseWebhookSecret(raw.delivery.secret);
  const secret = raw.delivery.secret as string;
  if (raw.cursor !== undefined && raw.cursor !== null) {
    if (typeof raw.cursor !== 'string' || !CURSOR_RE.test(raw.cursor)) {
      throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid cursor');
    }
  }
  let ttlMs: number | undefined;
  if (raw.ttlMs !== undefined && raw.ttlMs !== null) {
    if (typeof raw.ttlMs !== 'number' || !Number.isFinite(raw.ttlMs) || raw.ttlMs <= 0) {
      throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid ttlMs');
    }
    ttlMs = Math.min(MAX_SUBSCRIPTION_TTL_MS, Math.max(MIN_SUBSCRIPTION_TTL_MS, Math.trunc(raw.ttlMs)));
  }
  return {
    name: TASK_COMPLETED_EVENT,
    args,
    url,
    secret,
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  };
}

function resolveUnsubscribeId(
  raw: Record<string, unknown>,
  accountId: string,
  seatId: string,
  allowedOrigins: readonly string[] | undefined,
  allowedPathPrefix?: string,
): string {
  const keys = Object.keys(raw);
  if (keys.length === 1 && (keys[0] === 'subscriptionId' || keys[0] === 'id')) {
    const val = raw[keys[0]];
    if (typeof val !== 'string' || !SUBSCRIPTION_ID_RE.test(val)) {
      throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid subscription id');
    }
    return val;
  }
  for (const key of keys) {
    if (key !== 'name' && key !== 'arguments' && key !== 'delivery') {
      throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Unsupported unsubscribe parameter');
    }
  }
  if (raw.name !== TASK_COMPLETED_EVENT) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Unsupported event name');
  }
  const args = parseTaskCompletedFilter(raw.arguments);
  if (!isPlainObject(raw.delivery)) {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid delivery configuration');
  }
  for (const key of Object.keys(raw.delivery)) {
    if (key !== 'mode' && key !== 'url') {
      throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Unsupported delivery field');
    }
  }
  if (raw.delivery.mode !== 'webhook') {
    throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Unsupported delivery mode');
  }
  const url = validateDeliveryUrl(raw.delivery.url, allowedOrigins, allowedPathPrefix);
  return deriveSubscriptionId({
    accountId,
    seatId,
    name: TASK_COMPLETED_EVENT,
    args,
    url,
  });
}

function classifyTransportError(err: unknown): CallbackFailureReason {
  if (err instanceof WebhookTransportError) {
    if (err.code === 'INVALID_URL') return 'invalid_url';
    if (err.code === 'TIMEOUT') return 'timeout';
    return 'http_error';
  }
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; name?: unknown; message?: unknown };
    if (rec.code === 'INVALID_URL') return 'invalid_url';
    if (rec.code === 'TIMEOUT' || rec.name === 'TimeoutError' || rec.name === 'AbortError') return 'timeout';
    if (typeof rec.message === 'string' && /timed?\s*out/i.test(rec.message)) return 'timeout';
  }
  return 'http_error';
}

function writeStateAtomic(statePath: string, state: StoredEventsState): void {
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  const tmp = `${statePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, statePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

function loadAndValidateState(opts: {
  statePath: string;
  accountId: string;
  seatId: string;
  allowedOrigins: readonly string[] | undefined;
  allowedPathPrefix?: string;
  maxSubscriptions: number;
  nowMs: number;
}): { state: StoredEventsState; pruned: boolean } {
  if (!existsSync(opts.statePath)) {
    return {
      state: {
        version: 1,
        accountId: opts.accountId,
        seatId: opts.seatId,
        seq: 0,
        subscriptions: [],
      },
      pruned: false,
    };
  }
  const raw = readFileSync(opts.statePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Corrupt events state file');
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Invalid events state root');
  }
  if (parsed.version !== 1) {
    throw new Error('Unsupported events state version');
  }
  if (parsed.accountId !== opts.accountId || parsed.seatId !== opts.seatId) {
    throw new Error('Events state account or seat mismatch');
  }
  if (typeof parsed.seq !== 'number' || !Number.isInteger(parsed.seq) || parsed.seq < 0) {
    throw new Error('Invalid events state sequence');
  }
  if (!Array.isArray(parsed.subscriptions)) {
    throw new Error('Invalid events state subscriptions');
  }

  const active: StoredSubscription[] = [];
  const seenIds = new Set<string>();
  let pruned = false;

  for (const item of parsed.subscriptions) {
    if (!isPlainObject(item)) throw new Error('Invalid stored subscription entry');
    if (item.name !== TASK_COMPLETED_EVENT) throw new Error('Invalid stored subscription event name');
    if (typeof item.subscriptionId !== 'string' || !SUBSCRIPTION_ID_RE.test(item.subscriptionId)) {
      throw new Error('Invalid stored subscriptionId');
    }
    if (!isPlainObject(item.delivery) || item.delivery.mode !== 'webhook') {
      throw new Error('Invalid stored subscription delivery');
    }
    const url = validateDeliveryUrl(item.delivery.url, opts.allowedOrigins, opts.allowedPathPrefix);
    parseWebhookSecret(item.delivery.secret);
    const args = parseTaskCompletedFilter(item.arguments);
    const expectedId = deriveSubscriptionId({
      accountId: opts.accountId,
      seatId: opts.seatId,
      name: TASK_COMPLETED_EVENT,
      args,
      url,
    });
    if (item.subscriptionId !== expectedId) {
      throw new Error('Stored subscriptionId integrity mismatch');
    }
    if (
      typeof item.createdAt !== 'number' || !Number.isFinite(item.createdAt) ||
      typeof item.updatedAt !== 'number' || !Number.isFinite(item.updatedAt) ||
      typeof item.expiresAt !== 'number' || !Number.isFinite(item.expiresAt)
    ) {
      throw new Error('Invalid stored subscription timestamps');
    }
    if (item.cursor !== undefined && (typeof item.cursor !== 'string' || !CURSOR_RE.test(item.cursor))) {
      throw new Error('Invalid stored subscription cursor');
    }
    if (item.expiresAt <= opts.nowMs || seenIds.has(item.subscriptionId)) {
      pruned = true;
      continue;
    }
    seenIds.add(item.subscriptionId);
    active.push({
      subscriptionId: item.subscriptionId,
      name: TASK_COMPLETED_EVENT,
      arguments: args,
      delivery: {
        mode: 'webhook',
        url,
        secret: item.delivery.secret as string,
      },
      ...(typeof item.cursor === 'string' ? { cursor: item.cursor } : {}),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      expiresAt: item.expiresAt,
    });
  }

  if (active.length > opts.maxSubscriptions) {
    throw new Error('Stored active subscriptions exceed configured cap');
  }

  return {
    state: {
      version: 1,
      accountId: opts.accountId,
      seatId: opts.seatId,
      seq: parsed.seq,
      subscriptions: active,
    },
    pruned,
  };
}

function matchesSubscription(sub: StoredSubscription, requestId: string, status: TerminalStatus): boolean {
  if (sub.name !== TASK_COMPLETED_EVENT) return false;
  if (sub.arguments.requestId !== undefined && sub.arguments.requestId !== requestId) return false;
  if (sub.arguments.status !== undefined && sub.arguments.status !== status) return false;
  return true;
}

export function createDotEventsAdapter(options: DotEventsOptions): DotEventsAdapter {
  const accountId = assertScopeId('accountId', options.accountId);
  const seatId = assertScopeId('seatId', options.seatId);
  if (typeof options.transport !== 'function') {
    throw new Error('transport is required');
  }
  const allowedOrigins = normalizeAllowedOrigins({
    allowedOrigin: options.allowedOrigin,
    allowedOrigins: options.allowedOrigins,
  });
  const allowedPathPrefix = normalizePathPrefix(options.allowedPathPrefix);
  const defaultTtlMs = options.ttlMs ?? DEFAULT_SUBSCRIPTION_TTL_MS;
  if (!Number.isInteger(defaultTtlMs) || defaultTtlMs <= 0 || defaultTtlMs > MAX_SUBSCRIPTION_TTL_MS) {
    throw new Error('ttlMs must be a positive integer within allowed bounds');
  }
  const verifyCacheTtlMs = options.verifyCacheTtlMs ?? DEFAULT_VERIFY_CACHE_TTL_MS;
  if (!Number.isInteger(verifyCacheTtlMs) || verifyCacheTtlMs < 0 || verifyCacheTtlMs > 24 * 60 * 60 * 1000) {
    throw new Error('verifyCacheTtlMs must be an integer between 0 and 86400000');
  }
  const maxSubscriptions = options.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS;
  if (!Number.isInteger(maxSubscriptions) || maxSubscriptions < 1 || maxSubscriptions > HARD_MAX_SUBSCRIPTIONS) {
    throw new Error('maxSubscriptions must be an integer between 1 and 64');
  }
  const maxDeliveryAttempts = options.maxDeliveryAttempts ?? DEFAULT_MAX_DELIVERY_ATTEMPTS;
  if (!Number.isInteger(maxDeliveryAttempts) || maxDeliveryAttempts < 1 || maxDeliveryAttempts > 10) {
    throw new Error('maxDeliveryAttempts must be an integer between 1 and 10');
  }
  const statePath = options.statePath
    ? options.statePath
    : options.stateDir
      ? join(options.stateDir, `dot-events-${seatId}.json`)
      : '';
  if (!statePath) {
    throw new Error('stateDir or statePath is required');
  }
  const now = options.now ?? (() => Date.now());
  const transport = options.transport;
  const logger = options.logger;

  const loaded = loadAndValidateState({
    statePath,
    accountId,
    seatId,
    allowedOrigins,
    allowedPathPrefix,
    maxSubscriptions,
    nowMs: now(),
  });
  let state: StoredEventsState = loaded.state;
  if (loaded.pruned) {
    writeStateAtomic(statePath, state);
  }

  const verifiedCache = new Map<string, number>();
  const deliveredKeys = new Set<string>();
  const deliveryAttempts = new Map<string, number>();
  let queue: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.then(() => undefined, () => undefined);
    return next;
  };

  const pruneInMemory = (nowMs: number): number => {
    const before = state.subscriptions.length;
    state.subscriptions = state.subscriptions.filter((sub) => sub.expiresAt > nowMs);
    return before - state.subscriptions.length;
  };

  const rememberDelivered = (key: string): void => {
    deliveredKeys.add(key);
    deliveryAttempts.delete(key);
    if (deliveredKeys.size > MAX_EVENT_CACHE * 4) {
      const oldest = deliveredKeys.values().next().value;
      if (oldest !== undefined) deliveredKeys.delete(oldest);
    }
  };

  const verifyCacheKey = (url: string, secret: string): string =>
    `${accountId}\0${seatId}\0${url}\0${sha256Hex(secret)}`;

  const isVerificationCached = (key: string, nowMs: number): boolean => {
    if (verifyCacheTtlMs <= 0) return false;
    const expiresAt = verifiedCache.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= nowMs) {
      verifiedCache.delete(key);
      return false;
    }
    return true;
  };

  const rememberVerified = (key: string, nowMs: number): void => {
    if (verifyCacheTtlMs <= 0) return;
    verifiedCache.delete(key);
    verifiedCache.set(key, nowMs + verifyCacheTtlMs);
    if (verifiedCache.size > MAX_VERIFY_CACHE) {
      for (const [k, exp] of verifiedCache.entries()) {
        if (exp <= nowMs) verifiedCache.delete(k);
      }
      while (verifiedCache.size > MAX_VERIFY_CACHE) {
        const oldest = verifiedCache.keys().next().value;
        if (oldest === undefined) break;
        verifiedCache.delete(oldest);
      }
    }
  };

  const verifyChallenge = async (input: {
    subscriptionId: string;
    url: string;
    secret: string;
    nowMs: number;
  }): Promise<void> => {
    const challenge = randomBytes(24).toString('base64url');
    const webhookId = `ver_${randomBytes(12).toString('hex')}`;
    const webhookTimestamp = String(Math.floor(input.nowMs / 1000));
    const body = Buffer.from(JSON.stringify({ type: 'verification', challenge }), 'utf8');
    const signature = signStandardWebhook({
      webhookId,
      webhookTimestamp,
      body,
      secret: input.secret,
    });
    let res: WebhookTransportResponse;
    try {
      res = await transport({
        url: input.url,
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'webhook-id': webhookId,
          'webhook-timestamp': webhookTimestamp,
          'webhook-signature': signature,
          'X-MCP-Subscription-Id': input.subscriptionId,
        },
        body,
      });
    } catch (err) {
      const reason = classifyTransportError(err);
      logger?.warn({
        event: 'dot_events_verify_failed',
        subscriptionId: input.subscriptionId,
        reason,
      });
      throw new EventsRpcError(CALLBACK_ENDPOINT_ERROR, 'Callback endpoint verification failed', { reason });
    }
    if (!res || typeof res.status !== 'number' || res.status < 200 || res.status >= 300) {
      logger?.warn({
        event: 'dot_events_verify_failed',
        subscriptionId: input.subscriptionId,
        reason: 'http_error',
        status: typeof res?.status === 'number' ? res.status : 0,
      });
      throw new EventsRpcError(CALLBACK_ENDPOINT_ERROR, 'Callback endpoint verification failed', { reason: 'http_error' });
    }
    let echoed = '';
    try {
      const parsed = JSON.parse(res.body ?? '') as unknown;
      if (isPlainObject(parsed) && typeof parsed.challenge === 'string') {
        echoed = parsed.challenge;
      }
    } catch {}
    if (!echoed || !equalSafe(echoed, challenge)) {
      logger?.warn({
        event: 'dot_events_verify_failed',
        subscriptionId: input.subscriptionId,
        reason: 'challenge_failed',
      });
      throw new EventsRpcError(CALLBACK_ENDPOINT_ERROR, 'Callback endpoint verification failed', { reason: 'challenge_failed' });
    }
  };

  const eventsSlot: EventsSlot = {
    list: async (params) => {
      for (const key of Object.keys(params)) {
        if (key !== 'cursor') {
          throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Unsupported list parameter');
        }
      }
      if (params.cursor !== undefined && params.cursor !== null && (typeof params.cursor !== 'string' || !CURSOR_RE.test(params.cursor))) {
        throw new EventsRpcError(JSONRPC_INVALID_PARAMS, 'Invalid cursor');
      }
      return {
        events: [TASK_COMPLETED_DEFINITION],
      };
    },

    subscribe: async (params) => enqueue(async () => {
      const validated = validateSubscribeParams(params, allowedOrigins, allowedPathPrefix);
      const nowMs = now();
      const prunedCount = pruneInMemory(nowMs);
      if (prunedCount > 0) {
        writeStateAtomic(statePath, state);
      }

      const subscriptionId = deriveSubscriptionId({
        accountId,
        seatId,
        name: validated.name,
        args: validated.args,
        url: validated.url,
      });

      const existingIdx = state.subscriptions.findIndex((s) => s.subscriptionId === subscriptionId);
      if (existingIdx < 0 && state.subscriptions.length >= maxSubscriptions) {
        logger?.warn({
          event: 'dot_events_subscribe_rejected',
          reason: 'cap_reached',
          active: state.subscriptions.length,
        });
        throw new EventsRpcError(JSONRPC_SERVER_ERROR, 'Subscription limit reached');
      }

      const cacheKey = verifyCacheKey(validated.url, validated.secret);
      if (!isVerificationCached(cacheKey, nowMs)) {
        try {
          await verifyChallenge({
            subscriptionId,
            url: validated.url,
            secret: validated.secret,
            nowMs,
          });
        } catch (err) {
          verifiedCache.delete(cacheKey);
          throw err;
        }
        rememberVerified(cacheKey, now());
      }

      const commitMs = now();
      const effectiveTtlMs = validated.ttlMs ?? defaultTtlMs;
      const expiresAt = commitMs + effectiveTtlMs;
      const existing = existingIdx >= 0 ? state.subscriptions[existingIdx] : undefined;
      const record: StoredSubscription = {
        subscriptionId,
        name: validated.name,
        arguments: validated.args,
        delivery: {
          mode: 'webhook',
          url: validated.url,
          secret: validated.secret,
        },
        createdAt: existing ? existing.createdAt : commitMs,
        updatedAt: commitMs,
        expiresAt,
      };

      const nextSubs = existingIdx >= 0
        ? state.subscriptions.map((s, idx) => (idx === existingIdx ? record : s))
        : [...state.subscriptions, record];
      const nextState: StoredEventsState = {
        ...state,
        subscriptions: nextSubs,
      };
      writeStateAtomic(statePath, nextState);
      state = nextState;

      logger?.log({
        event: 'dot_events_subscribe',
        subscriptionId,
        eventName: validated.name,
        refreshed: existingIdx >= 0,
        active: state.subscriptions.length,
      });

      return {
        id: subscriptionId,
        refreshBefore: new Date(expiresAt).toISOString(),
        cursor: null,
        truncated: false,
      };
    }),

    unsubscribe: async (params) => enqueue(async () => {
      const subscriptionId = resolveUnsubscribeId(
        params,
        accountId,
        seatId,
        allowedOrigins,
        allowedPathPrefix,
      );
      const nowMs = now();
      const prunedCount = pruneInMemory(nowMs);
      const before = state.subscriptions.length;
      const nextSubs = state.subscriptions.filter((s) => s.subscriptionId !== subscriptionId);
      const removed = nextSubs.length < before;
      if (removed || prunedCount > 0) {
        const nextState: StoredEventsState = {
          ...state,
          subscriptions: nextSubs,
        };
        writeStateAtomic(statePath, nextState);
        state = nextState;
      }
      logger?.log({
        event: 'dot_events_unsubscribe',
        subscriptionId,
        removed,
        active: state.subscriptions.length,
      });
      return {};
    }),
  };

  const onDone: DoneHook = async (doneEvent: DoneEvent): Promise<boolean> => enqueue(async () => {
    if (!doneEvent || !TERMINAL_STATUSES.has(doneEvent.status)) {
      return true;
    }
    const requestId = typeof doneEvent.session_id === 'string' && REQUEST_ID_RE.test(doneEvent.session_id)
      ? doneEvent.session_id
      : null;
    if (!requestId) {
      logger?.warn({
        event: 'dot_events_deliver_skipped',
        reason: 'missing_session_id',
        status: doneEvent.status,
      });
      return true;
    }
    const runId = typeof doneEvent.run_id === 'string' && doneEvent.run_id.trim()
      ? doneEvent.run_id.trim()
      : requestId;
    const status = doneEvent.status;
    const nowMs = now();
    const prunedCount = pruneInMemory(nowMs);
    const matches = state.subscriptions.filter((sub) => matchesSubscription(sub, requestId, status));
    if (matches.length === 0) {
      if (prunedCount > 0) writeStateAtomic(statePath, state);
      return true;
    }

    const eventId = deriveEventId({ accountId, seatId, requestId, runId, status });
    const envelope = {
      eventId,
      name: TASK_COMPLETED_EVENT,
      timestamp: new Date(nowMs).toISOString(),
      data: {
        requestId,
        status,
      },
      cursor: null,
    };
    const body = Buffer.from(JSON.stringify(envelope), 'utf8');
    const webhookTimestamp = String(Math.floor(nowMs / 1000));

    let stateChanged = prunedCount > 0;
    let allDelivered = true;
    const deadSubIds = new Set<string>();

    for (const sub of matches) {
      const deliveryKey = `${sub.subscriptionId}:${eventId}`;
      if (deliveredKeys.has(deliveryKey)) continue;
      const signature = signStandardWebhook({
        webhookId: eventId,
        webhookTimestamp,
        body,
        secret: sub.delivery.secret,
      });
      let ok = false;
      let httpStatus = 0;
      try {
        const res = await transport({
          url: sub.delivery.url,
          method: 'POST',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'webhook-id': eventId,
            'webhook-timestamp': webhookTimestamp,
            'webhook-signature': signature,
            'X-MCP-Subscription-Id': sub.subscriptionId,
          },
          body,
        });
        httpStatus = typeof res?.status === 'number' ? res.status : 0;
        ok = httpStatus >= 200 && httpStatus < 300;
      } catch {
        ok = false;
        httpStatus = 0;
      }
      logger?.log({
        event: 'dot_events_deliver',
        subscriptionId: sub.subscriptionId,
        eventId,
        ok,
        status: httpStatus,
      });
      if (ok) {
        rememberDelivered(deliveryKey);
        continue;
      }
      if (httpStatus === 410) {
        deadSubIds.add(sub.subscriptionId);
        rememberDelivered(deliveryKey);
        stateChanged = true;
        logger?.warn({
          event: 'dot_events_subscription_gone',
          subscriptionId: sub.subscriptionId,
          eventId,
          status: httpStatus,
        });
        continue;
      }
      if (httpStatus === 413) {
        rememberDelivered(deliveryKey);
        logger?.warn({
          event: 'dot_events_deliver_dropped',
          subscriptionId: sub.subscriptionId,
          eventId,
          status: httpStatus,
          reason: 'payload_too_large',
        });
        continue;
      }
      const nextAttempt = (deliveryAttempts.get(deliveryKey) ?? 0) + 1;
      if (nextAttempt >= maxDeliveryAttempts) {
        rememberDelivered(deliveryKey);
        logger?.warn({
          event: 'dot_events_deliver_dropped',
          subscriptionId: sub.subscriptionId,
          eventId,
          status: httpStatus,
          reason: 'max_attempts',
          attempts: nextAttempt,
        });
        continue;
      }
      deliveryAttempts.set(deliveryKey, nextAttempt);
      allDelivered = false;
    }

    if (deadSubIds.size > 0) {
      state = {
        ...state,
        subscriptions: state.subscriptions.filter((sub) => !deadSubIds.has(sub.subscriptionId)),
      };
    }
    if (stateChanged) {
      writeStateAtomic(statePath, state);
    }
    return allDelivered;
  });

  return {
    accountId,
    seatId,
    statePath,
    ...(allowedOrigins ? { allowedOrigin: allowedOrigins[0], allowedOrigins } : {}),
    eventsSlot,
    slots: { events: eventsSlot },
    onDone,
    listSubscriptions: () => {
      const nowMs = now();
      return state.subscriptions
        .filter((s) => s.expiresAt > nowMs)
        .map((s) => ({
          subscriptionId: s.subscriptionId,
          name: s.name,
          arguments: { ...s.arguments },
          ...(s.cursor !== undefined ? { cursor: s.cursor } : {}),
          expiresAt: new Date(s.expiresAt).toISOString(),
        }));
    },
    pruneStale: async () => enqueue(async () => {
      const pruned = pruneInMemory(now());
      if (pruned > 0) writeStateAtomic(statePath, state);
      return pruned;
    }),
  };
}
