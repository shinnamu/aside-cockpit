import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface LogRecord {
  ts?: string;
  event: string;
  [key: string]: unknown;
}

export interface Logger {
  log(record: LogRecord): void;
  warn(record: LogRecord): void;
  alert(record: LogRecord, alertsPath?: string): void;
}

const REDACT_KEYS = new Set([
  'authorization',
  'token',
  'secret',
  'api_key',
  'apikey',
  'password',
  'passwd',
  'access_token',
  'refresh_token',
  'client_secret',
  'cookie',
  'set-cookie',
]);
const REDACT_KEY_RE = /(secret|token|password|passwd|api[_-]?key|apikey|authorization|cookie)/i;
const MAX_SANITIZE_DEPTH = 16;

export function redactPublicOutput(raw: string, maxLen?: number): string {
  const redacted = raw
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(/\b(?:whsec_|sk-|pk_|ghp_|gho_|ghu_|ghs_|ghr_|glpat-|xox[baprs]-|AIza|AKIA)[A-Za-z0-9._+/=-]{8,}/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]{0,15}:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@')
    .replace(/([?&](?:access_token|refresh_token|token|secret|api_key|apikey|key|password|code)=)[^&\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/((?:secret|token|password|passwd|api[_-]?key|apikey|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;)}\]]+)/gi, '$1[REDACTED]')
    .replace(/\/Users\/[^\s"'`<>)}\]]+/g, '[REDACTED_PATH]')
    .replace(/\/home\/[^\s"'`<>)}\]]+/g, '[REDACTED_PATH]')
    .replace(/[A-Za-z]:\\Users\\[^\s"'`<>)}\]]+/g, '[REDACTED_PATH]');
  if (maxLen !== undefined && redacted.length > maxLen) {
    return redacted.slice(0, maxLen);
  }
  return redacted;
}

function isSensitiveKey(key: string): boolean {
  const low = key.toLowerCase();
  return REDACT_KEYS.has(low) || REDACT_KEY_RE.test(low);
}

function sanitize(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const clean = redactPublicOutput(value);
    return clean.length > 400 ? `${clean.slice(0, 400)}...` : clean;
  }
  if (typeof value !== 'object') return value;
  if (depth >= MAX_SANITIZE_DEPTH || seen.has(value)) return '[TRUNCATED]';
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.slice(0, 20).map((v) => sanitize(v, depth + 1, seen));
    seen.delete(value);
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveKey(k) ? '[REDACTED]' : sanitize(v, depth + 1, seen);
  }
  seen.delete(value);
  return out;
}

export function createLog(opts: { logPath?: string; alertsPath?: string; stderr?: boolean } = {}): Logger {
  let logReady = false;
  let alertReady = false;

  const append = (path: string | undefined, kind: 'log' | 'alert', record: Record<string, unknown>) => {
    if (!path) return;
    try {
      const ready = kind === 'log' ? logReady : alertReady;
      if (!ready) {
        mkdirSync(dirname(path), { recursive: true });
        if (kind === 'log') logReady = true;
        else alertReady = true;
      }
      appendFileSync(path, JSON.stringify(record) + '\n', { mode: 0o600 });
    } catch {}
  };

  const emit = (record: LogRecord, toStderr: boolean) => {
    const line = sanitize({ ts: new Date().toISOString(), ...record }) as Record<string, unknown>;
    append(opts.logPath, 'log', line);
    if (toStderr || opts.stderr) {
      process.stderr.write(`aside-cockpit: ${JSON.stringify(line)}\n`);
    }
  };

  return {
    log(record) {
      emit(record, false);
    },
    warn(record) {
      emit(record, true);
    },
    alert(record, alertsPathOverride) {
      const line = sanitize({ ts: new Date().toISOString(), level: 'ALERT', ...record }) as Record<string, unknown>;
      append(opts.logPath, 'log', line);
      append(alertsPathOverride ?? opts.alertsPath, 'alert', line);
      const alertText = redactPublicOutput(String(record.message ?? record.error ?? ''), 400);
      process.stderr.write(`aside-cockpit [ALERT] ${record.event}: ${alertText}\n`);
    },
  };
}

export function extractRpcMeta(msg: unknown): {
  method?: string;
  requestId?: string | number;
  clientInfo?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
  cancelTargetId?: string | number;
  cancelReason?: string;
  tool?: string;
  argKeys?: string[];
} {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return {};
  const rec = msg as Record<string, unknown>;
  const method = typeof rec.method === 'string' ? rec.method : undefined;
  const requestId = typeof rec.id === 'string' || typeof rec.id === 'number' ? rec.id : undefined;
  const params = rec.params && typeof rec.params === 'object' && !Array.isArray(rec.params)
    ? (rec.params as Record<string, unknown>)
    : undefined;
  const out: ReturnType<typeof extractRpcMeta> = { method, requestId };
  if (method === 'initialize' && params) {
    if (params.clientInfo && typeof params.clientInfo === 'object') {
      out.clientInfo = params.clientInfo as Record<string, unknown>;
    }
    if (params.capabilities && typeof params.capabilities === 'object') {
      out.capabilities = params.capabilities as Record<string, unknown>;
    }
  }
  if (method === 'notifications/cancelled' && params) {
    if (typeof params.requestId === 'string' || typeof params.requestId === 'number') {
      out.cancelTargetId = params.requestId;
    }
    if (typeof params.reason === 'string') {
      out.cancelReason = params.reason;
    }
  }
  if (method === 'tools/call' && params) {
    if (typeof params.name === 'string') {
      out.tool = params.name;
    }
    if (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)) {
      out.argKeys = Object.keys(params.arguments as Record<string, unknown>).slice(0, 20);
    }
  }
  return out;
}
