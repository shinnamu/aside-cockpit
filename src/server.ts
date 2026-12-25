import { McpServer, ProtocolError, ProtocolErrorCode, type ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { type AsideCore, type CoreResult } from './aside.ts';
import { DEFAULT_TIMEOUT_SEC, HARD_MAX_TIMEOUT_SEC, type Config } from './config.ts';
import { redactPublicOutput, type Logger } from './log.ts';

export { z };
export const VERSION = '0.1.13';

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
] as const;

export const INSTRUCTIONS = '';

export const TOOL_DESCRIPTIONS = {
  exec: 'Run the browser agent on logged-in sites. Returns session_id to continue. Long runs return status=running with session_id; pass steer=true to interrupt a running session (default queues).',
  browser_profiles: 'List browser profile IDs, labels, and status for this host/account; pass profileId as profile_id to exec.',
  session_list: 'List running and recent Aside sessions ordered by last activity.',
  session_inspect: 'Inspect a session\'s status, latest output (paged when large), and queue counts.',
  session_stop: 'Stop a running Aside session.',
  memory_search: 'Search Aside user memory (Markdown notes on user, people, projects, sites, past browsing). Queries are OR-ed. Pass a result path to memory_read for the full note.',
  memory_read: 'Read a memory note by path from memory_search. Supports offset/limit for large notes.',
  history_search: 'Recall browser/desktop activity and browsing history. Omit queries for recent timeline; pass returned ids to history_read. Requires Context Awareness.',
  history_read: 'Read captured activity/summaries by id from history_search.',
} as const;

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ExtraTool<T extends Record<string, unknown> = Record<string, unknown>> {
  name: string;
  title?: string;
  description: string;
  inputSchema: z.ZodType<T>;
  annotations?: ToolAnnotations;
  handler: (args: T) => Promise<CoreResult>;
}

export interface AnyExtraTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: z.ZodType;
  annotations?: ToolAnnotations;
  handler: (args: never) => Promise<CoreResult>;
}

export function defineTool<T extends Record<string, unknown>>(tool: ExtraTool<T>): AnyExtraTool {
  return tool as unknown as AnyExtraTool;
}

export interface EventsSlot {
  list: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  subscribe: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  unsubscribe: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export interface ServerSlots {
  instructions?: string;
  tools?: readonly AnyExtraTool[];
  events?: EventsSlot;
}

const RO_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const EXEC_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const WRITE_IDEMPOTENT: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function toMcpResult(res: CoreResult) {
  if (res.ok) {
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(res.data) }],
    };
  }
  const errPayload = {
    error: res.error,
    message: redactPublicOutput(res.message),
    ...(res.hint ? { hint: redactPublicOutput(res.hint) } : {}),
    ...(res.data !== undefined ? { data: res.data } : {}),
  };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(errPayload) }],
    isError: true,
  };
}

export function listTools(extra?: readonly AnyExtraTool[], allowedTools?: readonly string[]): string[] {
  const all = [...TOOL_NAMES, ...(extra?.map((t) => t.name) ?? [])];
  if (allowedTools === undefined) return all;
  const known = new Set<string>(all);
  const coreSet = new Set<string>(TOOL_NAMES);
  const allowed = new Set<string>();
  const unknown: string[] = [];
  for (const raw of allowedTools) {
    const name = raw.trim();
    if (!name) continue;
    if (known.has(name)) {
      allowed.add(name);
    } else if (coreSet.has(name.toLowerCase())) {
      allowed.add(name.toLowerCase());
    } else {
      unknown.push(name);
    }
  }
  if (unknown.length > 0) {
    throw new Error(`unknown tool(s) in ASIDE_COCKPIT_TOOLS: ${unknown.join(', ')} (valid: ${all.join(', ')})`);
  }
  if (allowed.size === 0) {
    throw new Error('ASIDE_COCKPIT_TOOLS must contain at least one valid tool name when set');
  }
  return all.filter((name) => allowed.has(name));
}

export function composeInstructions(extra?: string): string | undefined {
  const trimmed = extra?.trim();
  return trimmed || undefined;
}

function isPlainDataObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizePublicData(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainDataObject(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') {
      if (/whsec_|https?:\/\//i.test(v)) continue;
      out[k] = v.slice(0, 128);
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === 'boolean' || v === null) {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createServer(deps: {
  core: AsideCore;
  config: Config;
  logger?: Logger;
  slots?: ServerSlots;
}) {
  const { core, config, logger, slots } = deps;
  const allowedSet = config.allowedTools !== undefined
    ? new Set(listTools(slots?.tools, config.allowedTools))
    : undefined;
  const instructions = composeInstructions(slots?.instructions);
  const capabilities: Record<string, unknown> = {
    tools: { listChanged: false },
    ...(slots?.events ? { events: {} } : {}),
  };
  const server = new McpServer(
    { name: 'aside-cockpit', version: VERSION },
    {
      capabilities: capabilities as never,
      ...(instructions !== undefined ? { instructions } : {}),
    },
  );

  const registered = new Set<string>();

  const register = <T extends Record<string, unknown>>(
    name: string,
    spec: Record<string, unknown>,
    fn: (args: T, ctx: ServerContext) => Promise<CoreResult>,
  ) => {
    if (registered.has(name)) throw new Error(`duplicate tool name: ${name}`);
    registered.add(name);
    if (allowedSet && !allowedSet.has(name)) return;
    server.registerTool(name, spec as never, (async (args: T, ctx: ServerContext) => {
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
      } catch (err) {
        const ms = Math.round(performance.now() - started);
        const msg = redactPublicOutput(String((err as Error)?.message ?? err), 200);
        logger?.log({ event: 'tool_call', tool: name, ms, isError: true, threw: msg });
        return toMcpResult({ ok: false, error: 'internal_error', message: msg });
      }
    }) as never);
  };

  register<{
    prompt: string;
    session_id?: string;
    steer?: boolean;
    title?: string;
    profile_id?: string;
    timeout_sec?: number;
    idempotency_key?: string;
  }>('exec', {
    title: 'Run Aside task',
    description: TOOL_DESCRIPTIONS.exec,
    inputSchema: z.object({
      prompt: z.string().min(1).describe('Task prompt or URL.'),
      session_id: z.string().optional().describe('Session ID to continue.'),
      steer: z.boolean().optional().describe('Interrupt a running session instead of queuing.'),
      title: z.string().optional().describe("Short task title (e.g. 'Settings QA')."),
      profile_id: z.string().min(1).max(128).optional().describe('Profile ID from browser_profiles for a new session (omit with session_id).'),
      timeout_sec: z.number().int().min(1).max(HARD_MAX_TIMEOUT_SEC).optional().describe(`Sync wait seconds before backgrounding (default ${DEFAULT_TIMEOUT_SEC}, max ${HARD_MAX_TIMEOUT_SEC}).`),
      idempotency_key: z.string().max(128).optional().describe('Deduplication key to re-attach on retries.'),
    }).strict(),
    annotations: { title: 'Run Aside task', ...EXEC_ANNOTATIONS },
  }, (args, ctx) => {
    const progressToken = ctx.mcpReq._meta?.progressToken;
    return core.execTask(
      args,
      progressToken !== undefined
        ? {
            onProgress: ({ progress, message }) => {
              if (ctx.mcpReq.signal.aborted) return;
              void ctx.mcpReq.notify({
                method: 'notifications/progress',
                params: { progressToken, progress, message },
              }).catch(() => {});
            },
          }
        : undefined,
    );
  });

  register<Record<string, never>>('browser_profiles', {
    title: 'List browser profiles',
    description: TOOL_DESCRIPTIONS.browser_profiles,
    inputSchema: z.object({}).strict(),
    annotations: { title: 'List browser profiles', ...RO_ANNOTATIONS },
  }, () => core.browserProfiles());

  register<{ limit?: number }>('session_list', {
    title: 'List Aside sessions',
    description: TOOL_DESCRIPTIONS.session_list,
    inputSchema: z.object({
      limit: z.number().int().min(1).max(100).optional().describe('Maximum sessions to return (default 20).'),
    }).strict(),
    annotations: { title: 'List Aside sessions', ...RO_ANNOTATIONS },
  }, (args) => core.sessionList(args));

  register<{ session_id: string; max_chars?: number; offset?: number; wait_sec?: number }>('session_inspect', {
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

  register<{ session_id: string }>('session_stop', {
    title: 'Stop Aside session',
    description: TOOL_DESCRIPTIONS.session_stop,
    inputSchema: z.object({
      session_id: z.string().min(1).describe('Running session id to stop.'),
    }).strict(),
    annotations: { title: 'Stop Aside session', ...WRITE_IDEMPOTENT },
  }, (args) => core.sessionStop(args));

  register<{ queries: string[]; max_results?: number }>('memory_search', {
    title: 'Search Aside memory',
    description: TOOL_DESCRIPTIONS.memory_search,
    inputSchema: z.object({
      queries: z.array(z.string().min(1)).min(1).max(3).describe('Search queries, OR-ed together.'),
      max_results: z.number().int().min(1).max(10).optional().describe('Max results per query (default 5).'),
    }).strict(),
    annotations: { title: 'Search Aside memory', ...RO_ANNOTATIONS },
  }, (args) => core.memorySearch(args));

  register<{ path: string; offset?: number; limit?: number }>('memory_read', {
    title: 'Read Aside memory note',
    description: TOOL_DESCRIPTIONS.memory_read,
    inputSchema: z.object({
      path: z.string().min(1).describe('Path from memory_search.'),
      offset: z.number().int().min(1).optional().describe('1-based starting line number.'),
      limit: z.number().int().min(1).max(10000).optional().describe('Max lines to return.'),
    }).strict(),
    annotations: { title: 'Read Aside memory note', ...RO_ANNOTATIONS },
  }, (args) => core.memoryRead(args));

  register<{
    queries?: string[];
    from?: string;
    to?: string;
    app?: string;
    domain?: string;
    limit?: number;
    offset?: number;
  }>('history_search', {
    title: 'Search Aside history',
    description: TOOL_DESCRIPTIONS.history_search,
    inputSchema: z.object({
      queries: z.array(z.string().min(1)).min(1).max(3).optional().describe('Relevance queries. Filter app/site via app or domain instead.'),
      from: z.string().optional().describe('First local day (YYYY-MM-DD, inclusive).'),
      to: z.string().optional().describe('Last local day (YYYY-MM-DD, inclusive) or cursor from previous footer.'),
      app: z.string().min(1).optional().describe('App name substring (e.g. "Slack").'),
      domain: z.string().min(1).optional().describe('Registrable domain (e.g. "linear.app").'),
      limit: z.number().int().min(1).max(100).optional().describe('Results per page (default 20).'),
      offset: z.number().int().min(0).max(9007199254740991).optional().describe('Continuation offset.'),
    }).strict(),
    annotations: { title: 'Search Aside history', ...RO_ANNOTATIONS },
  }, (args) => core.historySearch(args));

  register<{
    ids: string[];
    match?: string;
    context_lines?: number;
    offset?: number;
  }>('history_read', {
    title: 'Read Aside history',
    description: TOOL_DESCRIPTIONS.history_read,
    inputSchema: z.object({
      ids: z.array(z.string().min(1)).min(1).max(20).describe('Event or summary ids.'),
      match: z.string().min(1).max(200).optional().describe('Case-insensitive literal text to match.'),
      context_lines: z.number().int().min(0).max(100).optional().describe('Lines around each match.'),
      offset: z.number().int().min(0).max(9007199254740991).optional().describe('Line offset per id.'),
    }).strict(),
    annotations: { title: 'Read Aside history', ...RO_ANNOTATIONS },
  }, (args) => core.historyRead(args));

  for (const extra of slots?.tools ?? []) {
    register(extra.name, {
      ...(extra.title ? { title: extra.title } : {}),
      description: extra.description,
      inputSchema: extra.inputSchema,
      ...(extra.annotations ? { annotations: extra.annotations } : {}),
    }, extra.handler as (args: Record<string, unknown>) => Promise<CoreResult>);
  }

  if (slots?.events) {
    const eventsSlot = slots.events;
    const eventsParamsSchema = z.record(z.string(), z.unknown());
    const registerEventsMethod = (
      method: 'events/list' | 'events/subscribe' | 'events/unsubscribe',
      fn: (params: Record<string, unknown>) => Promise<Record<string, unknown>>,
    ) => {
      server.server.setRequestHandler(method, { params: eventsParamsSchema }, async (rawParams) => {
        const started = performance.now();
        const params: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rawParams)) {
          if (k !== '_meta') params[k] = v;
        }
        try {
          const result = await fn(params);
          logger?.log({
            event: 'events_rpc',
            method,
            ms: Math.round(performance.now() - started),
            isError: false,
          });
          return result;
        } catch (err) {
          const ms = Math.round(performance.now() - started);
          if (err instanceof ProtocolError) {
            logger?.log({ event: 'events_rpc', method, ms, isError: true, code: err.code });
            throw err;
          }
          const rec = (err && typeof err === 'object' ? err : {}) as {
            code?: unknown;
            publicMessage?: unknown;
            publicData?: unknown;
            data?: unknown;
          };
          const code = typeof rec.code === 'number'
            ? rec.code
            : ProtocolErrorCode.InternalError;
          const safeMsg = typeof rec.publicMessage === 'string'
            ? rec.publicMessage
            : code === ProtocolErrorCode.InvalidParams
              ? 'Invalid params'
              : 'Events handler error';
          const safeData = sanitizePublicData(rec.publicData !== undefined ? rec.publicData : rec.data);
          logger?.log({ event: 'events_rpc', method, ms, isError: true, code });
          throw safeData !== undefined
            ? new ProtocolError(code, safeMsg, safeData)
            : new ProtocolError(code, safeMsg);
        }
      });
    };
    registerEventsMethod('events/list', (p) => eventsSlot.list(p));
    registerEventsMethod('events/subscribe', (p) => eventsSlot.subscribe(p));
    registerEventsMethod('events/unsubscribe', (p) => eventsSlot.unsubscribe(p));
  }

  return server;
}
