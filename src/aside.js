import { HARD_MAX_TIMEOUT_SEC } from './config.js';
import { MAX_BG_AGE_MS, newRunId, SessionOwnerStore } from './inflight.js';
import { redactPublicOutput } from './log.js';
import { asRecord, classifySessionStatus, isBlockedAnswer, isValidProfileId, isValidSessionId, mergeHistorySearchResults, mergeMemoryResults, normalizeSessionId, parseBrowserProfiles, parseHistoryRead, parseHistorySearch, parseMemorySearch, parseSessionInspect, parseSessionList, safeJsonParse, } from './parse.js';
export const DEFAULT_ANSWER_MAX_CHARS = 16_000;
export const MIN_ANSWER_MAX_CHARS = 500;
export const MAX_ANSWER_MAX_CHARS = 64_000;
export const DEFAULT_INSPECT_WAIT_SEC = 12;
export const MAX_INSPECT_WAIT_SEC = 25;
export const DEFAULT_POLL_AFTER_SEC = 15;
const DEFAULT_INSPECT_POLL_MS = 1500;
function boundExecPayload(base, answer) {
    if (typeof answer === 'string' && answer.length > DEFAULT_ANSWER_MAX_CHARS) {
        return {
            ...base,
            answer: answer.slice(0, DEFAULT_ANSWER_MAX_CHARS),
            answer_truncated: true,
            answer_total_chars: answer.length,
            next_offset: DEFAULT_ANSWER_MAX_CHARS,
            ...(typeof base.session_id === 'string' && base.session_id
                ? { note: 'Answer truncated; call session_inspect with offset to read more.' }
                : {}),
        };
    }
    return {
        ...base,
        answer,
    };
}
function ok(data) {
    return { ok: true, data };
}
function fail(error, message, hint, data) {
    return { ok: false, error, message, ...(hint ? { hint } : {}), ...(data !== undefined ? { data } : {}) };
}
function cliErrorMessage(prefix, res) {
    const detail = redactPublicOutput((res.stderr || res.stdout || '').trim(), 400);
    if (detail)
        return `${prefix}: ${detail}`;
    if (res.timedOut)
        return `${prefix}: timed out`;
    return `${prefix}: exited with code ${String(res.code)}`;
}
function applyPromptPrefix(prompt, prefix) {
    const tag = prefix?.trim() ?? '';
    if (!tag)
        return prompt;
    const lower = prompt.toLowerCase();
    const tagLower = tag.toLowerCase();
    if (lower === tagLower)
        return tag;
    if (lower.startsWith(tagLower) && /^\s/.test(prompt.slice(tag.length))) {
        const rest = prompt.slice(tag.length).trimStart();
        return rest ? `${tag} ${rest}` : tag;
    }
    return `${tag} ${prompt}`;
}
function normalizeMemoryPath(raw) {
    const cleaned = raw.trim().normalize('NFC').toLowerCase().replace(/\\/g, '/');
    const parts = [];
    for (const seg of cleaned.split('/')) {
        if (!seg || seg === '.')
            continue;
        if (seg === '..') {
            parts.pop();
            continue;
        }
        parts.push(seg);
    }
    return parts.join('/');
}
function segmentMatchesToken(segment, token) {
    if (segment === token)
        return true;
    const stem = segment.replace(/\.[^.]+$/, '');
    if (stem === token)
        return true;
    const tokens = stem.split(/[^a-z0-9\u00c0-\u024f\uac00-\ud7a3]+/).filter(Boolean);
    return tokens.includes(token);
}
export function isMemoryPathDenied(path, denyPatterns) {
    if (denyPatterns.length === 0)
        return false;
    const norm = normalizeMemoryPath(path);
    if (!norm)
        return false;
    const segments = norm.split('/');
    const lastSlash = norm.lastIndexOf('/');
    const normDir = lastSlash >= 0 ? norm.slice(0, lastSlash) : '';
    const normBase = lastSlash >= 0 ? norm.slice(lastSlash + 1) : norm;
    for (const rawPattern of denyPatterns) {
        const p = normalizeMemoryPath(rawPattern);
        if (!p)
            continue;
        if (norm === p || norm.startsWith(`${p}/`) || norm.endsWith(`/${p}`) || norm.includes(`/${p}/`))
            return true;
        if (!p.includes('/')) {
            if (segments.some((seg) => segmentMatchesToken(seg, p)))
                return true;
            continue;
        }
        const pSlash = p.lastIndexOf('/');
        const pDir = p.slice(0, pSlash);
        const pBase = p.slice(pSlash + 1);
        const dirMatches = normDir === pDir || normDir.endsWith(`/${pDir}`);
        if (dirMatches && (normBase === pBase || normBase.startsWith(`${pBase}.`) || normBase.startsWith(`${pBase}-`) || normBase.startsWith(`${pBase}_`))) {
            return true;
        }
    }
    return false;
}
function hasVerifiableMemoryPath(path) {
    const trimmed = path.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.replace(/\\/g, '/').split('/').includes('..')) {
        return false;
    }
    return Boolean(normalizeMemoryPath(trimmed));
}
function createProgressRelay(onProgress) {
    let step = 0;
    let closed = false;
    return {
        emit: onProgress
            ? (line) => {
                if (closed)
                    return;
                const message = redactPublicOutput(line.trim(), 200);
                if (!message)
                    return;
                step += 1;
                try {
                    const res = onProgress({ progress: step, message });
                    if (res && typeof res.catch === 'function') {
                        res.catch(() => { });
                    }
                }
                catch { }
            }
            : undefined,
        stop: () => {
            closed = true;
        },
    };
}
function mentionsSessionIdInInput(sid, ...inputs) {
    const needle = sid.toLowerCase();
    for (const input of inputs) {
        if (typeof input === 'string' && input.toLowerCase().includes(needle))
            return true;
    }
    return false;
}
export function createAside(deps) {
    const { config, runner, inflight, logger, onDone, promptPrefix } = deps;
    const inspectPollMs = Math.max(1, Math.trunc(deps.inspectPollMs ?? DEFAULT_INSPECT_POLL_MS));
    const isUnrestricted = config.sessionScope === 'unrestricted';
    const isOwned = config.sessionScope === 'owned';
    const configScopeError = !isUnrestricted && !isOwned
        ? 'Invalid sessionScope configuration; failing closed.'
        : null;
    const ownerStore = isOwned ? new SessionOwnerStore(config.sessionOwnersPath) : null;
    const localInFlightRuns = new Set();
    function checkScopeReady() {
        if (configScopeError) {
            return fail('invalid_config', configScopeError);
        }
        if (isOwned && (!ownerStore || !ownerStore.isReady())) {
            return fail('ownership_error', ownerStore?.error() ?? 'Session ownership store is unavailable.');
        }
        return null;
    }
    function seatOwnerId() {
        return isOwned ? (ownerStore?.getOwnerId() ?? undefined) : undefined;
    }
    function ownedEntryFilter(entry) {
        if (!isOwned)
            return true;
        return !entry.session_id || Boolean(ownerStore?.owns(entry.session_id));
    }
    function requireOwnedSession(sid) {
        const scopeErr = checkScopeReady();
        if (scopeErr)
            return scopeErr;
        if (!isOwned)
            return null;
        if (!ownerStore.owns(sid)) {
            return fail('access_denied', 'Session is not owned by this seat.', 'Create a new session with exec without session_id.');
        }
        return null;
    }
    const hostArgs = () => {
        const args = ['--host', config.host];
        if (config.account)
            args.push('--account', config.account);
        return args;
    };
    async function fireDone(hook, event) {
        if (!hook)
            return true;
        try {
            const res = await hook(event);
            return res !== false;
        }
        catch (err) {
            logger?.warn({ event: 'on_done_error', session_id: event.session_id, error: redactPublicOutput(String(err?.message ?? err), 200) });
            return false;
        }
    }
    async function browserProfiles() {
        const res = await runner.run(config.asideBin, ['host', 'profiles', ...hostArgs(), '--json'], { timeoutMs: 15_000 });
        if (res.code !== 0 || res.timedOut) {
            return fail('aside_cli_error', cliErrorMessage('aside host profiles failed', res), 'Verify the local Aside daemon is running and retry.');
        }
        const parsed = parseBrowserProfiles(res.stdout);
        if (!parsed) {
            return fail('bad_json', 'aside host profiles did not return valid JSON.', 'Inspect aside CLI output format.');
        }
        return ok({
            host: parsed.host ?? config.host,
            profiles: parsed.profiles,
            total: parsed.profiles.length,
        });
    }
    async function sessionList(args = {}) {
        const scopeErr = checkScopeReady();
        if (scopeErr)
            return scopeErr;
        const limit = Math.min(100, Math.max(1, args.limit ?? 20));
        if (isOwned && ownerStore.count() === 0) {
            return ok({ sessions: [], total: 0, limit });
        }
        const res = await runner.run(config.asideBin, ['session', 'list', ...hostArgs(), '--json'], { timeoutMs: 15_000 });
        if (res.code !== 0 || res.timedOut) {
            return fail('aside_cli_error', cliErrorMessage('aside session list failed', res), 'Verify the local Aside daemon is running and retry.');
        }
        const parsed = parseSessionList(res.stdout);
        if (!parsed) {
            return fail('bad_json', 'aside session list did not return valid JSON.', 'Inspect aside CLI output format.');
        }
        const visible = isOwned
            ? parsed.filter((s) => ownerStore.owns(s.session_id))
            : parsed;
        return ok({ sessions: visible.slice(0, limit), total: visible.length, limit });
    }
    async function inspectRaw(sid) {
        const res = await runner.run(config.asideBin, ['session', 'inspect', ...hostArgs(), '--json', '--', sid], { timeoutMs: 15_000 });
        if (res.code !== 0 || res.timedOut) {
            return fail('aside_cli_error', cliErrorMessage('aside session inspect failed', res), 'Confirm session_id exists via session_list.');
        }
        const parsed = parseSessionInspect(res.stdout, sid);
        if (!parsed) {
            return fail('bad_json', 'aside session inspect did not return valid JSON.');
        }
        return ok({ ...parsed });
    }
    const activeInspectWaits = new Map();
    function sleepWithAbort(ms, signal) {
        if (signal?.aborted || ms <= 0)
            return Promise.resolve();
        return new Promise((resolve) => {
            const onAbort = () => {
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            timer.unref?.();
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }
    async function sessionInspect(args, opts) {
        const scopeErr = checkScopeReady();
        if (scopeErr)
            return scopeErr;
        const sid = normalizeSessionId(args.session_id);
        if (!isValidSessionId(sid)) {
            return fail('invalid_session_id', 'session_id must be alphanumeric/underscore/hyphen (1..128 chars).', 'Pass an id returned by exec or session_list.');
        }
        const denied = requireOwnedSession(sid);
        if (denied)
            return denied;
        const rawWait = args.wait_sec !== undefined && Number.isFinite(args.wait_sec)
            ? Math.trunc(args.wait_sec)
            : DEFAULT_INSPECT_WAIT_SEC;
        const waitSec = Math.min(MAX_INSPECT_WAIT_SEC, Math.max(0, rawWait));
        let raw = await inspectRaw(sid);
        if (!raw.ok)
            return raw;
        if (String(raw.data.status ?? '').toLowerCase() === 'running' && waitSec > 0 && !opts?.signal?.aborted) {
            const callerDeadline = Date.now() + waitSec * 1000;
            let shared = activeInspectWaits.get(sid);
            if (!shared) {
                const loopAbort = new AbortController();
                const entry = {
                    waiters: 0,
                    deadline: callerDeadline,
                    cancel: () => loopAbort.abort(),
                    promise: Promise.resolve(raw),
                };
                entry.promise = (async () => {
                    let latest = raw;
                    while (Date.now() < entry.deadline && !loopAbort.signal.aborted) {
                        const remaining = entry.deadline - Date.now();
                        if (remaining <= 0)
                            break;
                        await sleepWithAbort(Math.min(inspectPollMs, remaining), loopAbort.signal);
                        if (loopAbort.signal.aborted)
                            break;
                        latest = await inspectRaw(sid);
                        if (!latest.ok)
                            return latest;
                        if (String(latest.data.status ?? '').toLowerCase() !== 'running')
                            break;
                    }
                    return latest;
                })().finally(() => {
                    if (activeInspectWaits.get(sid) === entry)
                        activeInspectWaits.delete(sid);
                });
                activeInspectWaits.set(sid, entry);
                shared = entry;
            }
            else if (callerDeadline > shared.deadline) {
                shared.deadline = callerDeadline;
            }
            shared.waiters += 1;
            try {
                const raced = await Promise.race([
                    shared.promise,
                    sleepWithAbort(Math.max(0, callerDeadline - Date.now()), opts?.signal).then(() => null),
                ]);
                if (raced) {
                    raw = raced;
                    if (!raw.ok)
                        return raw;
                }
            }
            finally {
                shared.waiters -= 1;
                if (shared.waiters <= 0)
                    shared.cancel();
            }
        }
        const parsed = raw.data;
        const statusKind = classifySessionStatus(parsed.status);
        const queuedCount = Number(parsed.queued_count ?? 0);
        if (queuedCount === 0 && (statusKind === 'completed' || statusKind === 'error' || statusKind === 'stopped')) {
            const existing = inflight.bySession(sid, seatOwnerId());
            if (existing && (existing.status === 'starting' || existing.status === 'running') && (!isOwned || ownerStore.owns(sid))) {
                const now = new Date();
                const finishedAt = now.toISOString();
                const errText = typeof parsed.error === 'string' && parsed.error && parsed.error !== 'None'
                    ? redactPublicOutput(parsed.error, 400)
                    : null;
                if (statusKind === 'stopped') {
                    inflight.update(existing.run_id, { status: 'stopped', finished_at: finishedAt, notify_pending: false }, now);
                }
                else if (statusKind === 'error' || errText) {
                    inflight.update(existing.run_id, {
                        status: 'error',
                        finished_at: finishedAt,
                        last_error: errText ?? `Session ended with status: ${parsed.status}`,
                        ...(onDone || existing.notify_pending ? { notify_pending: true } : {}),
                    }, now);
                }
                else {
                    const blocked = Boolean(parsed.blocked);
                    const answer = typeof parsed.answer === 'string' ? parsed.answer : null;
                    const doneStatus = blocked ? 'blocked' : 'completed';
                    inflight.resolve(existing.run_id, {
                        ok: true,
                        data: boundExecPayload({
                            status: doneStatus,
                            session_id: sid,
                            outcome: doneStatus,
                            blocked,
                            error: null,
                        }, answer),
                    });
                    inflight.update(existing.run_id, {
                        status: blocked ? 'error' : 'completed',
                        finished_at: finishedAt,
                        ...(onDone || existing.notify_pending ? { notify_pending: true } : {}),
                    }, now);
                }
            }
        }
        const stillRunning = String(parsed.status ?? '').toLowerCase() === 'running';
        const runningHint = stillRunning
            ? {
                poll_after_sec: DEFAULT_POLL_AFTER_SEC,
                next: 'Still running; wait before calling session_inspect again and do not re-run exec.',
            }
            : {};
        const rawMax = args.max_chars !== undefined && Number.isFinite(args.max_chars)
            ? Math.trunc(args.max_chars)
            : DEFAULT_ANSWER_MAX_CHARS;
        const maxChars = Math.min(MAX_ANSWER_MAX_CHARS, Math.max(MIN_ANSWER_MAX_CHARS, rawMax));
        const rawOffset = args.offset !== undefined && Number.isFinite(args.offset) ? Math.trunc(args.offset) : 0;
        const start = Math.max(0, rawOffset);
        if (typeof parsed.answer === 'string' && (start > 0 || parsed.answer.length > maxChars)) {
            const total = parsed.answer.length;
            const slice = parsed.answer.slice(start, start + maxChars);
            const hasMore = start + slice.length < total;
            return ok({
                ...parsed,
                ...runningHint,
                answer: slice,
                answer_truncated: hasMore || start > 0,
                answer_total_chars: total,
                answer_offset: start,
                ...(hasMore ? { next_offset: start + slice.length } : {}),
            });
        }
        return ok({ ...parsed, ...runningHint });
    }
    async function sessionStop(args) {
        const scopeErr = checkScopeReady();
        if (scopeErr)
            return scopeErr;
        const sid = normalizeSessionId(args.session_id);
        if (!isValidSessionId(sid)) {
            return fail('invalid_session_id', 'session_id must be alphanumeric/underscore/hyphen (1..128 chars).', 'Pass an id returned by exec or session_list.');
        }
        const denied = requireOwnedSession(sid);
        if (denied)
            return denied;
        const res = await runner.run(config.asideBin, ['session', 'stop', ...hostArgs(), '--json', '--', sid], { timeoutMs: 15_000 });
        if (res.code !== 0 || res.timedOut) {
            return fail('aside_cli_error', cliErrorMessage('aside session stop failed', res), 'Check session status with session_inspect.');
        }
        inflight.updateSession(sid, { status: 'stopped', finished_at: new Date().toISOString(), notify_pending: false }, new Date(), seatOwnerId());
        const parsed = asRecord(safeJsonParse(res.stdout));
        return ok({
            session_id: sid,
            status: 'stopped',
            ...(parsed ? { outcome: parsed.outcome ?? null } : {}),
        });
    }
    function parseExecOutput(res, fallbackSid) {
        const parsed = asRecord(safeJsonParse(res.stdout));
        const sessObj = asRecord(parsed?.session);
        const rawStructuredSid = typeof sessObj?.id === 'string'
            ? sessObj.id
            : typeof parsed?.session_id === 'string'
                ? parsed.session_id
                : null;
        const normStructured = rawStructuredSid ? normalizeSessionId(rawStructuredSid) : null;
        const structuredSid = normStructured && isValidSessionId(normStructured) ? normStructured : null;
        const sid = structuredSid ?? fallbackSid;
        const outcome = typeof parsed?.outcome === 'string' ? parsed.outcome : null;
        if (res.timedOut || outcome === 'timed_out') {
            return {
                ok: true,
                status: 'running',
                session_id: sid,
                structured_session_id: structuredSid,
                parsed_json: parsed !== null,
                outcome: 'timed_out',
                answer: null,
                error: null,
                blocked: false,
                timedOutBg: true,
            };
        }
        if (res.code !== 0) {
            const errText = typeof parsed?.error === 'string' ? redactPublicOutput(parsed.error, 400) : cliErrorMessage('aside exec failed', res);
            return { ok: false, status: 'error', session_id: sid, structured_session_id: structuredSid, parsed_json: parsed !== null, outcome, answer: null, error: errText, blocked: false, timedOutBg: false };
        }
        if (outcome && !['completed', 'timed_out'].includes(outcome)) {
            const errText = redactPublicOutput(typeof parsed?.error === 'string' ? parsed.error : outcome, 400);
            return { ok: false, status: 'error', session_id: sid, structured_session_id: structuredSid, parsed_json: parsed !== null, outcome, answer: null, error: errText, blocked: false, timedOutBg: false };
        }
        const rawAnswer = parsed?.answer;
        const answer = typeof rawAnswer === 'string'
            ? rawAnswer
            : rawAnswer !== undefined && rawAnswer !== null
                ? JSON.stringify(rawAnswer)
                : (parsed ? null : (res.stdout.trim() || null));
        const blocked = isBlockedAnswer(answer);
        return {
            ok: true,
            status: blocked ? 'blocked' : 'completed',
            session_id: sid,
            structured_session_id: structuredSid,
            parsed_json: parsed !== null,
            outcome: outcome ?? 'completed',
            answer,
            error: typeof parsed?.error === 'string' ? redactPublicOutput(parsed.error, 400) : null,
            blocked,
            timedOutBg: false,
        };
    }
    async function execTask(args, opts) {
        const scopeErr = checkScopeReady();
        if (scopeErr)
            return scopeErr;
        const ownerId = seatOwnerId();
        const rawPrompt = args.prompt?.trim() ?? '';
        if (!rawPrompt)
            return fail('invalid_input', 'prompt must be a non-empty string.');
        const prompt = applyPromptPrefix(rawPrompt, promptPrefix);
        let profileId = config.profile;
        if (args.profile_id !== undefined) {
            if (isOwned) {
                return fail('access_denied', 'profile_id override is not allowed when ASIDE_COCKPIT_SESSION_SCOPE=owned.', 'Omit profile_id to use the server-configured profile.');
            }
            const trimmedProfile = args.profile_id.trim();
            if (!isValidProfileId(trimmedProfile)) {
                return fail('invalid_profile_id', 'profile_id must be 1..128 characters using letters, digits, underscore, dot, colon, or hyphen.', 'Pass a profile_id returned by browser_profiles.');
            }
            profileId = trimmedProfile;
        }
        const hardCap = Math.min(HARD_MAX_TIMEOUT_SEC, config.maxTimeoutSec);
        const waitSec = Math.min(hardCap, Math.max(1, Math.trunc(args.timeout_sec ?? config.timeoutSec)));
        const cliTimeoutSec = waitSec >= 4 ? waitSec - 2 : waitSec > 1 ? waitSec - 1 : 1;
        const runnerTimeoutMs = Math.min(hardCap * 1000, Math.max(1000, waitSec * 1000));
        if (args.session_id !== undefined) {
            const sid = normalizeSessionId(args.session_id);
            if (!isValidSessionId(sid)) {
                return fail('invalid_session_id', 'session_id must be alphanumeric/underscore/hyphen (1..128 chars).');
            }
            const denied = requireOwnedSession(sid);
            if (denied)
                return denied;
            const inspected = await inspectRaw(sid);
            if (!inspected.ok)
                return inspected;
            const status = String(inspected.data.status ?? '').toLowerCase();
            if (status === 'running') {
                const subcmd = args.steer ? 'steer' : 'queue';
                const res = await runner.run(config.asideBin, ['session', subcmd, ...hostArgs(), '--json', '--', sid, prompt], { timeoutMs: 15_000 });
                if (res.code !== 0 || res.timedOut) {
                    return fail('aside_cli_error', cliErrorMessage(`aside session ${subcmd} failed`, res));
                }
                inflight.track(sid, prompt, { profile_id: profileId, owner_id: ownerId });
                const parsed = asRecord(safeJsonParse(res.stdout));
                return ok({ status: args.steer ? 'steered' : 'queued', session_id: sid, outcome: parsed?.outcome ?? subcmd });
            }
            const resumeRunId = newRunId();
            const resumeCmd = ['session', 'resume', ...hostArgs(), '--timeout', `${cliTimeoutSec}s`, '--json', '--', sid, prompt];
            let liveSid = sid;
            const relay = createProgressRelay(opts?.onProgress);
            let res;
            try {
                res = await runner.run(config.asideBin, resumeCmd, {
                    timeoutMs: runnerTimeoutMs,
                    killOnTimeout: false,
                    onStderrLine: relay.emit,
                    onSessionId: (detected) => {
                        if (!isOwned)
                            liveSid = detected;
                    },
                });
            }
            finally {
                relay.stop();
            }
            const out = parseExecOutput(res, liveSid);
            if (!out.ok) {
                if (/running|active|suspended/i.test(out.error ?? '')) {
                    const fallbackSub = args.steer ? 'steer' : 'queue';
                    const fb = await runner.run(config.asideBin, ['session', fallbackSub, ...hostArgs(), '--json', '--', sid, prompt], { timeoutMs: 15_000 });
                    if (fb.code === 0 && !fb.timedOut) {
                        inflight.track(sid, prompt, { profile_id: profileId, owner_id: ownerId });
                        return ok({ status: args.steer ? 'steered' : 'queued', session_id: sid, outcome: fallbackSub });
                    }
                }
                const errMessage = redactPublicOutput(out.error ?? 'aside session resume failed', 400);
                await fireDone(onDone, {
                    run_id: resumeRunId,
                    session_id: sid,
                    title: args.title ?? null,
                    status: 'error',
                    outcome: out.outcome,
                    answer: null,
                    error: errMessage,
                    blocked: false,
                    backgrounded: false,
                });
                return fail('exec_failed', errMessage, 'Inspect session state with session_inspect.', { session_id: sid });
            }
            if (out.timedOutBg) {
                inflight.track(sid, prompt, { profile_id: profileId, owner_id: ownerId, run_id: resumeRunId, forceNew: true });
                return ok({
                    status: 'running',
                    session_id: sid,
                    outcome: 'timed_out',
                    backgrounded: true,
                    timeout_sec: waitSec,
                    poll_after_sec: DEFAULT_POLL_AFTER_SEC,
                    next: 'Call session_inspect(session_id) after waiting; do not re-run exec for this task.',
                });
            }
            const payload = boundExecPayload({
                status: out.status,
                session_id: sid,
                outcome: out.outcome,
                blocked: out.blocked,
                error: out.error,
            }, out.answer);
            const existing = inflight.bySession(sid, ownerId);
            if (existing && (existing.status === 'starting' || existing.status === 'running')) {
                inflight.resolve(existing.run_id, { ok: true, data: payload });
            }
            inflight.updateSession(sid, {
                status: out.blocked ? 'error' : 'completed',
                finished_at: new Date().toISOString(),
            }, new Date(), ownerId);
            await fireDone(onDone, {
                run_id: resumeRunId,
                session_id: sid,
                title: args.title ?? null,
                status: out.blocked ? 'blocked' : 'completed',
                outcome: out.outcome,
                answer: out.answer,
                error: out.error,
                blocked: out.blocked,
                backgrounded: false,
            });
            return ok(payload);
        }
        const rawDup = inflight.match({
            idempotency_key: args.idempotency_key,
            prompt,
            profile_id: profileId,
            owner_id: ownerId,
            filter: ownedEntryFilter,
        });
        const dup = rawDup && (!isOwned || (rawDup.entry.session_id
            ? (ownerStore.owns(rawDup.entry.session_id) || localInFlightRuns.has(rawDup.entry.run_id))
            : (localInFlightRuns.has(rawDup.entry.run_id) || rawDup.entry.status === 'unknown')))
            ? rawDup
            : null;
        if (dup) {
            if (dup.matchType === 'idempotency_conflict') {
                return fail('idempotency_conflict', 'idempotency_key was already used for a different request.', 'Use a new idempotency_key for a different task.');
            }
            if (dup.entry.status === 'completed' && dup.matchType === 'idempotency_key') {
                const cachedOutcome = inflight.getOutcome(dup.entry.run_id);
                if (cachedOutcome?.ok && cachedOutcome.data.status !== 'running') {
                    return ok({ ...cachedOutcome.data, reattached: true, match_type: dup.matchType });
                }
                if (dup.entry.session_id) {
                    const inspected = await sessionInspect({ session_id: dup.entry.session_id, wait_sec: 0 });
                    if (inspected.ok) {
                        return ok({
                            status: inspected.data.blocked ? 'blocked' : 'completed',
                            session_id: dup.entry.session_id,
                            outcome: 'completed',
                            answer: inspected.data.answer ?? null,
                            blocked: Boolean(inspected.data.blocked),
                            error: inspected.data.error ?? null,
                            reattached: true,
                            match_type: dup.matchType,
                        });
                    }
                }
                return ok({
                    status: 'completed',
                    session_id: dup.entry.session_id,
                    outcome: 'completed',
                    reattached: true,
                    match_type: dup.matchType,
                    note: dup.entry.session_id
                        ? 'Matching session already completed; call session_inspect for full output.'
                        : 'Matching task already completed without a session_id.',
                });
            }
            if (dup.entry.status === 'stopped' && dup.matchType === 'idempotency_key') {
                return ok({
                    status: 'stopped',
                    session_id: dup.entry.session_id,
                    outcome: 'stopped',
                    reattached: true,
                    match_type: dup.matchType,
                    note: 'Matching session was stopped.',
                });
            }
            if (dup.entry.status === 'unknown' && dup.matchType === 'idempotency_key') {
                return ok({
                    status: 'unknown',
                    session_id: dup.entry.session_id,
                    outcome: 'timed_out',
                    reattached: true,
                    match_type: dup.matchType,
                    note: 'Matching task timed out before a session_id was returned; check session_list or use a new idempotency_key to retry.',
                });
            }
            const waited = dup.entry.session_id
                ? { session_id: dup.entry.session_id, outcome: null }
                : await inflight.wait(dup.entry.run_id, runnerTimeoutMs);
            if (waited.outcome) {
                if (!waited.outcome.ok) {
                    return fail(waited.outcome.error, waited.outcome.message, waited.outcome.hint, waited.outcome.data);
                }
                if (!args.steer) {
                    return ok({ ...waited.outcome.data, reattached: true, match_type: dup.matchType });
                }
            }
            const resolvedSid = waited.session_id ? normalizeSessionId(waited.session_id) : null;
            if (isOwned && resolvedSid && !ownerStore.owns(resolvedSid) && !localInFlightRuns.has(dup.entry.run_id)) {
                return fail('access_denied', 'Session is not owned by this seat.', 'Create a new session with exec without session_id.');
            }
            const latest = resolvedSid ? inflight.bySession(resolvedSid, ownerId) : null;
            if (latest && latest.status !== 'starting' && latest.status !== 'running') {
                if (latest.status === 'completed') {
                    const cachedOutcome = inflight.getOutcome(latest.run_id);
                    if (cachedOutcome?.ok && cachedOutcome.data.status !== 'running') {
                        return ok({ ...cachedOutcome.data, reattached: true, match_type: dup.matchType });
                    }
                    if (resolvedSid) {
                        const inspected = await sessionInspect({ session_id: resolvedSid, wait_sec: 0 });
                        if (inspected.ok) {
                            return ok({
                                status: inspected.data.blocked ? 'blocked' : 'completed',
                                session_id: resolvedSid,
                                outcome: 'completed',
                                answer: inspected.data.answer ?? null,
                                blocked: Boolean(inspected.data.blocked),
                                error: inspected.data.error ?? null,
                                reattached: true,
                                match_type: dup.matchType,
                            });
                        }
                    }
                }
                return ok({
                    status: latest.status,
                    session_id: resolvedSid,
                    reattached: true,
                    match_type: dup.matchType,
                    note: `Matching session is already ${latest.status}.`,
                });
            }
            if (args.steer && resolvedSid && (!isOwned || ownerStore.owns(resolvedSid))) {
                const steered = await runner.run(config.asideBin, ['session', 'steer', ...hostArgs(), '--json', '--', resolvedSid, prompt], { timeoutMs: 15_000 });
                if (steered.code === 0 && !steered.timedOut) {
                    return ok({ status: 'steered', session_id: resolvedSid, reattached: true, match_type: dup.matchType });
                }
            }
            if (!resolvedSid) {
                return ok({
                    status: 'unknown',
                    session_id: null,
                    reattached: true,
                    match_type: dup.matchType,
                    note: 'Matching task has no confirmed session_id yet; check session_list or retry if no session was created.',
                });
            }
            return ok({
                status: 'running',
                session_id: resolvedSid,
                reattached: true,
                match_type: dup.matchType,
                poll_after_sec: DEFAULT_POLL_AFTER_SEC,
                next: 'Call session_inspect(session_id) after waiting; do not re-run exec for this task.',
                note: 'Matching session is already in flight; re-attached instead of spawning a duplicate.',
            });
        }
        const prereg = inflight.preregister({
            prompt,
            idempotency_key: args.idempotency_key,
            profile_id: profileId,
            owner_id: ownerId,
        });
        localInFlightRuns.add(prereg.run_id);
        let capturedSid = null;
        const cmdArgs = ['exec', '--host', config.host, '--permission', config.permission];
        if (config.model)
            cmdArgs.push('--model', config.model);
        if (config.effort)
            cmdArgs.push('--effort', config.effort);
        if (config.speed)
            cmdArgs.push('--speed', config.speed);
        if (config.incognito)
            cmdArgs.push('--incognito');
        if (config.agent)
            cmdArgs.push('--agent', config.agent);
        if (config.account)
            cmdArgs.push('--account', config.account);
        if (profileId)
            cmdArgs.push('--profile', profileId);
        if (args.title)
            cmdArgs.push('--title', args.title);
        cmdArgs.push('--timeout', `${cliTimeoutSec}s`, '--json', '--', prompt);
        const relay = createProgressRelay(opts?.onProgress);
        let res;
        try {
            res = await runner.run(config.asideBin, cmdArgs, {
                timeoutMs: runnerTimeoutMs,
                killOnTimeout: false,
                onStderrLine: relay.emit,
                onSessionId: (sid) => {
                    const norm = normalizeSessionId(sid);
                    if (!isValidSessionId(norm))
                        return;
                    if (isOwned && mentionsSessionIdInInput(norm, rawPrompt, args.title, args.idempotency_key))
                        return;
                    capturedSid = norm;
                    inflight.attach(prereg.run_id, norm);
                },
            });
        }
        finally {
            relay.stop();
            localInFlightRuns.delete(prereg.run_id);
        }
        const out = parseExecOutput(res, capturedSid);
        const finalSid = isOwned
            ? out.structured_session_id
            : (out.session_id ?? capturedSid);
        if (finalSid && (!isOwned || out.ok))
            inflight.attach(prereg.run_id, finalSid);
        if (!out.ok) {
            const errMessage = redactPublicOutput(out.error ?? 'aside exec failed', 400);
            const errHint = 'Check arguments or Aside daemon status.';
            const errData = finalSid ? { session_id: finalSid } : undefined;
            inflight.resolve(prereg.run_id, {
                ok: false,
                error: 'exec_failed',
                message: errMessage,
                hint: errHint,
                ...(errData ? { data: errData } : {}),
            });
            inflight.update(prereg.run_id, {
                ...(isOwned ? { session_id: null } : {}),
                status: 'error',
                finished_at: new Date().toISOString(),
                last_error: errMessage,
            });
            await fireDone(onDone, {
                run_id: prereg.run_id,
                session_id: finalSid,
                title: args.title ?? null,
                status: 'error',
                outcome: out.outcome,
                answer: null,
                error: errMessage,
                blocked: false,
                backgrounded: false,
            });
            return fail('exec_failed', errMessage, errHint, errData);
        }
        if (isOwned && finalSid) {
            const bound = ownerStore.bind(finalSid, prereg.run_id);
            if (!bound) {
                const errMessage = 'Failed to persist session ownership.';
                inflight.resolve(prereg.run_id, { ok: false, error: 'ownership_error', message: errMessage });
                inflight.update(prereg.run_id, {
                    status: 'error',
                    finished_at: new Date().toISOString(),
                    last_error: errMessage,
                });
                return fail('ownership_error', errMessage);
            }
        }
        if (out.timedOutBg) {
            if (!finalSid) {
                const unknownPayload = {
                    status: 'unknown',
                    session_id: null,
                    outcome: 'timed_out',
                    backgrounded: true,
                    timeout_sec: waitSec,
                    note: 'Task timed out before a session_id was returned; status is unknown. Check session_list or use a new idempotency_key if no session started.',
                };
                inflight.update(prereg.run_id, {
                    session_id: null,
                    status: 'unknown',
                    finished_at: new Date().toISOString(),
                });
                inflight.resolve(prereg.run_id, { ok: true, data: unknownPayload });
                return ok(unknownPayload);
            }
            inflight.update(prereg.run_id, {
                ...(isOwned ? { session_id: finalSid } : {}),
                status: 'running',
            });
            const bgPayload = {
                status: 'running',
                session_id: finalSid,
                outcome: 'timed_out',
                backgrounded: true,
                timeout_sec: waitSec,
                poll_after_sec: DEFAULT_POLL_AFTER_SEC,
                next: 'Call session_inspect(session_id) after waiting; do not re-run exec for this task.',
            };
            inflight.resolve(prereg.run_id, { ok: true, data: bgPayload });
            return ok(bgPayload);
        }
        const payload = boundExecPayload({
            status: out.status,
            session_id: finalSid,
            outcome: out.outcome,
            blocked: out.blocked,
            error: out.error,
        }, out.answer);
        inflight.resolve(prereg.run_id, { ok: true, data: payload });
        inflight.update(prereg.run_id, {
            ...(isOwned ? { session_id: finalSid } : {}),
            status: out.blocked ? 'error' : 'completed',
            finished_at: new Date().toISOString(),
        });
        await fireDone(onDone, {
            run_id: prereg.run_id,
            session_id: finalSid,
            title: args.title ?? null,
            status: out.blocked ? 'blocked' : 'completed',
            outcome: out.outcome,
            answer: out.answer,
            error: out.error,
            blocked: out.blocked,
            backgrounded: false,
        });
        return ok(payload);
    }
    function pruneStale(now = new Date()) {
        if (checkScopeReady())
            return 0;
        return inflight.prune(now, seatOwnerId(), ownedEntryFilter);
    }
    async function sweep(hook = onDone, now = new Date()) {
        const out = { done: [], pending: [], expired: [] };
        if (checkScopeReady())
            return out;
        const ownerId = seatOwnerId();
        for (const runId of inflight.expire(now, undefined, ownerId))
            out.expired.push(runId);
        for (const sid of inflight.expireActiveSessions(now, MAX_BG_AGE_MS, ownerId, ownedEntryFilter))
            out.expired.push(sid);
        const candidates = [
            ...inflight.active(ownerId),
            ...(hook ? inflight.pendingNotify(ownerId) : []),
        ];
        for (const entry of candidates) {
            const sid = entry.session_id ? normalizeSessionId(entry.session_id) : null;
            if (!sid)
                continue;
            if (isOwned && !ownerStore.owns(sid))
                continue;
            const inspected = await inspectRaw(sid);
            if (!inspected.ok) {
                inflight.update(entry.run_id, { last_error: redactPublicOutput(inspected.message, 200) }, now);
                out.pending.push(sid);
                continue;
            }
            const data = inspected.data;
            const statusKind = classifySessionStatus(data.status);
            const queuedCount = Number(data.queued_count ?? 0);
            if (statusKind === 'pending' || queuedCount > 0) {
                out.pending.push(sid);
                continue;
            }
            if (statusKind === 'unknown') {
                const msg = `Unrecognized session status: ${String(data.status || 'unknown')}`;
                inflight.update(entry.run_id, { last_error: redactPublicOutput(msg, 200) }, now);
                logger?.warn({ event: 'sweep_unknown_status', session_id: sid, status: data.status });
                out.pending.push(sid);
                continue;
            }
            if (statusKind === 'stopped') {
                inflight.update(entry.run_id, {
                    status: 'stopped',
                    finished_at: entry.finished_at ?? now.toISOString(),
                    notify_pending: false,
                }, now);
                out.done.push(sid);
                continue;
            }
            const blocked = Boolean(data.blocked);
            const rawErrText = typeof data.error === 'string' && data.error && data.error !== 'None'
                ? redactPublicOutput(data.error, 400)
                : null;
            const errText = rawErrText ?? (statusKind === 'error' ? `Session ended with status: ${data.status}` : null);
            const answer = typeof data.answer === 'string' ? data.answer : null;
            const doneStatus = statusKind === 'error' || Boolean(rawErrText)
                ? 'error'
                : blocked
                    ? 'blocked'
                    : 'completed';
            const event = {
                run_id: entry.run_id,
                session_id: sid,
                title: data.title ?? null,
                status: doneStatus,
                outcome: statusKind === 'error' ? 'errored' : doneStatus,
                answer,
                error: errText,
                blocked,
                backgrounded: true,
            };
            const handled = await fireDone(hook, event);
            if (!handled) {
                inflight.update(entry.run_id, { notify_pending: true }, now);
                out.pending.push(sid);
                continue;
            }
            if (doneStatus === 'completed') {
                inflight.resolve(entry.run_id, {
                    ok: true,
                    data: boundExecPayload({
                        status: doneStatus,
                        session_id: sid,
                        outcome: doneStatus,
                        blocked,
                        error: errText,
                    }, answer),
                });
            }
            inflight.update(entry.run_id, {
                status: doneStatus === 'completed' ? 'completed' : 'error',
                finished_at: entry.finished_at ?? now.toISOString(),
                last_error: errText ?? undefined,
                notify_pending: false,
            }, now);
            out.done.push(sid);
        }
        inflight.prune(now, ownerId, ownedEntryFilter);
        return out;
    }
    async function memorySearch(args) {
        if (!config.allowMemory) {
            return fail('access_denied', 'Memory tools are disabled by default. Set ASIDE_COCKPIT_ALLOW_MEMORY=true to opt in.');
        }
        if (!Array.isArray(args.queries) || args.queries.length < 1 || args.queries.length > 3) {
            return fail('invalid_input', 'queries must contain 1 to 3 non-empty strings.');
        }
        const maxResults = Math.min(10, Math.max(1, Math.trunc(args.max_results ?? 5)));
        const fetchLimit = config.memoryDenyPaths.length > 0 ? 10 : maxResults;
        const perQuery = await Promise.all(args.queries.map(async (q) => {
            const query = q.trim();
            if (!query)
                return { ok: false, error: 'empty query', hits: [] };
            const cmdArgs = ['memory', 'search', '--json', '-n', String(fetchLimit)];
            if (config.account)
                cmdArgs.push('--account', config.account);
            cmdArgs.push('--', query);
            const res = await runner.run(config.asideBin, cmdArgs, { timeoutMs: 15_000 });
            if (res.code !== 0 || res.timedOut) {
                return { ok: false, error: cliErrorMessage('aside memory search failed', res), hits: [] };
            }
            const hasDenyPolicy = config.memoryDenyPaths.length > 0;
            const hits = parseMemorySearch(res.stdout, query, { requirePath: hasDenyPolicy }).filter((hit) => {
                if (hasDenyPolicy && !hasVerifiableMemoryPath(hit.path))
                    return false;
                return !isMemoryPathDenied(hit.path, config.memoryDenyPaths);
            });
            return { ok: true, hits };
        }));
        if (!perQuery.some((r) => r.ok)) {
            return fail('aside_cli_error', perQuery[0]?.error ?? 'aside memory search failed');
        }
        const results = mergeMemoryResults(perQuery.filter((r) => r.ok).map((r) => r.hits), maxResults);
        return ok({
            queries: args.queries,
            max_results: maxResults,
            results,
        });
    }
    async function memoryRead(args) {
        if (!config.allowMemory) {
            return fail('access_denied', 'Memory tools are disabled by default. Set ASIDE_COCKPIT_ALLOW_MEMORY=true to opt in.');
        }
        const path = args.path?.trim() ?? '';
        if (!path || path.includes('\0') || path.replace(/\\/g, '/').split('/').includes('..')) {
            return fail('invalid_path', 'path must be a non-empty memory file path without "..".', 'Pass a path returned by memory_search.');
        }
        if (isMemoryPathDenied(path, config.memoryDenyPaths)) {
            return fail('access_denied', 'Memory path is blocked by server policy.', 'Adjust ASIDE_COCKPIT_MEMORY_DENY or choose another path.');
        }
        const cmdArgs = ['memory', 'show'];
        if (config.account)
            cmdArgs.push('--account', config.account);
        cmdArgs.push('--', path);
        const res = await runner.run(config.asideBin, cmdArgs, { timeoutMs: 15_000 });
        if (res.code !== 0 || res.timedOut) {
            return fail('aside_cli_error', cliErrorMessage('aside memory show failed', res), 'Verify the file path via memory_search.');
        }
        if (args.offset === undefined && args.limit === undefined) {
            return ok({
                path,
                content: res.stdout,
            });
        }
        const raw = res.stdout;
        const normalized = raw.endsWith('\r\n') ? raw.slice(0, -2) : raw.endsWith('\n') ? raw.slice(0, -1) : raw;
        const lines = raw === '' ? [] : normalized.split(/\r?\n/);
        const totalLines = lines.length;
        const startLine = args.offset !== undefined && Number.isFinite(args.offset)
            ? Math.max(1, Math.trunc(args.offset))
            : 1;
        const maxLines = args.limit !== undefined && Number.isFinite(args.limit)
            ? Math.min(10000, Math.max(1, Math.trunc(args.limit)))
            : undefined;
        const startIdx = startLine - 1;
        const slice = maxLines !== undefined ? lines.slice(startIdx, startIdx + maxLines) : lines.slice(startIdx);
        const hasMore = startIdx + slice.length < totalLines;
        const nextOffset = startLine + slice.length;
        return ok({
            path,
            content: slice.join('\n'),
            offset: startLine,
            total_lines: totalLines,
            ...(hasMore ? { truncated: true, next_offset: nextOffset } : {}),
        });
    }
    async function historySearch(args = {}) {
        const limit = Math.min(100, Math.max(1, Math.trunc(args.limit ?? 20)));
        const buildArgs = (query) => {
            const cmdArgs = ['history', 'search'];
            if (config.account)
                cmdArgs.push('--account', config.account);
            if (args.from)
                cmdArgs.push('--from', args.from);
            if (args.to)
                cmdArgs.push('--to', args.to);
            if (args.app)
                cmdArgs.push('--app', args.app);
            if (args.domain)
                cmdArgs.push('--domain', args.domain);
            cmdArgs.push('-n', String(limit));
            if (args.offset !== undefined)
                cmdArgs.push('--offset', String(Math.max(0, Math.trunc(args.offset))));
            if (query)
                cmdArgs.push('--', query);
            return cmdArgs;
        };
        const queries = Array.isArray(args.queries)
            ? args.queries.map((q) => q.trim()).filter(Boolean).slice(0, 3)
            : [];
        if (queries.length <= 1) {
            const res = await runner.run(config.asideBin, buildArgs(queries[0]), { timeoutMs: 15_000 });
            if (res.code !== 0 || res.timedOut) {
                return fail('aside_cli_error', cliErrorMessage('aside history search failed', res), 'Ensure Context Awareness is enabled in Aside.');
            }
            return ok({
                ...parseHistorySearch(res.stdout),
                limit,
            });
        }
        const perQuery = await Promise.all(queries.map(async (q) => {
            const res = await runner.run(config.asideBin, buildArgs(q), { timeoutMs: 15_000 });
            if (res.code !== 0 || res.timedOut) {
                return { ok: false, error: cliErrorMessage('aside history search failed', res) };
            }
            return { ok: true, parsed: parseHistorySearch(res.stdout) };
        }));
        const successes = perQuery.filter((r) => r.ok);
        if (successes.length === 0) {
            return fail('aside_cli_error', perQuery[0]?.ok === false ? perQuery[0].error : 'aside history search failed', 'Ensure Context Awareness is enabled in Aside.');
        }
        return ok({
            ...mergeHistorySearchResults(successes.map((s) => s.parsed), limit),
            queries,
            limit,
        });
    }
    async function historyRead(args) {
        if (!Array.isArray(args.ids) || args.ids.length < 1 || args.ids.length > 20) {
            return fail('invalid_input', 'ids must contain 1 to 20 history ids.');
        }
        const cleanIds = args.ids.map((id) => id.trim()).filter(Boolean);
        if (cleanIds.length === 0) {
            return fail('invalid_input', 'ids must contain non-empty history ids.');
        }
        const cmdArgs = ['history', 'read'];
        if (config.account)
            cmdArgs.push('--account', config.account);
        if (args.match)
            cmdArgs.push('--match', args.match);
        if (args.context_lines !== undefined)
            cmdArgs.push('--context-lines', String(Math.min(100, Math.max(0, Math.trunc(args.context_lines)))));
        if (args.offset !== undefined)
            cmdArgs.push('--offset', String(Math.max(0, Math.trunc(args.offset))));
        cmdArgs.push('--', ...cleanIds);
        const res = await runner.run(config.asideBin, cmdArgs, { timeoutMs: 15_000 });
        if (res.code !== 0 || res.timedOut) {
            return fail('aside_cli_error', cliErrorMessage('aside history read failed', res), 'Pass valid event/summary ids from history_search.');
        }
        return ok({
            ...parseHistoryRead(res.stdout, cleanIds),
        });
    }
    return {
        execTask,
        browserProfiles,
        sessionList,
        sessionInspect,
        sessionStop,
        memorySearch,
        memoryRead,
        historySearch,
        historyRead,
        sweep,
        pruneStale,
    };
}
