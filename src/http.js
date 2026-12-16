import { timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { isLoopbackBind } from './config.js';
import { extractRpcMeta } from './log.js';
import { createServer, listTools, VERSION } from './server.js';
const MAX_BODY = 256 * 1024;
const SSE_INSPECT_LIMIT = 4096;
function sanitizeRejectionError(raw) {
    return raw
        .replace(/(received\s+)"[^"]*"/gi, '$1"[REDACTED]"')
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
function reject(res, status, message) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: message }));
}
export async function startHttp(opts) {
    const { core, config, inflight, logger, slots, onDone, requestMeta } = opts;
    if (config.noAuth && !isLoopbackBind(config.bind)) {
        throw new Error('--no-auth cannot be combined with a non-loopback bind address');
    }
    const maxInflight = opts.maxInflight ?? 16;
    const mcpHandler = createMcpHandler(() => createServer({ core, config, logger, slots }), {
        responseMode: 'auto',
        maxRequestBodySize: MAX_BODY,
        onerror: (err) => {
            logger.log({ event: 'mcp_error', error: String(err?.message ?? err).slice(0, 200) });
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
            logger.log({ event: 'node_handler_error', error: String(err?.message ?? err).slice(0, 200) });
        },
    });
    let inflightHttp = 0;
    let stopWatcher;
    if (onDone && opts.watch !== false) {
        let busy = false;
        const tick = async () => {
            if (busy || !inflight.hasWork())
                return;
            busy = true;
            try {
                await core.sweep(onDone);
            }
            catch (err) {
                logger.log({ event: 'watcher_error', error: String(err?.message ?? err).slice(0, 200) });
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
            if (config.allowedHosts.length > 0 && !config.allowedHosts.includes(host)) {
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
            const path = new URL(req.url ?? '/', 'http://localhost').pathname;
            if (req.method === 'GET' && path === '/health') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    ok: true,
                    name: 'aside-cockpit',
                    version: VERSION,
                    permission: config.permission,
                    tools: listTools(slots?.tools),
                }));
                return;
            }
            const authRequired = !config.noAuth && config.secret.length > 0;
            const validPaths = config.mcpPath === '/'
                ? ['/']
                : [config.mcpPath, `${config.mcpPath}/`];
            if (!validPaths.some((p) => equalSecret(path, p))) {
                reject(res, 404, 'Not found');
                return;
            }
            if (authRequired) {
                const auth = String(req.headers.authorization ?? '');
                if (!equalSecret(auth, `Bearer ${config.secret}`)) {
                    reject(res, 401, 'Unauthorized');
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
        server.once('error', rejectStart);
        server.listen(config.port, config.bind, () => {
            const addr = server.address();
            const actualPort = addr && typeof addr === 'object' ? addr.port : config.port;
            logger.log({
                event: 'startup',
                transport: 'http',
                bind: config.bind,
                port: actualPort,
                permission: config.permission,
                tools: listTools(slots?.tools).length,
            });
            resolveStart({
                port: actualPort,
                close: () => new Promise((resolveClose) => {
                    stopWatcher?.();
                    server.close(() => resolveClose());
                }),
            });
        });
    });
}
