import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { DEFAULT_TIMEOUT_SEC, HARD_MAX_TIMEOUT_SEC } from './config.js';
export { z };
export const VERSION = '0.1.6';
export const TOOL_NAMES = [
    'exec',
    'browser_profiles',
    'session_list',
    'session_inspect',
    'session_stop',
    'memory_search',
    'memory_read',
    'history_search',
    'history_read',
];
export const INSTRUCTIONS = '';
export const TOOL_EXAMPLES = {
    exec: '{"prompt":"..."}',
    browser_profiles: '{}',
    session_list: '{}',
    session_inspect: '{"session_id":"..."}',
    session_stop: '{"session_id":"..."}',
    memory_search: '{"queries":["..."]}',
    memory_read: '{"path":"..."}',
    history_search: '{"queries":["..."]}',
    history_read: '{"ids":["..."]}',
};
export const TOOL_DESCRIPTIONS = {
    exec: 'Run an Aside agent task (browser or local tools) from a goal prompt. Returns a session_id; pass it back to continue. Long runs return status=running with session_id; pass steer=true to interrupt a running session (default queues).',
    browser_profiles: 'List browser profiles on the configured host; pass a profile_id to exec to select one.',
    session_list: 'List running and recent Aside sessions ordered by last activity.',
    session_inspect: 'Inspect a session\'s status, latest output (paged when large), and queue counts.',
    session_stop: 'Stop a running Aside session.',
    memory_search: 'Semantically search the Aside browser user\'s memory: Markdown notes about the user, people, projects, sites, and past browsing. Multiple queries are OR-ed together. Returns snippets with file paths; pass a path to memory_read for the full note.',
    memory_read: 'Read one memory note in full. Pass a path from memory_search.',
    history_search: 'Recall what the user saw and did across browser tabs and desktop apps, alongside browsing history. Omit queries for a timeline of recent activity. Results cite source ids; pass them to history_read for details. Works only while the user has Context Awareness on in Aside.',
    history_read: 'Read captured activity and summaries by id, with optional passage matching.',
};
export function defineTool(tool) {
    return tool;
}
const RO_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
};
const EXEC_ANNOTATIONS = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
};
const WRITE_IDEMPOTENT = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
};
function toMcpResult(res) {
    if (res.ok) {
        return {
            content: [{ type: 'text', text: JSON.stringify(res.data) }],
        };
    }
    const errPayload = {
        error: res.error,
        message: res.message,
        ...(res.hint ? { hint: res.hint } : {}),
        ...(res.data !== undefined ? { data: res.data } : {}),
    };
    return {
        content: [{ type: 'text', text: JSON.stringify(errPayload) }],
        isError: true,
    };
}
export function listTools(extra) {
    return [...TOOL_NAMES, ...(extra?.map((t) => t.name) ?? [])];
}
export function composeInstructions(extra) {
    const trimmed = extra?.trim();
    return trimmed || undefined;
}
function withValidationExample(schema, example) {
    if (!schema || typeof schema !== 'object')
        return schema;
    const std = schema['~standard'];
    if (!std || typeof std.validate !== 'function')
        return schema;
    const appendExample = (res) => {
        if (res && typeof res === 'object' && 'issues' in res) {
            const issues = res.issues;
            if (Array.isArray(issues) && issues.length > 0) {
                return {
                    ...res,
                    issues: [...issues, { message: `Example: ${example}` }],
                };
            }
        }
        return res;
    };
    const wrappedStd = {
        ...std,
        validate(value) {
            const out = std.validate(value);
            if (out && typeof out.then === 'function') {
                return out.then(appendExample);
            }
            return appendExample(out);
        },
    };
    return new Proxy(schema, {
        get(target, prop) {
            if (prop === '~standard')
                return wrappedStd;
            const val = Reflect.get(target, prop, target);
            return typeof val === 'function' ? val.bind(target) : val;
        },
    });
}
export function createServer(deps) {
    const { core, logger, slots } = deps;
    const instructions = composeInstructions(slots?.instructions);
    const server = new McpServer({ name: 'aside-cockpit', version: VERSION }, {
        capabilities: {
            tools: { listChanged: false },
        },
        ...(instructions !== undefined ? { instructions } : {}),
    });
    const registered = new Set();
    const register = (name, spec, fn) => {
        if (registered.has(name))
            throw new Error(`duplicate tool name: ${name}`);
        registered.add(name);
        const example = TOOL_EXAMPLES[name];
        const finalSpec = example && spec.inputSchema
            ? { ...spec, inputSchema: withValidationExample(spec.inputSchema, example) }
            : spec;
        server.registerTool(name, finalSpec, (async (args, ctx) => {
            const started = performance.now();
            try {
                const res = await fn(args, ctx);
                const ms = Math.round(performance.now() - started);
                logger?.log({
                    event: 'tool_call',
                    tool: name,
                    ms,
                    isError: !res.ok,
                    ...(res.ok && typeof res.data.session_id === 'string' ? { session_id: res.data.session_id } : {}),
                    ...(res.ok && res.data.reattached ? { reattached: true } : {}),
                    ...(res.ok && res.data.backgrounded ? { backgrounded: true } : {}),
                    ...(!res.ok ? { error: res.error } : {}),
                });
                return toMcpResult(res);
            }
            catch (err) {
                const ms = Math.round(performance.now() - started);
                const msg = String(err?.message ?? err).slice(0, 200);
                logger?.log({ event: 'tool_call', tool: name, ms, isError: true, threw: msg });
                return toMcpResult({ ok: false, error: 'internal_error', message: msg });
            }
        }));
    };
    register('exec', {
        title: 'Run Aside task',
        description: TOOL_DESCRIPTIONS.exec,
        inputSchema: z.object({
            prompt: z.string().min(1).describe('User goal or question for Aside (describe the desired outcome rather than step-by-step URLs or login steps).'),
            session_id: z.string().optional().describe('Session id to continue.'),
            steer: z.boolean().optional().describe('Interrupt a running session instead of queuing.'),
            title: z.string().optional().describe('Short title of your current task, shown to the user.'),
            profile_id: z.string().min(1).max(128).optional().describe('Browser profile id from browser_profiles.'),
            timeout_sec: z.number().int().min(1).max(HARD_MAX_TIMEOUT_SEC).optional().describe(`Sync wait seconds before backgrounding (default ${DEFAULT_TIMEOUT_SEC}, max ${HARD_MAX_TIMEOUT_SEC}).`),
            idempotency_key: z.string().max(128).optional().describe('Deduplication key to re-attach on retries.'),
        }).strict(),
        annotations: { title: 'Run Aside task', ...EXEC_ANNOTATIONS },
    }, (args, ctx) => {
        const progressToken = ctx.mcpReq._meta?.progressToken;
        return core.execTask(args, progressToken !== undefined
            ? {
                onProgress: ({ progress, message }) => {
                    if (ctx.mcpReq.signal.aborted)
                        return;
                    void ctx.mcpReq.notify({
                        method: 'notifications/progress',
                        params: { progressToken, progress, message },
                    }).catch(() => { });
                },
            }
            : undefined);
    });
    register('browser_profiles', {
        title: 'List browser profiles',
        description: TOOL_DESCRIPTIONS.browser_profiles,
        inputSchema: z.object({}).strict(),
        annotations: { title: 'List browser profiles', ...RO_ANNOTATIONS },
    }, () => core.browserProfiles());
    register('session_list', {
        title: 'List Aside sessions',
        description: TOOL_DESCRIPTIONS.session_list,
        inputSchema: z.object({
            limit: z.number().int().min(1).max(100).optional().describe('Maximum sessions to return (default 20).'),
        }).strict(),
        annotations: { title: 'List Aside sessions', ...RO_ANNOTATIONS },
    }, (args) => core.sessionList(args));
    register('session_inspect', {
        title: 'Inspect Aside session',
        description: TOOL_DESCRIPTIONS.session_inspect,
        inputSchema: z.object({
            session_id: z.string().min(1).describe('Session id from exec or session_list.'),
            max_chars: z.number().int().min(500).max(64000).optional().describe('Maximum answer characters to return (default 16000).'),
            offset: z.number().int().min(0).max(9007199254740991).optional().describe('Character offset into answer for reading large outputs in pages.'),
            wait_sec: z.number().int().min(0).max(25).optional().describe('Seconds to wait for a running session to finish before returning (default 12; 0 for immediate).'),
        }).strict(),
        annotations: { title: 'Inspect Aside session', ...RO_ANNOTATIONS },
    }, (args, ctx) => core.sessionInspect(args, { signal: ctx.mcpReq.signal }));
    register('session_stop', {
        title: 'Stop Aside session',
        description: TOOL_DESCRIPTIONS.session_stop,
        inputSchema: z.object({
            session_id: z.string().min(1).describe('Running session id to stop.'),
        }).strict(),
        annotations: { title: 'Stop Aside session', ...WRITE_IDEMPOTENT },
    }, (args) => core.sessionStop(args));
    register('memory_search', {
        title: 'Search Aside memory',
        description: TOOL_DESCRIPTIONS.memory_search,
        inputSchema: z.object({
            queries: z.array(z.string().min(1)).min(1).max(3).describe('Natural-language search queries, OR-ed together'),
            max_results: z.number().int().min(1).max(10).optional().describe('Maximum results per query (default 5)'),
        }).strict(),
        annotations: { title: 'Search Aside memory', ...RO_ANNOTATIONS },
    }, (args) => core.memorySearch(args));
    register('memory_read', {
        title: 'Read Aside memory note',
        description: TOOL_DESCRIPTIONS.memory_read,
        inputSchema: z.object({
            path: z.string().min(1).describe('File path from a memory_search result'),
        }).strict(),
        annotations: { title: 'Read Aside memory note', ...RO_ANNOTATIONS },
    }, (args) => core.memoryRead(args));
    register('history_search', {
        title: 'Search Aside history',
        description: TOOL_DESCRIPTIONS.history_search,
        inputSchema: z.object({
            queries: z.array(z.string().min(1)).min(1).max(3).optional().describe('Queries ranked by relevance. Name an app or site with app or domain, not a query word.'),
            from: z.string().optional().describe('Inclusive first local day (YYYY-MM-DD).'),
            to: z.string().optional().describe('Inclusive last local day (YYYY-MM-DD), or the exact cursor a previous footer named.'),
            app: z.string().min(1).optional().describe('Application name substring, e.g. "Slack".'),
            domain: z.string().min(1).optional().describe('Registrable domain of a page, e.g. "linear.app".'),
            limit: z.number().int().min(1).max(100).optional().describe('Results per page (default 20).'),
            offset: z.number().int().min(0).max(9007199254740991).optional().describe('Continuation offset from the previous result.'),
        }).strict(),
        annotations: { title: 'Search Aside history', ...RO_ANNOTATIONS },
    }, (args) => core.historySearch(args));
    register('history_read', {
        title: 'Read Aside history',
        description: TOOL_DESCRIPTIONS.history_read,
        inputSchema: z.object({
            ids: z.array(z.string().min(1)).min(1).max(20).describe('Event or summary ids from history_search.'),
            match: z.string().min(1).max(200).optional().describe('Case-insensitive literal text to find.'),
            context_lines: z.number().int().min(0).max(100).optional().describe('Lines around each match.'),
            offset: z.number().int().min(0).max(9007199254740991).optional().describe('Line offset applied to each id.'),
        }).strict(),
        annotations: { title: 'Read Aside history', ...RO_ANNOTATIONS },
    }, (args) => core.historyRead(args));
    for (const extra of slots?.tools ?? []) {
        register(extra.name, {
            ...(extra.title ? { title: extra.title } : {}),
            description: extra.description,
            inputSchema: extra.inputSchema,
            ...(extra.annotations ? { annotations: extra.annotations } : {}),
        }, extra.handler);
    }
    return server;
}
