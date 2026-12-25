import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Permission = 'guard' | 'full-access';
export type SessionScope = 'unrestricted' | 'owned';

export interface Config {
  permission: Permission;
  model?: string;
  effort?: string;
  speed?: string;
  incognito: boolean;
  agent?: string;
  account?: string;
  profile?: string;
  host: string;
  timeoutSec: number;
  maxTimeoutSec: number;
  asideBin: string;
  stateDir: string;
  logPath: string;
  alertsPath: string;
  inflightPath: string;
  sessionScope: SessionScope;
  sessionOwnersPath: string;
  port: number;
  bind: string;
  mcpPath: string;
  secret: string;
  noAuth: boolean;
  allowedHosts: string[];
  allowMemory: boolean;
  memoryDenyPaths: string[];
  allowedTools?: string[];
  promptPrefix?: string;
  watchMs: number;
  oauthIssuer?: string;
  oauthResource?: string;
  oauthStatePath: string;
}

export const HARD_MAX_TIMEOUT_SEC = 45;
export const DEFAULT_TIMEOUT_SEC = 20;
export const DEFAULT_PORT = 2040;
export const DEFAULT_MEMORY_DENY = [
  'credentials',
  'password',
  'secret',
  'token',
  'tax',
  'bank',
  'iban',
  'passport',
  'visa',
  'billing',
  'invoice',
  'payroll',
  'finance',
] as const;

const LOOPBACK_BINDS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackBind(addr: string): boolean {
  return LOOPBACK_BINDS.has(addr.trim().toLowerCase());
}

function normalizeUrlNoTrailingSlash(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return undefined;
  return trimmed.replace(/\/+$/, '');
}

export function isValidOAuthIssuer(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.protocol === 'https:') return Boolean(url.hostname);
    if (url.protocol === 'http:') return isLoopbackBind(url.hostname);
    return false;
  } catch {
    return false;
  }
}

function normalizeMcpPath(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '/mcp';
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const stripped = withSlash.replace(/\/+$/, '');
  return stripped || '/';
}

function pick(env: Record<string, string | undefined>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = env[key];
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  return undefined;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const norm = raw.trim().toLowerCase();
  if (['1', 'true', 'on', 'yes'].includes(norm)) return true;
  if (['0', 'false', 'off', 'no'].includes(norm)) return false;
  return fallback;
}

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function normalizeDenyPattern(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/^(\.\/|\/)+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '');
}

function parseMemoryDenyPaths(raw: string | readonly string[] | undefined): string[] {
  const items = typeof raw === 'string'
    ? raw.split(',')
    : Array.isArray(raw)
      ? raw
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const norm = normalizeDenyPattern(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function parseToolList(raw: string | readonly string[]): string[] {
  const items = typeof raw === 'string' ? raw.split(',') : raw;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const norm = item.trim();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function parseSessionScope(raw: string | undefined): SessionScope {
  if (raw === undefined) return 'unrestricted';
  const norm = raw.trim().toLowerCase();
  if (norm === 'unrestricted') return 'unrestricted';
  if (norm === 'owned') return 'owned';
  throw new Error('Invalid ASIDE_COCKPIT_SESSION_SCOPE: expected "unrestricted" or "owned"');
}

export function realHome(env: Record<string, string | undefined> = {}): string {
  return pick(env, 'HOME', 'USERPROFILE') || homedir();
}

function defaultAsideBin(home: string): string {
  const candidates = process.platform === 'win32'
    ? [join(home, '.local', 'bin', 'aside.exe'), join(home, '.local', 'bin', 'aside')]
    : [join(home, '.local', 'bin', 'aside')];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'aside';
}

export function loadConfig(
  env: Record<string, string | undefined> = {},
  overrides: Partial<Config> = {},
): Config {
  const home = realHome(env);
  const stateDir = overrides.stateDir ?? pick(env, 'ASIDE_COCKPIT_STATE_DIR') ?? join(home, '.local', 'state', 'aside-cockpit');

  const rawPerm = (overrides.permission ?? pick(env, 'ASIDE_COCKPIT_PERMISSION') ?? 'guard').toLowerCase();
  const permission: Permission = rawPerm === 'full-access' ? 'full-access' : 'guard';

  const maxTimeoutSec = overrides.maxTimeoutSec ?? parseBoundedInt(
    pick(env, 'ASIDE_COCKPIT_MAX_TIMEOUT_SEC'),
    HARD_MAX_TIMEOUT_SEC,
    5,
    HARD_MAX_TIMEOUT_SEC,
  );
  const timeoutSec = overrides.timeoutSec ?? parseBoundedInt(
    pick(env, 'ASIDE_COCKPIT_TIMEOUT_SEC'),
    DEFAULT_TIMEOUT_SEC,
    1,
    maxTimeoutSec,
  );

  const rawHosts = pick(env, 'ASIDE_COCKPIT_ALLOWED_HOSTS');
  const allowedHosts = overrides.allowedHosts ?? (
    rawHosts
      ? rawHosts.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)
      : ['127.0.0.1', 'localhost']
  );

  const rawMemoryDeny = pick(env, 'ASIDE_COCKPIT_MEMORY_DENY');
  const memoryDenyPaths = overrides.memoryDenyPaths !== undefined
    ? parseMemoryDenyPaths(overrides.memoryDenyPaths)
    : rawMemoryDeny === undefined
      ? [...DEFAULT_MEMORY_DENY]
      : rawMemoryDeny.toLowerCase() === 'none'
        ? []
        : parseMemoryDenyPaths(rawMemoryDeny);

  const rawTools = env.ASIDE_COCKPIT_TOOLS;
  const allowedTools = overrides.allowedTools !== undefined
    ? parseToolList(overrides.allowedTools)
    : rawTools !== undefined
      ? parseToolList(rawTools)
      : undefined;

  const rawSessionScope = overrides.sessionScope !== undefined
    ? overrides.sessionScope
    : env.ASIDE_COCKPIT_SESSION_SCOPE;
  const sessionScope = parseSessionScope(rawSessionScope);
  const sessionOwnersPath = overrides.sessionOwnersPath ?? join(stateDir, 'session-owners.json');

  const mcpPath = normalizeMcpPath(overrides.mcpPath ?? pick(env, 'ASIDE_COCKPIT_PATH'));
  const oauthIssuer = normalizeUrlNoTrailingSlash(overrides.oauthIssuer ?? pick(env, 'ASIDE_COCKPIT_OAUTH_ISSUER'));
  const oauthResource = normalizeUrlNoTrailingSlash(overrides.oauthResource ?? pick(env, 'ASIDE_COCKPIT_OAUTH_RESOURCE'))
    ?? (oauthIssuer ? `${oauthIssuer}${mcpPath}` : undefined);
  const oauthStatePath = overrides.oauthStatePath ?? pick(env, 'ASIDE_COCKPIT_OAUTH_STATE_PATH') ?? join(stateDir, 'oauth.json');

  return {
    permission,
    model: overrides.model ?? pick(env, 'ASIDE_COCKPIT_MODEL'),
    effort: overrides.effort ?? pick(env, 'ASIDE_COCKPIT_EFFORT'),
    speed: overrides.speed ?? pick(env, 'ASIDE_COCKPIT_SPEED'),
    incognito: overrides.incognito ?? parseBool(pick(env, 'ASIDE_COCKPIT_INCOGNITO'), false),
    agent: overrides.agent ?? pick(env, 'ASIDE_COCKPIT_AGENT'),
    account: overrides.account ?? pick(env, 'ASIDE_COCKPIT_ACCOUNT'),
    profile: overrides.profile ?? pick(env, 'ASIDE_COCKPIT_PROFILE'),
    host: overrides.host ?? pick(env, 'ASIDE_COCKPIT_HOST') ?? 'local',
    timeoutSec: Math.min(maxTimeoutSec, Math.max(1, timeoutSec)),
    maxTimeoutSec: Math.min(HARD_MAX_TIMEOUT_SEC, Math.max(5, maxTimeoutSec)),
    asideBin: overrides.asideBin ?? pick(env, 'ASIDE_COCKPIT_ASIDE_BIN') ?? defaultAsideBin(home),
    stateDir,
    logPath: overrides.logPath ?? pick(env, 'ASIDE_COCKPIT_LOG_PATH') ?? join(stateDir, 'cockpit.jsonl'),
    alertsPath: overrides.alertsPath ?? pick(env, 'ASIDE_COCKPIT_ALERTS_PATH') ?? join(stateDir, 'alerts.jsonl'),
    inflightPath: overrides.inflightPath ?? pick(env, 'ASIDE_COCKPIT_INFLIGHT_PATH') ?? join(stateDir, 'inflight.json'),
    sessionScope,
    sessionOwnersPath,
    port: overrides.port ?? parseBoundedInt(pick(env, 'ASIDE_COCKPIT_PORT'), DEFAULT_PORT, 0, 65535),
    bind: overrides.bind ?? pick(env, 'ASIDE_COCKPIT_BIND') ?? '127.0.0.1',
    mcpPath,
    secret: overrides.secret ?? pick(env, 'ASIDE_COCKPIT_SECRET') ?? '',
    noAuth: overrides.noAuth ?? parseBool(pick(env, 'ASIDE_COCKPIT_NO_AUTH'), false),
    allowedHosts,
    allowMemory: overrides.allowMemory ?? parseBool(pick(env, 'ASIDE_COCKPIT_ALLOW_MEMORY'), false),
    memoryDenyPaths,
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    promptPrefix: overrides.promptPrefix ?? pick(env, 'ASIDE_COCKPIT_PROMPT_PREFIX'),
    watchMs: overrides.watchMs ?? parseBoundedInt(pick(env, 'ASIDE_COCKPIT_WATCH_MS'), 10_000, 100, 300_000),
    ...(oauthIssuer !== undefined ? { oauthIssuer } : {}),
    ...(oauthResource !== undefined ? { oauthResource } : {}),
    oauthStatePath,
  };
}
