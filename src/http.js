import { timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { extractRpcMeta } from './log.js';
import { createServer, listTools, VERSION } from './server.js';
const MAX_BODY = 256 * 1024;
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
export function startHttp(opts) {
    const { core, config, inflight, logger, slots, onDone, requestMeta } = opts;
    const maxInflight = opts.maxInflight ?? 16;
    const mcpHandler = createMcpHandler(() => createServer({ core, config, logger, slots }), {
        responseMode: 'json',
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
                    ...(rpcMeta.clientInfo ? { clientInfo: rpcMeta.clientInfo } : {}),
                    ...(rpcMeta.capabilities ? { capabilities: rpcMeta.capabilities } : {}),
                    ...extraMeta,
                });
            }
            return mcpHandler.fetch(req);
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
            const validPaths = config.secret
                ? ['/mcp', '/mcp/', `/${config.secret}/mcp`, `/${config.secret}/mcp/`]
                : ['/mcp', '/mcp/'];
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
