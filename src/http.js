import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { dirname } from 'node:path';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { isLoopbackBind, isValidOAuthIssuer } from './config.js';
import { extractRpcMeta } from './log.js';
import { createServer, listTools, VERSION } from './server.js';
const MAX_BODY = 256 * 1024;
const OAUTH_MAX_BODY = 32 * 1024;
const SSE_INSPECT_LIMIT = 4096;
const OAUTH_MAX_CLIENTS = 64;
const OAUTH_MAX_TOKENS = 128;
const OAUTH_MAX_CODES = 32;
const OAUTH_MAX_USED_REFRESH = 512;
const OAUTH_CODE_TTL_MS = 120 * 1000;
const OAUTH_ACCESS_TTL_SEC = 86_400;
const OAUTH_REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const OAUTH_FAIL_WINDOW_MS = 15 * 60 * 1000;
const OAUTH_MAX_FAILURES = 10;
const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const CODE_CHALLENGE_S256_RE = /^[A-Za-z0-9_-]{43}$/;
const OAUTH_SUPPORTED_SCOPES = new Set(['mcp']);
function sanitizeRejectionError(raw) {
    return raw
        .replace(/(received\s+)"[^"]*"/gi, '$1"[REDACTED]"')
        .replace(/whsec_[A-Za-z0-9+/=_-]+/g, '[REDACTED]')
        .replace(/https?:\/\/[^\s"'<>]+/gi, '[REDACTED_URL]')
        .replace(/"[^"]{32,}"/g, '"[REDACTED]"')
        .slice(0, 160);
}
function inspectToolRejection(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg))
        return null;
    const rec = msg;
    if (rec.error && typeof rec.error === 'object' && !Array.isArray(rec.error)) {
        const err = rec.error;
        const code = typeof err.code === 'number' || typeof err.code === 'string' ? err.code : null;
        const message = typeof err.message === 'string' ? err.message : 'JSON-RPC error';
        return { code, error: sanitizeRejectionError(message) };
    }
    if (rec.result && typeof rec.result === 'object' && !Array.isArray(rec.result)) {
        const result = rec.result;
        if (result.isError === true && Array.isArray(result.content)) {
            const firstText = result.content.find((c) => Boolean(c) &&
                typeof c === 'object' &&
                c.type === 'text' &&
                typeof c.text === 'string');
            if (firstText && firstText.text.startsWith('Input validation error:')) {
                return { code: 'input_validation', error: sanitizeRejectionError(firstText.text) };
            }
        }
    }
    return null;
}
function parseSseFrame(frame) {
    const dataLines = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => (line.startsWith('data: ') ? line.slice(6) : line.slice(5)));
    if (dataLines.length === 0)
        return undefined;
    try {
        return JSON.parse(dataLines.join('\n'));
    }
    catch {
        return undefined;
    }
}
async function inspectSseRejection(stream, onMessage, signal) {
    const reader = stream.getReader();
    const onAbort = () => { void reader.cancel().catch(() => { }); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const decoder = new TextDecoder();
    let inspectedBytes = 0;
    let buffer = '';
    let done = false;
    const inspectFrame = (frame) => {
        const msg = parseSseFrame(frame);
        if (msg !== undefined) {
            onMessage(msg);
            done = true;
            buffer = '';
        }
    };
    const drain = (final) => {
        if (done)
            return;
        while (!done) {
            const match = /\r?\n\r?\n/.exec(buffer);
            if (!match)
                break;
            const frame = buffer.slice(0, match.index);
            buffer = buffer.slice(match.index + match[0].length);
            inspectFrame(frame);
        }
        if (!done && final) {
            if (buffer.trim())
                inspectFrame(buffer);
            done = true;
            buffer = '';
        }
    };
    try {
        while (!done) {
            const { value, done: eof } = await reader.read();
            if (eof) {
                buffer += decoder.decode();
                drain(true);
                break;
            }
            if (!value)
                continue;
            const remaining = SSE_INSPECT_LIMIT - inspectedBytes;
            if (remaining <= 0) {
                done = true;
                break;
            }
            const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
            inspectedBytes += slice.byteLength;
            buffer += decoder.decode(slice, { stream: true });
            if (inspectedBytes >= SSE_INSPECT_LIMIT) {
                buffer += decoder.decode();
                drain(true);
                break;
            }
            drain(false);
        }
    }
    catch {
    }
    finally {
        signal?.removeEventListener('abort', onAbort);
        await reader.cancel().catch(() => { });
    }
}
function equalSecret(actual, expected) {
    const a = Buffer.from(actual);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}
function hostOnly(rawHost) {
    const lower = rawHost.trim().toLowerCase();
    if (lower.startsWith('[')) {
        const end = lower.indexOf(']');
        return end >= 0 ? lower.slice(0, end + 1) : lower;
    }
    const colon = lower.indexOf(':');
    return colon >= 0 ? lower.slice(0, colon) : lower;
}
function resolveAllowedOrigin(rawOrigin, allowedHosts, oauthOrigin) {
    if (typeof rawOrigin !== 'string')
        return null;
    const trimmed = rawOrigin.trim();
    if (!trimmed || trimmed.toLowerCase() === 'null')
        return null;
    let parsed;
    try {
        parsed = new URL(trimmed);
    }
    catch {
        return null;
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== trimmed) {
        return null;
    }
    if (oauthOrigin && parsed.origin === oauthOrigin)
        return parsed.origin;
    const originHost = hostOnly(parsed.host);
    if (allowedHosts.length > 0 && allowedHosts.includes(originHost))
        return parsed.origin;
    return null;
}
function reject(res, status, message) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: message }));
}
function sha256Hex(value) {
    return createHash('sha256').update(value).digest('hex');
}
function sha256Base64Url(value) {
    return createHash('sha256').update(value).digest('base64url');
}
function escapeHtml(raw) {
    return raw
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
function isValidRedirectUri(raw) {
    if (typeof raw !== 'string' || !raw.trim())
        return false;
    try {
        const url = new URL(raw);
        if (url.hash)
            return false;
        if (url.protocol === 'https:')
            return Boolean(url.hostname);
        if (url.protocol === 'http:')
            return isLoopbackBind(url.hostname);
        return false;
    }
    catch {
        return false;
    }
}
function decodeFormComponent(raw) {
    try {
        return decodeURIComponent(raw.replace(/\+/g, ' '));
    }
    catch {
        return raw;
    }
}
function readBodyWithLimit(req, maxBytes) {
    return new Promise((resolve, rejectRead) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        req.on('data', (chunk) => {
            if (settled)
                return;
            const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
            total += buf.length;
            if (total > maxBytes) {
                settled = true;
                rejectRead(new Error('PAYLOAD_TOO_LARGE'));
                return;
            }
            chunks.push(buf);
        });
        req.on('end', () => {
            if (settled)
                return;
            settled = true;
            resolve(Buffer.concat(chunks).toString('utf8'));
        });
        req.on('error', (err) => {
            if (settled)
                return;
            settled = true;
            rejectRead(err);
        });
    });
}
function writeCorsOptions(res, corsOrigin) {
    const headers = {
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
        'access-control-expose-headers': 'WWW-Authenticate, Mcp-Session-Id',
        'access-control-max-age': '600',
    };
    if (corsOrigin !== null) {
        headers['access-control-allow-origin'] = corsOrigin;
        if (corsOrigin !== '*')
            headers.vary = 'Origin';
    }
    res.writeHead(204, headers);
    res.end();
}
function writeOAuthJson(res, status, body, extraHeaders = {}, corsOrigin = null) {
    const headers = {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        pragma: 'no-cache',
        ...extraHeaders,
    };
    if (corsOrigin !== null) {
        headers['access-control-allow-origin'] = corsOrigin;
        if (corsOrigin !== '*')
            headers.vary = 'Origin';
    }
    res.writeHead(status, headers);
    res.end(JSON.stringify(body));
}
function writeOAuthRedirect(res, redirectUri, params) {
    const dest = new URL(redirectUri);
    for (const [key, val] of Object.entries(params)) {
        if (val !== undefined && val !== '')
            dest.searchParams.set(key, val);
    }
    res.writeHead(302, {
        location: dest.toString(),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
    });
    res.end();
}
function renderConsentHtml(opts) {
    const errorBlock = opts.errorMessage
        ? `<p class="err" role="alert">${escapeHtml(opts.errorMessage)}</p>`
        : '';
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize aside-cockpit</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;max-width:460px;margin:48px auto;padding:0 16px;color:#111;background:#fafafa}
main{background:#fff;border:1px solid #ddd;border-radius:10px;padding:24px}
h1{font-size:1.2rem;margin:0 0 12px}
dl{font-size:.9rem;margin:0 0 16px;word-break:break-all}
dt{font-weight:600;margin-top:8px}
dd{margin:2px 0 0;color:#444}
label{display:block;font-weight:600;font-size:.9rem;margin:12px 0 6px}
input[type=password]{width:100%;box-sizing:border-box;padding:10px;border:1px solid #bbb;border-radius:6px;font-size:1rem}
.actions{display:flex;gap:10px;margin-top:16px}
button{flex:1;padding:10px 14px;border-radius:6px;border:1px solid #222;font-size:.95rem;cursor:pointer}
.approve{background:#111;color:#fff}
.deny{background:#fff;color:#111}
.err{color:#b00020;background:#fdecee;border:1px solid #f5c2c7;padding:8px 10px;border-radius:6px;font-size:.9rem}
</style>
</head>
<body>
<main>
<h1>Authorize MCP Client</h1>
${errorBlock}
<dl>
<dt>Client</dt><dd>${escapeHtml(opts.clientName)} (${escapeHtml(opts.clientId)})</dd>
<dt>Redirect URI</dt><dd>${escapeHtml(opts.redirectUri)}</dd>
<dt>Resource</dt><dd>${escapeHtml(opts.resource)}</dd>
<dt>Scope</dt><dd>${escapeHtml(opts.scope)}</dd>
</dl>
<form method="post">
<input type="hidden" name="client_id" value="${escapeHtml(opts.clientId)}">
<input type="hidden" name="redirect_uri" value="${escapeHtml(opts.redirectUri)}">
<input type="hidden" name="response_type" value="${escapeHtml(opts.responseType)}">
<input type="hidden" name="code_challenge" value="${escapeHtml(opts.codeChallenge)}">
<input type="hidden" name="code_challenge_method" value="${escapeHtml(opts.codeChallengeMethod)}">
<input type="hidden" name="scope" value="${escapeHtml(opts.scope)}">
<input type="hidden" name="state" value="${escapeHtml(opts.state)}">
<input type="hidden" name="resource" value="${escapeHtml(opts.resource)}">
<label for="secret">Server Secret</label>
<input id="secret" type="password" name="secret" required autocomplete="off">
<div class="actions">
<button class="approve" type="submit" name="decision" value="approve">Approve</button>
<button class="deny" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
</div>
</form>
</main>
</body>
</html>`;
}
function validateScopeString(raw, allowed, fallback) {
    const trimmed = raw.trim();
    if (!trimmed)
        return fallback;
    const parts = trimmed.split(/\s+/);
    const unique = [];
    for (const part of parts) {
        if (!allowed.has(part))
            return null;
        if (!unique.includes(part))
            unique.push(part);
    }
    return unique.join(' ');
}
function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err?.code === 'EPERM';
    }
}
function createOAuthController(config, logger) {
    const issuer = config.oauthIssuer.replace(/\/+$/, '');
    const issuerUrl = new URL(issuer);
    const issuerOrigin = issuerUrl.origin;
    const issuerPath = issuerUrl.pathname.replace(/\/+$/, '');
    const resource = (config.oauthResource ?? `${issuer}${config.mcpPath}`).replace(/\/+$/, '') || `${issuer}${config.mcpPath}`;
    const statePath = config.oauthStatePath;
    const matchCorsOrigin = (req) => req.headers.origin !== undefined
        ? resolveAllowedOrigin(req.headers.origin, config.allowedHosts, issuerOrigin)
        : null;
    const loadState = () => {
        let raw;
        try {
            raw = readFileSync(statePath, 'utf8');
        }
        catch (err) {
            if (err?.code === 'ENOENT') {
                return { version: 1, clients: [], tokens: [] };
            }
            throw new Error(`Failed to read OAuth state file ${statePath}: ${String(err?.message ?? err)}`);
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch (err) {
            throw new Error(`Corrupt JSON in OAuth state file ${statePath}: ${String(err?.message ?? err)}`);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`Invalid OAuth state file ${statePath}: root must be an object`);
        }
        const obj = parsed;
        if (obj.version !== 1 || !Array.isArray(obj.clients) || !Array.isArray(obj.tokens)) {
            throw new Error(`Invalid OAuth state file ${statePath}: expected version 1 with clients and tokens arrays`);
        }
        for (const c of obj.clients) {
            if (!c ||
                typeof c !== 'object' ||
                Array.isArray(c) ||
                typeof c.client_id !== 'string' ||
                !Array.isArray(c.redirect_uris)) {
                throw new Error(`Invalid OAuth state file ${statePath}: invalid client entry`);
            }
        }
        for (const t of obj.tokens) {
            if (!t ||
                typeof t !== 'object' ||
                Array.isArray(t) ||
                typeof t.client_id !== 'string' ||
                typeof t.access_hash !== 'string' ||
                typeof t.refresh_hash !== 'string') {
                throw new Error(`Invalid OAuth state file ${statePath}: invalid token entry`);
            }
        }
        return {
            version: 1,
            clients: obj.clients,
            tokens: obj.tokens,
        };
    };
    const lockPath = `${statePath}.lock`;
    const lockOwner = randomBytes(12).toString('hex');
    const acquireLock = () => {
        mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const fd = openSync(lockPath, 'wx', 0o600);
                try {
                    writeFileSync(fd, JSON.stringify({ pid: process.pid, owner: lockOwner, created_at: Date.now() }) + '\n');
                }
                finally {
                    closeSync(fd);
                }
                return;
            }
            catch (err) {
                if (err?.code !== 'EEXIST') {
                    throw err;
                }
                let existingPid = 0;
                try {
                    const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
                    if (typeof parsed.pid === 'number')
                        existingPid = parsed.pid;
                }
                catch { }
                if (existingPid > 0 && isPidAlive(existingPid)) {
                    throw new Error(`OAuth state file ${statePath} is already in use by PID ${existingPid}; set a separate ASIDE_COCKPIT_OAUTH_STATE_PATH or ASIDE_COCKPIT_STATE_DIR`);
                }
                if (attempt === 0) {
                    try {
                        unlinkSync(lockPath);
                        continue;
                    }
                    catch (unlinkErr) {
                        if (unlinkErr?.code === 'ENOENT')
                            continue;
                    }
                }
                throw new Error(`OAuth state file ${statePath} is locked (${lockPath})`);
            }
        }
    };
    let lockReleased = false;
    const releaseLock = () => {
        if (lockReleased)
            return;
        lockReleased = true;
        try {
            const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
            if (parsed.owner === lockOwner) {
                unlinkSync(lockPath);
            }
        }
        catch { }
    };
    acquireLock();
    let state;
    try {
        state = loadState();
    }
    catch (err) {
        releaseLock();
        throw err;
    }
    const authCodes = new Map();
    const usedRefreshHashes = new Map();
    const failureTimes = [];
    const rememberUsedRefresh = (refreshHash, entry, now) => {
        for (const [k, v] of usedRefreshHashes.entries()) {
            if (v.expires_at <= now)
                usedRefreshHashes.delete(k);
        }
        usedRefreshHashes.delete(refreshHash);
        usedRefreshHashes.set(refreshHash, entry);
        while (usedRefreshHashes.size > OAUTH_MAX_USED_REFRESH) {
            const oldest = usedRefreshHashes.keys().next().value;
            if (oldest === undefined)
                break;
            usedRefreshHashes.delete(oldest);
        }
    };
    const cloneState = () => ({
        version: 1,
        clients: state.clients.map((c) => ({ ...c, redirect_uris: [...c.redirect_uris] })),
        tokens: state.tokens.map((t) => ({ ...t })),
    });
    const pruneExpiredCodes = (now) => {
        for (const [k, v] of authCodes.entries()) {
            if (v.expires_at <= now)
                authCodes.delete(k);
        }
    };
    const isClientActiveIn = (target, clientId, now) => {
        for (const t of target.tokens) {
            if (t.client_id === clientId && (t.refresh_expires_at > now || t.access_expires_at > now)) {
                return true;
            }
        }
        for (const entry of authCodes.values()) {
            if (entry.client_id === clientId && entry.expires_at > now) {
                return true;
            }
        }
        return false;
    };
    const persistState = (nextState) => {
        const now = Date.now();
        nextState.tokens = nextState.tokens.filter((t) => t.refresh_expires_at > now || t.access_expires_at > now);
        if (nextState.tokens.length > OAUTH_MAX_TOKENS) {
            const evictedCount = nextState.tokens.length - OAUTH_MAX_TOKENS;
            nextState.tokens = nextState.tokens.slice(-OAUTH_MAX_TOKENS);
            logger.warn({ event: 'oauth_tokens_evicted', evicted: evictedCount, limit: OAUTH_MAX_TOKENS });
        }
        mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
        const tmp = `${statePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
        try {
            writeFileSync(tmp, JSON.stringify(nextState, null, 2) + '\n', { mode: 0o600 });
            renameSync(tmp, statePath);
        }
        catch (err) {
            try {
                unlinkSync(tmp);
            }
            catch { }
            throw err;
        }
        state = nextState;
    };
    const pruneAuthCodes = (now) => {
        for (const [k, v] of authCodes.entries()) {
            if (v.expires_at <= now)
                authCodes.delete(k);
        }
        while (authCodes.size >= OAUTH_MAX_CODES) {
            const oldest = authCodes.keys().next().value;
            if (oldest === undefined)
                break;
            authCodes.delete(oldest);
        }
    };
    const protectedResourcePaths = new Set(['/.well-known/oauth-protected-resource']);
    if (config.mcpPath !== '/') {
        protectedResourcePaths.add(`/.well-known/oauth-protected-resource${config.mcpPath}`);
    }
    if (issuerPath) {
        protectedResourcePaths.add(`${issuerPath}/.well-known/oauth-protected-resource`);
        protectedResourcePaths.add(`/.well-known/oauth-protected-resource${issuerPath}`);
        if (config.mcpPath !== '/') {
            protectedResourcePaths.add(`${issuerPath}/.well-known/oauth-protected-resource${config.mcpPath}`);
            protectedResourcePaths.add(`/.well-known/oauth-protected-resource${issuerPath}${config.mcpPath}`);
        }
    }
    const authServerMetadataPaths = new Set([
        '/.well-known/oauth-authorization-server',
        '/.well-known/openid-configuration',
    ]);
    if (issuerPath) {
        authServerMetadataPaths.add(`${issuerPath}/.well-known/oauth-authorization-server`);
        authServerMetadataPaths.add(`${issuerPath}/.well-known/openid-configuration`);
        authServerMetadataPaths.add(`/.well-known/oauth-authorization-server${issuerPath}`);
        authServerMetadataPaths.add(`/.well-known/openid-configuration${issuerPath}`);
    }
    const registerPaths = new Set(['/oauth/register', ...(issuerPath ? [`${issuerPath}/oauth/register`] : [])]);
    const authorizePaths = new Set(['/oauth/authorize', ...(issuerPath ? [`${issuerPath}/oauth/authorize`] : [])]);
    const tokenPaths = new Set(['/oauth/token', ...(issuerPath ? [`${issuerPath}/oauth/token`] : [])]);
    const findClient = (clientId) => state.clients.find((c) => c.client_id === clientId);
    const verifyAccessToken = (token) => {
        const hash = sha256Hex(token);
        const now = Date.now();
        for (const rec of state.tokens) {
            if (rec.access_expires_at > now &&
                rec.issuer === issuer &&
                rec.resource === resource &&
                equalSecret(hash, rec.access_hash)) {
                return true;
            }
        }
        return false;
    };
    const sendConsent = (res, status, client, params, errorMessage) => {
        const html = renderConsentHtml({
            clientName: client.client_name || client.client_id,
            clientId: client.client_id,
            redirectUri: params.redirectUri,
            resource: params.resource,
            scope: params.scope,
            responseType: params.responseType,
            codeChallenge: params.codeChallenge,
            codeChallengeMethod: params.codeChallengeMethod,
            state: params.state,
            errorMessage,
        });
        let redirectOrigin = '';
        try {
            redirectOrigin = ` ${new URL(params.redirectUri).origin}`;
        }
        catch { }
        res.writeHead(status, {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${redirectOrigin}`,
            'x-frame-options': 'DENY',
            'referrer-policy': 'no-referrer',
            'cache-control': 'no-store',
        });
        res.end(html);
    };
    const handleRegister = async (req, res) => {
        const corsOrigin = matchCorsOrigin(req);
        if (req.method === 'OPTIONS') {
            writeCorsOptions(res, corsOrigin);
            return;
        }
        if (req.method !== 'POST') {
            writeOAuthJson(res, 405, { error: 'invalid_request', error_description: 'Method not allowed' }, {}, corsOrigin);
            return;
        }
        let raw;
        try {
            raw = await readBodyWithLimit(req, OAUTH_MAX_BODY);
        }
        catch (err) {
            if (err?.message === 'PAYLOAD_TOO_LARGE') {
                writeOAuthJson(res, 413, { error: 'invalid_client_metadata', error_description: 'Payload too large' }, {}, corsOrigin);
                return;
            }
            throw err;
        }
        let body;
        try {
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                writeOAuthJson(res, 400, { error: 'invalid_client_metadata', error_description: 'JSON object required' }, {}, corsOrigin);
                return;
            }
            body = parsed;
        }
        catch {
            writeOAuthJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Invalid JSON body' }, {}, corsOrigin);
            return;
        }
        const rawUris = body.redirect_uris;
        if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 20 || !rawUris.every((u) => isValidRedirectUri(u))) {
            writeOAuthJson(res, 400, {
                error: 'invalid_redirect_uri',
                error_description: 'redirect_uris must be a non-empty array of https:// or loopback http:// URIs without fragments',
            }, {}, corsOrigin);
            return;
        }
        const redirectUris = Array.from(new Set(rawUris));
        const rawAuthMethod = body.token_endpoint_auth_method ?? 'none';
        if (rawAuthMethod !== 'none' && rawAuthMethod !== 'client_secret_post' && rawAuthMethod !== 'client_secret_basic') {
            writeOAuthJson(res, 400, {
                error: 'invalid_client_metadata',
                error_description: 'Unsupported token_endpoint_auth_method',
            }, {}, corsOrigin);
            return;
        }
        const authMethod = rawAuthMethod;
        const clientName = typeof body.client_name === 'string' && body.client_name.trim()
            ? body.client_name.trim().slice(0, 120)
            : undefined;
        const now = Date.now();
        pruneExpiredCodes(now);
        const nextState = cloneState();
        nextState.tokens = nextState.tokens.filter((t) => t.refresh_expires_at > now || t.access_expires_at > now);
        if (nextState.clients.length >= OAUTH_MAX_CLIENTS) {
            const inactive = nextState.clients
                .map((c, idx) => ({ c, idx }))
                .filter(({ c }) => !isClientActiveIn(nextState, c.client_id, now))
                .sort((a, b) => a.c.created_at - b.c.created_at || a.idx - b.idx);
            const needed = nextState.clients.length - OAUTH_MAX_CLIENTS + 1;
            if (inactive.length < needed) {
                writeOAuthJson(res, 429, {
                    error: 'too_many_clients',
                    error_description: 'Active client limit reached',
                }, {}, corsOrigin);
                return;
            }
            const evictIds = new Set(inactive.slice(0, needed).map(({ c }) => c.client_id));
            nextState.clients = nextState.clients.filter((c) => !evictIds.has(c.client_id));
        }
        const clientId = `cid_${randomBytes(16).toString('hex')}`;
        const issuedAt = Math.floor(now / 1000);
        const clientSecret = authMethod === 'none' ? undefined : randomBytes(32).toString('hex');
        const record = {
            client_id: clientId,
            ...(clientName ? { client_name: clientName } : {}),
            redirect_uris: redirectUris,
            token_endpoint_auth_method: authMethod,
            ...(clientSecret ? { client_secret_hash: sha256Hex(clientSecret) } : {}),
            created_at: now,
        };
        nextState.clients.push(record);
        persistState(nextState);
        logger.log({ event: 'oauth_register', client_id: clientId, auth_method: authMethod });
        writeOAuthJson(res, 201, {
            client_id: clientId,
            client_id_issued_at: issuedAt,
            ...(clientName ? { client_name: clientName } : {}),
            redirect_uris: redirectUris,
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: authMethod,
            ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        }, {}, corsOrigin);
    };
    const handleAuthorize = async (req, res, parsedUrl) => {
        if (req.method === 'OPTIONS') {
            writeCorsOptions(res, matchCorsOrigin(req));
            return;
        }
        if (req.method !== 'GET' && req.method !== 'POST') {
            res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
            res.end('Method not allowed');
            return;
        }
        let params;
        if (req.method === 'GET') {
            params = parsedUrl.searchParams;
        }
        else {
            let raw;
            try {
                raw = await readBodyWithLimit(req, OAUTH_MAX_BODY);
            }
            catch (err) {
                if (err?.message === 'PAYLOAD_TOO_LARGE') {
                    res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
                    res.end('Request too large');
                    return;
                }
                throw err;
            }
            params = new URLSearchParams(raw);
        }
        const clientId = (params.get('client_id') ?? '').trim();
        const redirectUri = (params.get('redirect_uri') ?? '').trim();
        const client = clientId ? findClient(clientId) : undefined;
        if (!client || !redirectUri || !client.redirect_uris.includes(redirectUri)) {
            res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
            res.end('Invalid client_id or redirect_uri');
            return;
        }
        const responseType = (params.get('response_type') ?? '').trim();
        const codeChallenge = (params.get('code_challenge') ?? '').trim();
        const codeChallengeMethod = (params.get('code_challenge_method') ?? '').trim();
        const stateParam = params.get('state') ?? '';
        const requestedResources = params.getAll('resource').map((r) => r.trim()).filter(Boolean);
        const rawScope = params.get('scope') ?? '';
        if (responseType !== 'code' || codeChallengeMethod !== 'S256' || !CODE_CHALLENGE_S256_RE.test(codeChallenge)) {
            writeOAuthRedirect(res, redirectUri, {
                error: 'invalid_request',
                iss: issuer,
                state: stateParam || undefined,
            });
            return;
        }
        if (requestedResources.some((r) => r !== resource)) {
            writeOAuthRedirect(res, redirectUri, {
                error: 'invalid_target',
                iss: issuer,
                state: stateParam || undefined,
            });
            return;
        }
        const scope = validateScopeString(rawScope, OAUTH_SUPPORTED_SCOPES, 'mcp');
        if (scope === null) {
            writeOAuthRedirect(res, redirectUri, {
                error: 'invalid_scope',
                iss: issuer,
                state: stateParam || undefined,
            });
            return;
        }
        const consentParams = {
            redirectUri,
            responseType,
            codeChallenge,
            codeChallengeMethod,
            scope,
            state: stateParam,
            resource,
        };
        if (req.method === 'GET') {
            sendConsent(res, 200, client, consentParams);
            return;
        }
        const decision = (params.get('decision') ?? '').trim();
        if (decision === 'deny') {
            logger.log({ event: 'oauth_authorize_denied', client_id: client.client_id });
            writeOAuthRedirect(res, redirectUri, {
                error: 'access_denied',
                iss: issuer,
                state: stateParam || undefined,
            });
            return;
        }
        const now = Date.now();
        while (failureTimes.length > 0 && now - failureTimes[0] > OAUTH_FAIL_WINDOW_MS) {
            failureTimes.shift();
        }
        if (failureTimes.length >= OAUTH_MAX_FAILURES) {
            res.writeHead(429, {
                'content-type': 'text/plain; charset=utf-8',
                'retry-after': String(Math.ceil(OAUTH_FAIL_WINDOW_MS / 1000)),
                'cache-control': 'no-store',
            });
            res.end('Too Many Requests');
            return;
        }
        const suppliedSecret = params.get('secret') ?? '';
        if (!suppliedSecret || !equalSecret(suppliedSecret, config.secret)) {
            failureTimes.push(now);
            logger.warn({ event: 'oauth_authorize_failed', client_id: client.client_id });
            sendConsent(res, 403, client, consentParams, 'Invalid server secret.');
            return;
        }
        pruneAuthCodes(now);
        const code = randomBytes(32).toString('base64url');
        authCodes.set(code, {
            client_id: client.client_id,
            redirect_uri: redirectUri,
            code_challenge: codeChallenge,
            scope,
            resource,
            expires_at: now + OAUTH_CODE_TTL_MS,
        });
        logger.log({ event: 'oauth_authorize_approved', client_id: client.client_id });
        writeOAuthRedirect(res, redirectUri, {
            code,
            iss: issuer,
            state: stateParam || undefined,
        });
    };
    const handleToken = async (req, res) => {
        const corsOrigin = matchCorsOrigin(req);
        if (req.method === 'OPTIONS') {
            writeCorsOptions(res, corsOrigin);
            return;
        }
        if (req.method !== 'POST') {
            writeOAuthJson(res, 405, { error: 'invalid_request', error_description: 'Method not allowed' }, {}, corsOrigin);
            return;
        }
        let raw;
        try {
            raw = await readBodyWithLimit(req, OAUTH_MAX_BODY);
        }
        catch (err) {
            if (err?.message === 'PAYLOAD_TOO_LARGE') {
                writeOAuthJson(res, 413, { error: 'invalid_request', error_description: 'Payload too large' }, {}, corsOrigin);
                return;
            }
            throw err;
        }
        const ct = String(req.headers['content-type'] ?? '').toLowerCase();
        const fields = {};
        const requestedResources = [];
        if (ct.includes('application/json')) {
            try {
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    writeOAuthJson(res, 400, { error: 'invalid_request', error_description: 'Invalid JSON body' }, {}, corsOrigin);
                    return;
                }
                const obj = parsed;
                for (const [k, v] of Object.entries(obj)) {
                    if (typeof v === 'string')
                        fields[k] = v;
                }
                if (typeof obj.resource === 'string' && obj.resource.trim()) {
                    requestedResources.push(obj.resource.trim());
                }
                else if (Array.isArray(obj.resource)) {
                    for (const item of obj.resource) {
                        if (typeof item === 'string' && item.trim())
                            requestedResources.push(item.trim());
                    }
                }
            }
            catch {
                writeOAuthJson(res, 400, { error: 'invalid_request', error_description: 'Invalid JSON body' }, {}, corsOrigin);
                return;
            }
        }
        else {
            const sp = new URLSearchParams(raw);
            for (const [k, v] of sp.entries())
                fields[k] = v;
            for (const r of sp.getAll('resource')) {
                if (r.trim())
                    requestedResources.push(r.trim());
            }
        }
        const authHeader = String(req.headers.authorization ?? '');
        let basicClientId;
        let basicClientSecret;
        let usedBasic = false;
        if (/^Basic\s+/i.test(authHeader)) {
            usedBasic = true;
            const decoded = Buffer.from(authHeader.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8');
            const sep = decoded.indexOf(':');
            if (sep < 0) {
                writeOAuthJson(res, 401, { error: 'invalid_client', error_description: 'Malformed Basic credentials' }, { 'www-authenticate': 'Basic' }, corsOrigin);
                return;
            }
            basicClientId = decodeFormComponent(decoded.slice(0, sep));
            basicClientSecret = decodeFormComponent(decoded.slice(sep + 1));
        }
        const bodyClientId = fields.client_id?.trim() || undefined;
        const bodyClientSecret = fields.client_secret || undefined;
        if (basicClientId && bodyClientId && basicClientId !== bodyClientId) {
            writeOAuthJson(res, 401, { error: 'invalid_client', error_description: 'Mismatched client_id' }, {}, corsOrigin);
            return;
        }
        const clientId = basicClientId ?? bodyClientId;
        const client = clientId ? findClient(clientId) : undefined;
        if (!client) {
            writeOAuthJson(res, 401, { error: 'invalid_client', error_description: 'Unknown client_id' }, usedBasic ? { 'www-authenticate': 'Basic' } : {}, corsOrigin);
            return;
        }
        if (client.token_endpoint_auth_method === 'client_secret_basic') {
            if (!usedBasic || !basicClientSecret || !client.client_secret_hash || !equalSecret(sha256Hex(basicClientSecret), client.client_secret_hash)) {
                writeOAuthJson(res, 401, { error: 'invalid_client', error_description: 'Invalid client credentials' }, { 'www-authenticate': 'Basic' }, corsOrigin);
                return;
            }
        }
        else if (client.token_endpoint_auth_method === 'client_secret_post') {
            if (!bodyClientSecret || !client.client_secret_hash || !equalSecret(sha256Hex(bodyClientSecret), client.client_secret_hash)) {
                writeOAuthJson(res, 401, { error: 'invalid_client', error_description: 'Invalid client credentials' }, {}, corsOrigin);
                return;
            }
        }
        const grantType = fields.grant_type ?? '';
        const hasInvalidResource = requestedResources.some((r) => r !== resource);
        const now = Date.now();
        if (grantType === 'authorization_code') {
            if (hasInvalidResource) {
                writeOAuthJson(res, 400, { error: 'invalid_target', error_description: 'Resource parameter does not match this server' }, {}, corsOrigin);
                return;
            }
            const code = fields.code ?? '';
            const redirectUri = fields.redirect_uri ?? '';
            const codeVerifier = fields.code_verifier ?? '';
            if (!code || !codeVerifier) {
                writeOAuthJson(res, 400, { error: 'invalid_request', error_description: 'code and code_verifier are required' }, {}, corsOrigin);
                return;
            }
            const entry = authCodes.get(code);
            authCodes.delete(code);
            if (!entry || entry.expires_at <= now) {
                writeOAuthJson(res, 400, { error: 'invalid_grant', error_description: 'Authorization code is invalid or expired' }, {}, corsOrigin);
                return;
            }
            if (entry.client_id !== client.client_id || entry.redirect_uri !== redirectUri || entry.resource !== resource) {
                writeOAuthJson(res, 400, { error: 'invalid_grant', error_description: 'Client or redirect_uri mismatch' }, {}, corsOrigin);
                return;
            }
            if (!CODE_VERIFIER_RE.test(codeVerifier) || !equalSecret(sha256Base64Url(codeVerifier), entry.code_challenge)) {
                writeOAuthJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' }, {}, corsOrigin);
                return;
            }
            const accessToken = randomBytes(32).toString('base64url');
            const refreshToken = randomBytes(32).toString('base64url');
            const familyId = `fam_${randomBytes(12).toString('hex')}`;
            const nextState = cloneState();
            nextState.tokens.push({
                client_id: client.client_id,
                issuer,
                resource,
                scope: entry.scope,
                family_id: familyId,
                access_hash: sha256Hex(accessToken),
                access_expires_at: now + OAUTH_ACCESS_TTL_SEC * 1000,
                refresh_hash: sha256Hex(refreshToken),
                refresh_expires_at: now + OAUTH_REFRESH_TTL_MS,
                created_at: now,
            });
            persistState(nextState);
            logger.log({ event: 'oauth_token_issued', grant_type: 'authorization_code', client_id: client.client_id });
            writeOAuthJson(res, 200, {
                access_token: accessToken,
                token_type: 'Bearer',
                expires_in: OAUTH_ACCESS_TTL_SEC,
                refresh_token: refreshToken,
                scope: entry.scope,
            }, {}, corsOrigin);
            return;
        }
        if (grantType === 'refresh_token') {
            if (hasInvalidResource) {
                writeOAuthJson(res, 400, { error: 'invalid_target', error_description: 'Resource parameter does not match this server' }, {}, corsOrigin);
                return;
            }
            const refreshToken = fields.refresh_token ?? '';
            if (!refreshToken) {
                writeOAuthJson(res, 400, { error: 'invalid_request', error_description: 'refresh_token is required' }, {}, corsOrigin);
                return;
            }
            const refreshHash = sha256Hex(refreshToken);
            const idx = state.tokens.findIndex((rec) => rec.client_id === client.client_id &&
                rec.issuer === issuer &&
                rec.resource === resource &&
                rec.refresh_expires_at > now &&
                equalSecret(refreshHash, rec.refresh_hash));
            if (idx < 0) {
                const reused = usedRefreshHashes.get(refreshHash);
                if (reused && reused.client_id === client.client_id && reused.expires_at > now) {
                    const nextState = cloneState();
                    let revoked = 0;
                    for (const rec of nextState.tokens) {
                        if (rec.client_id === client.client_id && rec.family_id === reused.family_id && rec.refresh_expires_at > 0) {
                            rec.refresh_expires_at = 0;
                            rec.refresh_hash = sha256Hex(randomBytes(32).toString('hex'));
                            revoked += 1;
                        }
                    }
                    if (revoked > 0) {
                        persistState(nextState);
                    }
                    logger.warn({ event: 'oauth_refresh_reuse_detected', client_id: client.client_id, revoked });
                }
                writeOAuthJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired refresh_token' }, {}, corsOrigin);
                return;
            }
            const existing = state.tokens[idx];
            const grantedScopes = new Set(existing.scope.split(/\s+/).filter((s) => s && OAUTH_SUPPORTED_SCOPES.has(s)));
            const nextScope = validateScopeString(fields.scope ?? '', grantedScopes, existing.scope);
            if (nextScope === null) {
                writeOAuthJson(res, 400, { error: 'invalid_scope', error_description: 'Requested scope is not supported or exceeds granted scope' }, {}, corsOrigin);
                return;
            }
            const familyId = existing.family_id ?? `fam_${randomBytes(12).toString('hex')}`;
            rememberUsedRefresh(existing.refresh_hash, {
                family_id: familyId,
                client_id: existing.client_id,
                expires_at: existing.refresh_expires_at,
            }, now);
            const nextState = cloneState();
            nextState.tokens.splice(idx, 1);
            const nextAccess = randomBytes(32).toString('base64url');
            const nextRefresh = randomBytes(32).toString('base64url');
            nextState.tokens.push({
                client_id: client.client_id,
                issuer,
                resource,
                scope: nextScope,
                family_id: familyId,
                access_hash: sha256Hex(nextAccess),
                access_expires_at: now + OAUTH_ACCESS_TTL_SEC * 1000,
                refresh_hash: sha256Hex(nextRefresh),
                refresh_expires_at: now + OAUTH_REFRESH_TTL_MS,
                created_at: now,
            });
            persistState(nextState);
            logger.log({ event: 'oauth_token_issued', grant_type: 'refresh_token', client_id: client.client_id });
            writeOAuthJson(res, 200, {
                access_token: nextAccess,
                token_type: 'Bearer',
                expires_in: OAUTH_ACCESS_TTL_SEC,
                refresh_token: nextRefresh,
                scope: nextScope,
            }, {}, corsOrigin);
            return;
        }
        writeOAuthJson(res, 400, { error: 'unsupported_grant_type', error_description: 'Unsupported grant_type' }, {}, corsOrigin);
    };
    const handleRequest = async (req, res, parsedUrl) => {
        const rawPathname = parsedUrl.pathname;
        const normPath = rawPathname.length > 1 ? rawPathname.replace(/\/+$/, '') : rawPathname;
        if (protectedResourcePaths.has(normPath)) {
            if (req.method === 'OPTIONS') {
                writeCorsOptions(res, '*');
                return true;
            }
            if (req.method !== 'GET') {
                writeOAuthJson(res, 405, { error: 'invalid_request', error_description: 'Method not allowed' }, {}, '*');
                return true;
            }
            writeOAuthJson(res, 200, {
                resource,
                authorization_servers: [issuer],
                bearer_methods_supported: ['header'],
                scopes_supported: ['mcp'],
            }, {}, '*');
            return true;
        }
        if (authServerMetadataPaths.has(normPath)) {
            if (req.method === 'OPTIONS') {
                writeCorsOptions(res, '*');
                return true;
            }
            if (req.method !== 'GET') {
                writeOAuthJson(res, 405, { error: 'invalid_request', error_description: 'Method not allowed' }, {}, '*');
                return true;
            }
            writeOAuthJson(res, 200, {
                issuer,
                authorization_endpoint: `${issuer}/oauth/authorize`,
                token_endpoint: `${issuer}/oauth/token`,
                registration_endpoint: `${issuer}/oauth/register`,
                response_types_supported: ['code'],
                grant_types_supported: ['authorization_code', 'refresh_token'],
                code_challenge_methods_supported: ['S256'],
                token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
                scopes_supported: ['mcp'],
                authorization_response_iss_parameter_supported: true,
            }, {}, '*');
            return true;
        }
        if (registerPaths.has(normPath)) {
            await handleRegister(req, res);
            return true;
        }
        if (authorizePaths.has(normPath)) {
            await handleAuthorize(req, res, parsedUrl);
            return true;
        }
        if (tokenPaths.has(normPath)) {
            await handleToken(req, res);
            return true;
        }
        return false;
    };
    return {
        issuer,
        issuerOrigin,
        issuerPath,
        verifyAccessToken,
        handleRequest,
        releaseLock,
    };
}
export async function startHttp(opts) {
    const { core, config, inflight, logger, slots, onDone, requestMeta } = opts;
    if (config.oauthIssuer !== undefined) {
        if (config.noAuth) {
            throw new Error('--no-auth cannot be combined with ASIDE_COCKPIT_OAUTH_ISSUER');
        }
        if (config.secret.length < 32) {
            throw new Error('ASIDE_COCKPIT_SECRET (>= 32 chars) is required when ASIDE_COCKPIT_OAUTH_ISSUER is set');
        }
        if (!isValidOAuthIssuer(config.oauthIssuer)) {
            throw new Error('ASIDE_COCKPIT_OAUTH_ISSUER must be a valid https:// URL (or http:// on loopback only)');
        }
    }
    if (config.noAuth && !isLoopbackBind(config.bind)) {
        throw new Error('--no-auth cannot be combined with a non-loopback bind address');
    }
    if (!config.noAuth && config.secret.length < 32) {
        throw new Error('ASIDE_COCKPIT_SECRET (>= 32 chars) is required for HTTP unless --no-auth is passed');
    }
    const oauth = config.oauthIssuer ? createOAuthController(config, logger) : undefined;
    const enabledTools = listTools(slots?.tools, config.allowedTools);
    const maxInflight = opts.maxInflight ?? 16;
    const mcpHandler = createMcpHandler(() => createServer({ core, config, logger, slots }), {
        responseMode: 'auto',
        maxRequestBodySize: MAX_BODY,
        onerror: (err) => {
            logger.log({ event: 'mcp_error', error: sanitizeRejectionError(String(err?.message ?? err)) });
        },
    });
    const wrappedMcpHandler = {
        fetch: async (req) => {
            const extraMeta = requestMeta?.((k) => req.headers.get(k) ?? undefined) ?? {};
            let rpcMeta = {};
            if (req.method === 'POST') {
                try {
                    rpcMeta = extractRpcMeta(await req.clone().json());
                }
                catch { }
            }
            if (rpcMeta.method === 'notifications/cancelled') {
                logger.log({
                    event: 'rpc_cancelled',
                    requestId: rpcMeta.cancelTargetId ?? null,
                    reason: rpcMeta.cancelReason ?? null,
                    ...extraMeta,
                });
            }
            else if (rpcMeta.method) {
                logger.log({
                    event: 'rpc_request',
                    method: rpcMeta.method,
                    ...(rpcMeta.requestId !== undefined ? { requestId: rpcMeta.requestId } : {}),
                    ...(rpcMeta.tool !== undefined ? { tool: rpcMeta.tool } : {}),
                    ...(rpcMeta.argKeys ? { argKeys: rpcMeta.argKeys } : {}),
                    ...(rpcMeta.clientInfo ? { clientInfo: rpcMeta.clientInfo } : {}),
                    ...(rpcMeta.capabilities ? { capabilities: rpcMeta.capabilities } : {}),
                    ...extraMeta,
                });
            }
            const res = await mcpHandler.fetch(req);
            if (rpcMeta.method !== 'tools/call')
                return res;
            let loggedRejection = false;
            const logRejection = (msg) => {
                if (loggedRejection)
                    return true;
                const rejected = inspectToolRejection(msg);
                if (!rejected)
                    return false;
                loggedRejection = true;
                logger.log({
                    event: 'tool_rejected',
                    tool: rpcMeta.tool ?? null,
                    argKeys: rpcMeta.argKeys ?? [],
                    code: rejected.code,
                    error: rejected.error,
                    ...extraMeta,
                });
                return true;
            };
            const ct = (res.headers.get('content-type') ?? '').toLowerCase();
            if (ct.includes('application/json')) {
                try {
                    const text = await res.clone().text();
                    logRejection(JSON.parse(text));
                }
                catch { }
                return res;
            }
            if (ct.includes('text/event-stream') && res.body) {
                const [clientStream, inspectStream] = res.body.tee();
                void inspectSseRejection(inspectStream, logRejection, req.signal);
                const headers = new Headers(res.headers);
                headers.delete('content-length');
                return new Response(clientStream, {
                    status: res.status,
                    statusText: res.statusText,
                    headers,
                });
            }
            return res;
        },
    };
    const nodeHandler = toNodeHandler(wrappedMcpHandler, {
        maxRequestBodySize: MAX_BODY,
        onerror: (err) => {
            logger.log({ event: 'node_handler_error', error: sanitizeRejectionError(String(err?.message ?? err)) });
        },
    });
    let inflightHttp = 0;
    let stopWatcher;
    if (opts.watch !== false) {
        let busy = false;
        const tick = async () => {
            if (busy)
                return;
            busy = true;
            try {
                if (onDone) {
                    if (inflight.hasWork())
                        await core.sweep(onDone);
                }
                else {
                    core.pruneStale();
                }
            }
            catch (err) {
                logger.log({ event: 'watcher_error', error: sanitizeRejectionError(String(err?.message ?? err)) });
            }
            finally {
                busy = false;
            }
        };
        const timer = setInterval(() => { void tick(); }, opts.watchMs ?? config.watchMs);
        timer.unref?.();
        stopWatcher = () => clearInterval(timer);
    }
    const server = createHttpServer(async (req, res) => {
        const started = performance.now();
        const extraMeta = requestMeta?.((k) => {
            const val = req.headers[k.toLowerCase()];
            return typeof val === 'string' ? val : undefined;
        }) ?? {};
        const recordHttp = () => {
            logger.log({
                event: 'http_request',
                method: req.method ?? 'UNKNOWN',
                status: res.statusCode,
                ms: Math.round(performance.now() - started),
                ...(req.headers['mcp-protocol-version'] ? { proto: req.headers['mcp-protocol-version'] } : {}),
                ...extraMeta,
            });
        };
        try {
            const host = hostOnly(String(req.headers.host ?? ''));
            if (config.allowedHosts.length === 0 || !config.allowedHosts.includes(host)) {
                reject(res, 403, 'Forbidden host');
                return;
            }
            const rawPath = (req.url ?? '/').split(/[?#]/, 1)[0];
            if (rawPath.includes('\\') ||
                rawPath.split('/').some((seg) => {
                    const low = seg.toLowerCase();
                    return low === '..' || low === '%2e%2e' || low === '.%2e' || low === '%2e.';
                })) {
                reject(res, 404, 'Not found');
                return;
            }
            const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
            const path = parsedUrl.pathname;
            if (req.method === 'GET' && path === '/health') {
                if (req.headers['tailscale-funnel-request'] !== undefined || req.headers['x-forwarded-for'] !== undefined) {
                    reject(res, 404, 'Not found');
                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    ok: true,
                    name: 'aside-cockpit',
                    version: VERSION,
                    permission: config.permission,
                    oauth: Boolean(oauth),
                    ...(slots?.events ? { events: true } : {}),
                    tools: enabledTools,
                }));
                return;
            }
            if (oauth && await oauth.handleRequest(req, res, parsedUrl)) {
                return;
            }
            const authRequired = !config.noAuth;
            const validPaths = config.mcpPath === '/'
                ? ['/']
                : [config.mcpPath, `${config.mcpPath}/`];
            if (oauth && oauth.issuerPath) {
                if (config.mcpPath === '/') {
                    validPaths.push(oauth.issuerPath, `${oauth.issuerPath}/`);
                }
                else {
                    validPaths.push(`${oauth.issuerPath}${config.mcpPath}`, `${oauth.issuerPath}${config.mcpPath}/`);
                }
            }
            if (!validPaths.some((p) => equalSecret(path, p))) {
                reject(res, 404, 'Not found');
                return;
            }
            const rawOrigin = req.headers.origin;
            const matchedOrigin = rawOrigin !== undefined
                ? resolveAllowedOrigin(rawOrigin, config.allowedHosts, oauth?.issuerOrigin)
                : null;
            if (oauth && req.method === 'OPTIONS') {
                writeCorsOptions(res, matchedOrigin);
                return;
            }
            if (rawOrigin !== undefined && !matchedOrigin) {
                reject(res, 403, 'Forbidden origin');
                return;
            }
            if (authRequired) {
                const auth = String(req.headers.authorization ?? '');
                const bearerMatch = /^Bearer (.+)$/i.exec(auth);
                const token = bearerMatch?.[1] ?? '';
                const authorized = Boolean(token) && (equalSecret(token, config.secret) ||
                    Boolean(oauth?.verifyAccessToken(token)));
                if (!authorized) {
                    if (oauth) {
                        res.writeHead(401, {
                            'content-type': 'application/json',
                            'www-authenticate': `Bearer resource_metadata="${oauth.issuer}/.well-known/oauth-protected-resource"`,
                            'access-control-expose-headers': 'WWW-Authenticate',
                            ...(matchedOrigin ? { 'access-control-allow-origin': matchedOrigin, vary: 'Origin' } : {}),
                        });
                        res.end(JSON.stringify({ error: 'Unauthorized' }));
                    }
                    else {
                        reject(res, 401, 'Unauthorized');
                    }
                    return;
                }
            }
            if (req.method === 'DELETE') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end('{}');
                return;
            }
            if (req.method !== 'POST') {
                reject(res, 405, 'Method not allowed');
                return;
            }
            const len = Number(req.headers['content-length'] ?? 0);
            if (Number.isFinite(len) && len > MAX_BODY) {
                reject(res, 413, 'Request too large');
                return;
            }
            if (inflightHttp >= maxInflight) {
                reject(res, 503, 'Server busy');
                return;
            }
            inflightHttp++;
            res.once('close', () => { inflightHttp--; });
            req.url = '/mcp';
            await nodeHandler(req, res);
        }
        catch {
            if (!res.headersSent)
                reject(res, 500, 'Internal error');
        }
        finally {
            recordHttp();
        }
    });
    return new Promise((resolveStart, rejectStart) => {
        server.once('error', (err) => {
            oauth?.releaseLock();
            rejectStart(err);
        });
        server.listen(config.port, config.bind, () => {
            const addr = server.address();
            const actualPort = addr && typeof addr === 'object' ? addr.port : config.port;
            logger.log({
                event: 'startup',
                transport: 'http',
                bind: config.bind,
                port: actualPort,
                permission: config.permission,
                tools: enabledTools.length,
            });
            resolveStart({
                port: actualPort,
                close: () => new Promise((resolveClose) => {
                    stopWatcher?.();
                    server.close(() => {
                        oauth?.releaseLock();
                        resolveClose();
                    });
                }),
            });
        });
    });
}
