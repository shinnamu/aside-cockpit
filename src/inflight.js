import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { redactPublicOutput } from './log.js';
import { isValidSessionId, normalizeSessionId } from './parse.js';
const ACTIVE_WINDOW_MS = 120_000;
const IDEM_TTL_MS = 30 * 60_000;
export const MAX_BG_AGE_MS = 6 * 3600_000;
const PRUNE_AGE_MS = 24 * 3600_000;
const ACTIVE = new Set(['starting', 'running']);
const OWNER_ID_RE = /^own_[a-f0-9]{32,64}$/;
export function newRunId() {
    return `run_${randomBytes(6).toString('hex')}`;
}
export function isValidOwnerId(raw) {
    return typeof raw === 'string' && OWNER_ID_RE.test(raw);
}
function equalOwnerId(a, b) {
    if (!a || !b)
        return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}
function isPlainObject(val) {
    return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}
export class SessionOwnerStore {
    filePath;
    ownerId = null;
    loadError = null;
    sessions = new Map();
    constructor(filePath) {
        this.filePath = typeof filePath === 'string' ? filePath.trim() : '';
        if (!this.filePath) {
            this.loadError = 'Invalid session ownership store path.';
            return;
        }
        let raw;
        try {
            raw = readFileSync(this.filePath, 'utf8');
        }
        catch (err) {
            if (err?.code === 'ENOENT') {
                const freshOwnerId = `own_${randomBytes(24).toString('hex')}`;
                if (!this.writeSnapshot(freshOwnerId, this.sessions)) {
                    this.loadError = 'Failed to initialize session ownership store.';
                    return;
                }
                this.ownerId = freshOwnerId;
                return;
            }
            this.loadError = 'Failed to read session ownership store.';
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            this.loadError = 'Corrupt JSON in session ownership store.';
            return;
        }
        if (!isPlainObject(parsed)) {
            this.loadError = 'Invalid session ownership store structure.';
            return;
        }
        if (parsed.version !== 1) {
            this.loadError = 'Unsupported session ownership store version.';
            return;
        }
        if (!isValidOwnerId(parsed.owner_id)) {
            this.loadError = 'Invalid owner identity in session ownership store.';
            return;
        }
        if (!isPlainObject(parsed.sessions)) {
            this.loadError = 'Invalid sessions map in session ownership store.';
            return;
        }
        const fileOwnerId = parsed.owner_id;
        for (const [rawKey, rawVal] of Object.entries(parsed.sessions)) {
            if (!isPlainObject(rawVal))
                continue;
            const normKey = normalizeSessionId(rawKey);
            if (rawKey !== normKey || !isValidSessionId(normKey))
                continue;
            if (typeof rawVal.session_id !== 'string' || normalizeSessionId(rawVal.session_id) !== normKey)
                continue;
            if (!isValidOwnerId(rawVal.owner_id) || !equalOwnerId(rawVal.owner_id, fileOwnerId))
                continue;
            if (typeof rawVal.created_at !== 'string' || !Number.isFinite(Date.parse(rawVal.created_at)))
                continue;
            this.sessions.set(normKey, {
                session_id: normKey,
                owner_id: fileOwnerId,
                ...(typeof rawVal.run_id === 'string' && rawVal.run_id ? { run_id: rawVal.run_id } : {}),
                created_at: rawVal.created_at,
            });
        }
        this.ownerId = fileOwnerId;
    }
    writeSnapshot(ownerId, sessions) {
        const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
        try {
            mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
            const payload = {
                version: 1,
                owner_id: ownerId,
                sessions: Object.fromEntries(sessions),
            };
            writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
            renameSync(tmp, this.filePath);
            return true;
        }
        catch {
            try {
                unlinkSync(tmp);
            }
            catch { }
            return false;
        }
    }
    isReady() {
        return this.loadError === null && this.ownerId !== null;
    }
    error() {
        return this.loadError;
    }
    getOwnerId() {
        return this.isReady() ? this.ownerId : null;
    }
    count() {
        return this.isReady() ? this.sessions.size : 0;
    }
    owns(sessionId) {
        if (!this.isReady() || !this.ownerId)
            return false;
        const norm = normalizeSessionId(sessionId);
        if (!isValidSessionId(norm))
            return false;
        const rec = this.sessions.get(norm);
        return Boolean(rec && equalOwnerId(rec.owner_id, this.ownerId));
    }
    bind(sessionId, runId, now = new Date()) {
        if (!this.isReady() || !this.ownerId)
            return false;
        const norm = normalizeSessionId(sessionId);
        if (!isValidSessionId(norm))
            return false;
        const rec = {
            session_id: norm,
            owner_id: this.ownerId,
            ...(runId ? { run_id: runId } : {}),
            created_at: now.toISOString(),
        };
        const next = new Map(this.sessions);
        next.set(norm, rec);
        if (!this.writeSnapshot(this.ownerId, next))
            return false;
        this.sessions.set(norm, rec);
        return true;
    }
}
export function normalizePrompt(prompt) {
    return prompt.trim().toLowerCase().replace(/\s+/g, ' ').trim();
}
export function hashPrompt(prompt, profileId) {
    const norm = normalizePrompt(prompt);
    if (!norm)
        return '';
    const profile = profileId?.trim() ?? '';
    return createHash('sha256').update(profile).update('\0').update(norm).digest('hex');
}
export class Inflight {
    filePath;
    entries = new Map();
    waiters = new Map();
    outcomes = new Map();
    constructor(filePath) {
        this.filePath = filePath;
        if (!filePath || !existsSync(filePath))
            return;
        try {
            const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
            for (const [k, v] of Object.entries(parsed?.entries ?? {})) {
                if (!v || typeof v !== 'object' || typeof v.run_id !== 'string')
                    continue;
                const promptHash = typeof v.prompt_hash === 'string' ? v.prompt_hash : '';
                const entry = {
                    run_id: v.run_id,
                    session_id: typeof v.session_id === 'string' ? v.session_id : null,
                    ...(isValidOwnerId(v.owner_id) ? { owner_id: v.owner_id } : {}),
                    ...(typeof v.idempotency_key === 'string' ? { idempotency_key: v.idempotency_key } : {}),
                    prompt_hash: promptHash,
                    status: (typeof v.status === 'string' ? v.status : 'expired'),
                    started_at: typeof v.started_at === 'string' ? v.started_at : '',
                    updated_at: typeof v.updated_at === 'string' ? v.updated_at : '',
                    ...(typeof v.finished_at === 'string' ? { finished_at: v.finished_at } : {}),
                    ...(typeof v.last_error === 'string' ? { last_error: redactPublicOutput(v.last_error, 400) } : {}),
                    ...(v.notify_pending === true ? { notify_pending: true } : {}),
                };
                this.entries.set(k, entry);
            }
        }
        catch { }
    }
    persist() {
        if (!this.filePath)
            return;
        try {
            mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
            const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
            writeFileSync(tmp, JSON.stringify({ version: 1, entries: Object.fromEntries(this.entries) }, null, 2) + '\n', { mode: 0o600 });
            renameSync(tmp, this.filePath);
        }
        catch { }
    }
    notify(runId, res) {
        const list = this.waiters.get(runId);
        if (!list)
            return;
        this.waiters.delete(runId);
        for (const fn of list)
            fn(res);
    }
    terminalOutcome(e) {
        if (this.outcomes.has(e.run_id))
            return this.outcomes.get(e.run_id) ?? null;
        if (e.status === 'error') {
            const msg = e.last_error ? redactPublicOutput(e.last_error, 400) : 'aside exec failed';
            return { ok: false, error: 'exec_failed', message: msg, ...(e.session_id ? { data: { session_id: e.session_id } } : {}) };
        }
        return null;
    }
    getOutcome(runId) {
        return this.outcomes.get(runId) ?? null;
    }
    preregister(opts) {
        const now = opts.now ?? new Date();
        this.expire(now, ACTIVE_WINDOW_MS, opts.owner_id);
        const iso = now.toISOString();
        const entry = {
            run_id: newRunId(),
            session_id: null,
            ...(opts.owner_id && isValidOwnerId(opts.owner_id) ? { owner_id: opts.owner_id } : {}),
            ...(opts.idempotency_key ? { idempotency_key: opts.idempotency_key } : {}),
            prompt_hash: hashPrompt(opts.prompt, opts.profile_id),
            status: 'starting',
            started_at: iso,
            updated_at: iso,
        };
        this.entries.set(entry.run_id, entry);
        this.persist();
        return { ...entry };
    }
    attach(runId, sessionId, now = new Date()) {
        const e = this.entries.get(runId);
        if (!e)
            return null;
        if (!ACTIVE.has(e.status))
            return { ...e };
        if (!e.session_id)
            e.session_id = sessionId;
        if (e.status === 'starting')
            e.status = 'running';
        e.updated_at = now.toISOString();
        this.notify(runId, { session_id: e.session_id, outcome: null });
        this.persist();
        return { ...e };
    }
    resolve(runId, outcome) {
        const isRunning = Boolean(outcome?.ok && outcome.data.status === 'running');
        if (!isRunning)
            this.outcomes.set(runId, outcome);
        const sid = (outcome?.ok && typeof outcome.data.session_id === 'string' ? outcome.data.session_id : null) ?? this.entries.get(runId)?.session_id ?? null;
        this.notify(runId, { session_id: sid, outcome });
    }
    wait(runId, waitMs = 2000) {
        const cur = this.entries.get(runId);
        if (!cur)
            return Promise.resolve({ session_id: null, outcome: null });
        if (!ACTIVE.has(cur.status))
            return Promise.resolve({ session_id: cur.session_id, outcome: this.terminalOutcome(cur) });
        if (cur.session_id)
            return Promise.resolve({ session_id: cur.session_id, outcome: null });
        return new Promise((resolve) => {
            const done = (r) => {
                clearTimeout(timer);
                resolve(r);
            };
            const timer = setTimeout(() => {
                const list = this.waiters.get(runId);
                if (list) {
                    const idx = list.indexOf(done);
                    if (idx >= 0)
                        list.splice(idx, 1);
                    if (list.length === 0)
                        this.waiters.delete(runId);
                }
                const latest = this.entries.get(runId);
                resolve({ session_id: latest?.session_id ?? null, outcome: latest ? this.terminalOutcome(latest) : null });
            }, waitMs);
            timer.unref?.();
            const list = this.waiters.get(runId) ?? [];
            list.push(done);
            this.waiters.set(runId, list);
        });
    }
    match(opts) {
        const now = opts.now ?? new Date();
        const nowMs = now.getTime();
        this.expire(now, ACTIVE_WINDOW_MS, opts.owner_id);
        this.expireActiveSessions(now, MAX_BG_AGE_MS, opts.owner_id, opts.filter);
        const rawList = [...this.entries.values()].reverse();
        const list = opts.owner_id !== undefined
            ? rawList.filter((e) => equalOwnerId(e.owner_id, opts.owner_id))
            : rawList;
        const hash = hashPrompt(opts.prompt, opts.profile_id);
        if (opts.idempotency_key) {
            const ttl = opts.idempotencyTtlMs ?? IDEM_TTL_MS;
            for (const e of list) {
                if (e.idempotency_key !== opts.idempotency_key)
                    continue;
                const ts = Date.parse(e.started_at);
                if (ACTIVE.has(e.status)
                    || (Number.isFinite(ts) && nowMs - ts <= ttl && e.status !== 'error' && e.status !== 'expired')) {
                    if (e.prompt_hash && hash && e.prompt_hash !== hash) {
                        return { entry: { ...e }, matchType: 'idempotency_conflict' };
                    }
                    return { entry: { ...e }, matchType: 'idempotency_key' };
                }
            }
            return null;
        }
        if (!hash)
            return null;
        const win = opts.windowMs ?? ACTIVE_WINDOW_MS;
        for (const e of list) {
            if (!ACTIVE.has(e.status))
                continue;
            const ts = Date.parse(e.started_at);
            if (Number.isFinite(ts) && nowMs - ts <= win && e.prompt_hash === hash) {
                return { entry: { ...e }, matchType: 'exact_prompt' };
            }
        }
        return null;
    }
    bySession(sessionId, ownerId) {
        for (const e of [...this.entries.values()].reverse()) {
            if (e.session_id !== sessionId)
                continue;
            if (ownerId !== undefined && !equalOwnerId(e.owner_id, ownerId))
                continue;
            return { ...e };
        }
        return null;
    }
    track(sessionId, prompt, optsOrNow, profileId) {
        const resolvedOwner = optsOrNow instanceof Date ? undefined : optsOrNow?.owner_id;
        const forceNew = optsOrNow instanceof Date ? false : Boolean(optsOrNow?.forceNew);
        const existing = forceNew ? null : this.bySession(sessionId, resolvedOwner);
        if (existing && ACTIVE.has(existing.status))
            return existing;
        const now = optsOrNow instanceof Date ? optsOrNow : (optsOrNow?.now ?? new Date());
        const resolvedProfile = optsOrNow instanceof Date ? profileId : (optsOrNow?.profile_id ?? profileId);
        const resolvedRunId = optsOrNow instanceof Date ? undefined : optsOrNow?.run_id;
        const iso = now.toISOString();
        const entry = {
            run_id: resolvedRunId || newRunId(),
            session_id: sessionId,
            ...(resolvedOwner && isValidOwnerId(resolvedOwner) ? { owner_id: resolvedOwner } : {}),
            prompt_hash: hashPrompt(prompt, resolvedProfile),
            status: 'running',
            started_at: iso,
            updated_at: iso,
        };
        this.entries.set(entry.run_id, entry);
        this.persist();
        return { ...entry };
    }
    update(runId, patch, now = new Date()) {
        const e = this.entries.get(runId);
        if (!e)
            return null;
        if (patch.status === 'stopped')
            this.outcomes.delete(runId);
        const safePatch = patch.last_error !== undefined
            ? { ...patch, last_error: redactPublicOutput(patch.last_error, 400) }
            : patch;
        Object.assign(e, safePatch, { updated_at: now.toISOString() });
        if (e.notify_pending === false)
            delete e.notify_pending;
        if (!ACTIVE.has(e.status))
            this.notify(runId, { session_id: e.session_id, outcome: this.terminalOutcome(e) });
        this.persist();
        return { ...e };
    }
    updateSession(sessionId, patch, now = new Date(), ownerId) {
        let updated = null;
        for (const e of this.entries.values()) {
            if (e.session_id !== sessionId)
                continue;
            if (ownerId !== undefined && !equalOwnerId(e.owner_id, ownerId))
                continue;
            updated = this.update(e.run_id, patch, now);
        }
        return updated;
    }
    active(ownerId) {
        return [...this.entries.values()]
            .filter((e) => e.status === 'running' && Boolean(e.session_id) && (ownerId === undefined || equalOwnerId(e.owner_id, ownerId)))
            .map((e) => ({ ...e }));
    }
    pendingNotify(ownerId) {
        return [...this.entries.values()]
            .filter((e) => e.notify_pending === true && !ACTIVE.has(e.status) && Boolean(e.session_id) && (ownerId === undefined || equalOwnerId(e.owner_id, ownerId)))
            .map((e) => ({ ...e }));
    }
    hasWork(now = new Date(), ttlMs = ACTIVE_WINDOW_MS) {
        const nowMs = now.getTime();
        return [...this.entries.values()].some((e) => (e.status === 'running' && Boolean(e.session_id))
            || (e.notify_pending === true && Boolean(e.session_id))
            || (!e.session_id && ACTIVE.has(e.status) && nowMs - Date.parse(e.updated_at || e.started_at) > ttlMs)
            || (!ACTIVE.has(e.status) && !e.notify_pending && nowMs - Date.parse(e.updated_at || e.started_at) > PRUNE_AGE_MS));
    }
    expire(now = new Date(), ttlMs = ACTIVE_WINDOW_MS, ownerId) {
        const nowMs = now.getTime();
        const iso = now.toISOString();
        const expired = [];
        for (const e of this.entries.values()) {
            if (e.session_id || !ACTIVE.has(e.status))
                continue;
            if (ownerId !== undefined && !equalOwnerId(e.owner_id, ownerId))
                continue;
            if (nowMs - Date.parse(e.updated_at || e.started_at) > ttlMs) {
                e.status = e.status === 'starting' ? 'unknown' : 'expired';
                e.finished_at = iso;
                e.updated_at = iso;
                this.notify(e.run_id, { session_id: null, outcome: null });
                expired.push(e.run_id);
            }
        }
        if (expired.length > 0)
            this.persist();
        return expired;
    }
    expireActiveSessions(now = new Date(), maxBgAgeMs = MAX_BG_AGE_MS, ownerId, filter) {
        const nowMs = now.getTime();
        const iso = now.toISOString();
        const expired = [];
        let changed = false;
        for (const e of this.entries.values()) {
            if (ownerId !== undefined && !equalOwnerId(e.owner_id, ownerId))
                continue;
            if (filter && !filter(e))
                continue;
            if (e.session_id && ACTIVE.has(e.status)) {
                const ageMs = nowMs - Date.parse(e.started_at);
                if (Number.isFinite(ageMs) && ageMs > maxBgAgeMs) {
                    e.status = 'expired';
                    e.finished_at = iso;
                    e.updated_at = iso;
                    delete e.notify_pending;
                    this.notify(e.run_id, { session_id: e.session_id, outcome: null });
                    expired.push(e.session_id);
                    changed = true;
                }
                continue;
            }
            if (e.notify_pending === true && !ACTIVE.has(e.status)) {
                const refTs = Date.parse(e.finished_at || e.started_at);
                const ageMs = nowMs - refTs;
                if (!Number.isFinite(refTs) || ageMs > maxBgAgeMs) {
                    delete e.notify_pending;
                    e.updated_at = iso;
                    if (e.session_id)
                        expired.push(e.session_id);
                    changed = true;
                }
            }
        }
        if (changed)
            this.persist();
        return expired;
    }
    prune(now = new Date(), ownerId, filter) {
        this.expire(now, ACTIVE_WINDOW_MS, ownerId);
        this.expireActiveSessions(now, MAX_BG_AGE_MS, ownerId, filter);
        const nowMs = now.getTime();
        let removed = 0;
        for (const [k, e] of this.entries) {
            if (ACTIVE.has(e.status))
                continue;
            if (ownerId !== undefined && !equalOwnerId(e.owner_id, ownerId))
                continue;
            if (filter && !filter(e))
                continue;
            if (nowMs - Date.parse(e.updated_at || e.started_at) > PRUNE_AGE_MS) {
                this.entries.delete(k);
                this.waiters.delete(k);
                this.outcomes.delete(k);
                removed++;
            }
        }
        if (removed > 0)
            this.persist();
        return removed;
    }
}
