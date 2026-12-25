import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type CoreResult, type DoneEvent, type DoneHook } from '../../src/aside.ts';
import { type HeaderGetter } from '../../src/http.ts';
import { redactPublicOutput, type Logger } from '../../src/log.ts';
import { defineTool, type ServerSlots, z } from '../../src/server.ts';

export const DEFAULT_POKE_API_URL = 'https://poke.com/api/v1/inbound/api-message';
export const POKE_SLOT_INSTRUCTIONS = 'When an inbound message includes callback_id, reply via callback_reply without messaging the user.';
export const ASIDE_PREFIX = '[aside]';
export const POKE_PREFIX = '[poke]';

export function ensureTagPrefix(text: string, prefix: string): string {
  const trimmed = text.trim();
  const tag = prefix.trim();
  if (!tag) return trimmed;
  const lower = trimmed.toLowerCase();
  const tagLower = tag.toLowerCase();
  if (lower === tagLower) return tag;
  if (lower.startsWith(tagLower) && /^\s/.test(trimmed.slice(tag.length))) {
    const rest = trimmed.slice(tag.length).trimStart();
    return rest ? `${tag} ${rest}` : tag;
  }
  return trimmed ? `${tag} ${trimmed}` : tag;
}

const CALLBACK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/;
const STALE_CALLBACK_MS = 24 * 60 * 60 * 1000;

export interface PushPayload {
  message: string;
  title?: string | null;
  status: string;
  session_id: string | null;
  summary: string;
  next_action?: string;
}

export interface CallbackRecord {
  id: string;
  status: 'pending' | 'replied' | 'consumed' | 'timed_out';
  round: number;
  max_rounds: number;
  session_id?: string;
  created_at: string;
  replied_at?: string;
  consumed_at?: string;
  timed_out_at?: string;
  message?: string;
  done?: boolean;
}

export interface FetchLikeResponse {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<FetchLikeResponse>;

export interface PushResult {
  ok: boolean;
  http_status?: number;
  error?: string;
  message?: string;
  hint?: string;
  response?: unknown;
}

export function summarizeForPush(text: unknown, maxLines = 3, maxChars = 360): { summary: string; truncated: boolean } {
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

export function buildLightweightPayload(input: {
  status: string;
  session_id?: string | null;
  title?: string | null;
  summary?: string;
  next_action?: string;
  maxLines?: number;
  maxChars?: number;
}): PushPayload {
  const { summary, truncated } = summarizeForPush(input.summary, input.maxLines ?? 3, input.maxChars ?? 360);
  const title = input.title?.trim() || undefined;
  const rawMessage = title ? `${title}: ${summary}` : summary;
  const message = ensureTagPrefix(rawMessage, ASIDE_PREFIX);
  const nextAction = input.next_action?.trim()
    || (truncated && input.session_id ? `Call session_inspect(session_id="${input.session_id}") for full output.` : undefined);
  return {
    message,
    ...(title ? { title } : {}),
    status: input.status,
    session_id: input.session_id ?? null,
    summary,
    ...(nextAction ? { next_action: nextAction } : {}),
  };
}

export function isValidCallbackId(id: unknown): id is string {
  return typeof id === 'string' && CALLBACK_ID_RE.test(id);
}

function writeAtomic(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}

export function pruneStaleCallbacks(dir: string, now = Date.now()): void {
  try {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const p = join(dir, name);
      try {
        if (now - statSync(p).mtimeMs > STALE_CALLBACK_MS) unlinkSync(p);
      } catch {}
    }
  } catch {}
}

export function createPendingCallback(
  dir: string,
  opts: { round?: number; maxRounds?: number; sessionId?: string } = {},
): { id: string; path: string; record: CallbackRecord } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  pruneStaleCallbacks(dir);
  const id = `cb_${randomBytes(6).toString('hex')}`;
  const path = join(dir, `${id}.json`);
  const record: CallbackRecord = {
    id,
    status: 'pending',
    round: opts.round ?? 1,
    max_rounds: opts.maxRounds ?? 3,
    ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
    created_at: new Date().toISOString(),
  };
  writeAtomic(path, record);
  return { id, path, record };
}

export function deliverCallbackReply(
  dir: string,
  input: { callback_id?: string; message?: string; done?: boolean },
): CoreResult {
  const id = String(input.callback_id ?? '').trim();
  if (!id) {
    return { ok: false, error: 'missing_callback_id', message: 'callback_id is required.', hint: 'Pass the callback_id from an inbound ask message.' };
  }
  if (!isValidCallbackId(id)) {
    return { ok: false, error: 'bad_callback_id', message: 'callback_id must be 4-64 alphanumeric, underscore, or hyphen chars.' };
  }
  const msg = String(input.message ?? '').trim();
  if (!msg) {
    return { ok: false, error: 'empty_message', message: 'message must not be empty.' };
  }
  const file = join(dir, `${id}.json`);
  if (!existsSync(file)) {
    return { ok: false, error: 'unknown_callback_id', message: `No pending callback found for ${id}.` };
  }
  let existing: CallbackRecord;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'corrupt_callback', message: `Invalid callback state for ${id}.` };
    }
    existing = parsed as CallbackRecord;
  } catch {
    return { ok: false, error: 'corrupt_callback', message: `Could not read callback state for ${id}.` };
  }
  if (existing.status === 'timed_out') {
    return { ok: false, error: 'callback_expired', message: `Callback ${id} already timed out.` };
  }
  if (existing.status === 'replied' || existing.status === 'consumed') {
    return { ok: false, error: 'already_replied', message: `Callback ${id} already received a reply.` };
  }
  const repliedAt = new Date().toISOString();
  const updated: CallbackRecord = {
    ...existing,
    id,
    status: 'replied',
    replied_at: repliedAt,
    message: msg,
    done: Boolean(input.done),
  };
  writeAtomic(file, updated);
  pruneStaleCallbacks(dir);
  return {
    ok: true,
    data: {
      callback_id: id,
      status: 'delivered',
      done: Boolean(input.done),
      replied_at: repliedAt,
    },
  };
}

export async function waitForCallback(
  filePath: string,
  timeoutSec: number,
  pollMs = 200,
): Promise<{ record: CallbackRecord | null; elapsedSec: number }> {
  const started = Date.now();
  const deadline = started + timeoutSec * 1000;
  while (true) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as CallbackRecord;
      if (parsed && parsed.status === 'replied') {
        const consumed: CallbackRecord = {
          ...parsed,
          status: 'consumed',
          consumed_at: new Date().toISOString(),
        };
        try {
          writeAtomic(filePath, consumed);
        } catch {}
        return { record: consumed, elapsedSec: Number(((Date.now() - started) / 1000).toFixed(2)) };
      }
    } catch {}
    if (Date.now() >= deadline) {
      try {
        const cur = JSON.parse(readFileSync(filePath, 'utf8')) as CallbackRecord;
        if (cur && cur.status === 'pending') {
          writeAtomic(filePath, {
            ...cur,
            status: 'timed_out',
            timed_out_at: new Date().toISOString(),
          });
        }
      } catch {}
      return { record: null, elapsedSec: Number(((Date.now() - started) / 1000).toFixed(2)) };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export function buildAskEnvelope(opts: {
  callbackId: string;
  message: string;
  round?: number;
  maxRounds?: number;
}): string {
  const round = opts.round ?? 1;
  const maxRounds = opts.maxRounds ?? 3;
  const body = opts.message.trim().replace(/^\[aside\]\s*/i, '');
  return [
    `${ASIDE_PREFIX} [callback] callback_id=${opts.callbackId} round=${round}/${maxRounds}`,
    `Reply via aside-cockpit MCP callback_reply(callback_id="${opts.callbackId}", message="...", done=true|false).`,
    'Do not message the user directly (silent callback only).',
    '',
    body,
  ].join('\n');
}

export async function pushToPoke(
  payload: Record<string, unknown>,
  opts: {
    apiKey?: string;
    apiUrl?: string;
    alertsPath?: string;
    logger?: Logger;
    fetchFn?: FetchLike;
    strictSuccess?: boolean;
  } = {},
): Promise<PushResult> {
  const key = String(opts.apiKey ?? '').trim();
  const apiUrl = opts.apiUrl || DEFAULT_POKE_API_URL;
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : null;
  if (!key) {
    const message = 'Poke API key not configured (set POKE_API_KEY).';
    opts.logger?.alert({
      event: 'poke_push_failed',
      status: 0,
      error: 'missing_api_key',
      message,
      session_id: sessionId,
    }, opts.alertsPath);
    return {
      ok: false,
      error: 'missing_api_key',
      message,
      hint: 'Create a V2 API key at poke.com/kitchen under API Keys and set POKE_API_KEY.',
    };
  }
  if (key.startsWith('pk_')) {
    const message = 'Legacy pk_ API key rejected; /api/v1/inbound/api-message requires a V2 key from poke.com/kitchen.';
    opts.logger?.alert({
      event: 'poke_push_failed',
      status: 0,
      error: 'legacy_api_key',
      message,
      session_id: sessionId,
    }, opts.alertsPath);
    return {
      ok: false,
      error: 'legacy_api_key',
      message,
      hint: 'Create a V2 API key at poke.com/kitchen under API Keys.',
    };
  }

  const fetchImpl: FetchLike = opts.fetchFn ?? ((url, init) => fetch(url, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  timer.unref?.();

  let bodyObj: Record<string, unknown>;
  if (typeof payload.message === 'string') {
    const { title: rawTitle, next_action: rawNext, ...rest } = payload;
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    const nextAction = typeof rawNext === 'string' ? rawNext.trim() : '';
    bodyObj = {
      ...rest,
      message: ensureTagPrefix(payload.message, ASIDE_PREFIX),
      ...(title ? { title } : {}),
      ...(nextAction ? { next_action: nextAction } : {}),
    };
  } else {
    bodyObj = { message: `${ASIDE_PREFIX} ${JSON.stringify(payload)}` };
  }

  try {
    const res = await fetchImpl(apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'User-Agent': 'aside-cockpit-poke/0.1',
      },
      body: JSON.stringify(bodyObj),
      signal: controller.signal,
    });

    const rawText = await res.text();
    let parsed: unknown = rawText;
    try {
      parsed = rawText ? JSON.parse(rawText) : {};
    } catch {}

    const parsedObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
    const explicitFailure = parsedObj?.success === false;
    const missingSuccess = Boolean(opts.strictSuccess) && parsedObj?.success !== true;

    if (!res.ok || explicitFailure || missingSuccess) {
      const hint = res.status === 401 || res.status === 403
        ? 'Poke API key rejected (401/403). Rotate your key at poke.com/kitchen under API Keys.'
        : `Poke inbound API returned HTTP ${res.status}.`;
      const safeRaw = redactPublicOutput(rawText, 200);
      opts.logger?.alert({
        event: 'poke_push_failed',
        http_status: res.status,
        error: res.status === 401 ? 'unauthorized' : 'http_error',
        message: `${hint} ${safeRaw.slice(0, 160)}`.trim(),
        session_id: sessionId,
      }, opts.alertsPath);
      return {
        ok: false,
        http_status: res.status,
        error: res.status === 401 ? 'unauthorized' : 'http_error',
        message: safeRaw || `HTTP ${res.status}`,
        hint,
        response: parsed,
      };
    }

    opts.logger?.log({
      event: 'poke_push',
      http_status: res.status,
      ...(typeof payload.status === 'string' ? { push_status: payload.status } : {}),
      session_id: sessionId,
    });
    return { ok: true, http_status: res.status, response: parsed };
  } catch (err) {
    const msg = redactPublicOutput(String((err as Error)?.message ?? err), 200);
    opts.logger?.alert({
      event: 'poke_push_failed',
      error: 'network_error',
      message: msg,
      session_id: sessionId,
    }, opts.alertsPath);
    return {
      ok: false,
      error: 'network_error',
      message: msg,
      hint: 'Check outbound network access to poke.com.',
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createCallbackReplyTool(callbackDir: string) {
  return defineTool({
    name: 'callback_reply',
    title: 'Reply to Aside callback',
    description: 'Deliver a silent callback reply for a callback_id.',
    inputSchema: z.object({
      callback_id: z.string().min(4).max(64).describe('Callback id from an inbound ask message.'),
      message: z.string().min(1).max(8000).describe('Reply text to deliver.'),
      done: z.boolean().optional().describe('Whether the callback exchange is complete.'),
    }).strict(),
    annotations: {
      title: 'Reply to Aside callback',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    handler: async (args) => deliverCallbackReply(callbackDir, args),
  });
}

export interface PokeSlotOptions {
  apiKey?: string;
  apiUrl?: string;
  callbackDir: string;
  alertsPath?: string;
  logger?: Logger;
  fetchFn?: FetchLike;
  maxAttempts?: number;
  promptPrefix?: string;
}

export interface PokeSlot {
  slots: ServerSlots;
  onDone: DoneHook;
  requestMeta: (header: HeaderGetter) => Record<string, unknown>;
  promptPrefix: string;
}

export function createPokeSlot(opts: PokeSlotOptions): PokeSlot {
  const maxAttempts = opts.maxAttempts ?? 3;
  const promptPrefix = opts.promptPrefix ?? POKE_PREFIX;
  const attempts = new Map<string, number>();

  const onDone: DoneHook = async (event: DoneEvent) => {
    if (!event.backgrounded) return true;
    const fallbackSummary = event.session_id
      ? `Session ${event.session_id} finished (${event.status}).`
      : `Task finished (${event.status}).`;
    const summaryText = event.error || event.answer || fallbackSummary;
    const payload = buildLightweightPayload({
      status: event.status,
      session_id: event.session_id,
      title: event.title,
      summary: summaryText,
      ...(event.blocked ? { next_action: 'Blocked by guardrails; report to user without resuming.' } : {}),
    });

    const pushed = await pushToPoke(payload as unknown as Record<string, unknown>, {
      apiKey: opts.apiKey,
      apiUrl: opts.apiUrl,
      alertsPath: opts.alertsPath,
      logger: opts.logger,
      fetchFn: opts.fetchFn,
    });
    if (pushed.ok) {
      attempts.delete(event.run_id);
      return true;
    }

    const nextCount = (attempts.get(event.run_id) ?? 0) + 1;
    if (nextCount >= maxAttempts) {
      attempts.delete(event.run_id);
      return true;
    }
    attempts.set(event.run_id, nextCount);
    return false;
  };

  const requestMeta = (header: HeaderGetter): Record<string, unknown> => {
    const uid = header('x-poke-user-id');
    return uid ? { x_poke_user_id: uid } : {};
  };

  return {
    slots: {
      instructions: POKE_SLOT_INSTRUCTIONS,
      tools: [createCallbackReplyTool(opts.callbackDir)],
    },
    onDone,
    requestMeta,
    promptPrefix,
  };
}
