import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
const REDACT_KEYS = new Set(['authorization', 'token', 'secret', 'api_key', 'apikey', 'password']);
function sanitize(value, depth = 0) {
    if (depth > 4 || value === null || value === undefined)
        return value;
    if (typeof value === 'string') {
        return value.length > 400 ? `${value.slice(0, 400)}...` : value;
    }
    if (Array.isArray(value))
        return value.slice(0, 20).map((v) => sanitize(v, depth + 1));
    if (typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = REDACT_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : sanitize(v, depth + 1);
        }
        return out;
    }
    return value;
}
export function createLog(opts = {}) {
    let logReady = false;
    let alertReady = false;
    const append = (path, kind, record) => {
        if (!path)
            return;
        try {
            const ready = kind === 'log' ? logReady : alertReady;
            if (!ready) {
                mkdirSync(dirname(path), { recursive: true });
                if (kind === 'log')
                    logReady = true;
                else
                    alertReady = true;
            }
            appendFileSync(path, JSON.stringify(record) + '\n', { mode: 0o600 });
        }
        catch { }
    };
    const emit = (record, toStderr) => {
        const line = sanitize({ ts: new Date().toISOString(), ...record });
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
            const line = sanitize({ ts: new Date().toISOString(), level: 'ALERT', ...record });
            append(opts.logPath, 'log', line);
            append(alertsPathOverride ?? opts.alertsPath, 'alert', line);
            process.stderr.write(`aside-cockpit [ALERT] ${record.event}: ${String(record.message ?? record.error ?? '')}\n`);
        },
    };
}
export function extractRpcMeta(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg))
        return {};
    const rec = msg;
    const method = typeof rec.method === 'string' ? rec.method : undefined;
    const requestId = typeof rec.id === 'string' || typeof rec.id === 'number' ? rec.id : undefined;
    const params = rec.params && typeof rec.params === 'object' && !Array.isArray(rec.params)
        ? rec.params
        : undefined;
    const out = { method, requestId };
    if (method === 'initialize' && params) {
        if (params.clientInfo && typeof params.clientInfo === 'object') {
            out.clientInfo = params.clientInfo;
        }
        if (params.capabilities && typeof params.capabilities === 'object') {
            out.capabilities = params.capabilities;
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
            out.argKeys = Object.keys(params.arguments).slice(0, 20);
        }
    }
    return out;
}
