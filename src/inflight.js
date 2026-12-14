import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const ACTIVE_WINDOW_MS = 120_000;
const IDEM_TTL_MS = 30 * 60_000;
const PRUNE_AGE_MS = 24 * 3600_000;
const ACTIVE = new Set(['starting', 'running']);
export function normalizePrompt(prompt) {
    return prompt.trim().toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 500);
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
                if (v && typeof v === 'object' && typeof v.run_id === 'string')
                    this.entries.set(k, v);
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
        if (e.cached_result)
            return { ok: true, data: e.cached_result };
        if (e.status === 'error') {
            return { ok: false, error: 'exec_failed', message: e.last_error ?? 'aside exec failed', ...(e.session_id ? { data: { session_id: e.session_id } } : {}) };
        }
        return null;
    }
    preregister(opts) {
        const now = opts.now ?? new Date();
        this.expire(now);
        const iso = now.toISOString();
        const entry = {
            run_id: `run_${randomBytes(6).toString('hex')}`,
            session_id: null,
            ...(opts.idempotency_key ? { idempotency_key: opts.idempotency_key } : {}),
            prompt_norm: normalizePrompt(opts.prompt),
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
        const nowMs = (opts.now ?? new Date()).getTime();
        const list = [...this.entries.values()].reverse();
        if (opts.idempotency_key) {
            const ttl = opts.idempotencyTtlMs ?? IDEM_TTL_MS;
            for (const e of list) {
                if (e.idempotency_key !== opts.idempotency_key)
                    continue;
                const ts = Date.parse(e.started_at);
                if (ACTIVE.has(e.status) || (Number.isFinite(ts) && nowMs - ts <= ttl && e.status !== 'error' && e.status !== 'expired')) {
                    return { entry: { ...e }, matchType: 'idempotency_key' };
                }
            }
        }
        const norm = normalizePrompt(opts.prompt);
        if (!norm)
            return null;
        const win = opts.windowMs ?? ACTIVE_WINDOW_MS;
        for (const e of list) {
            if (!ACTIVE.has(e.status))
                continue;
            const ts = Date.parse(e.started_at);
            if (Number.isFinite(ts) && nowMs - ts <= win && e.prompt_norm === norm) {
                return { entry: { ...e }, matchType: 'exact_prompt' };
            }
        }
        return null;
    }
    bySession(sessionId) {
        for (const e of [...this.entries.values()].reverse()) {
            if (e.session_id === sessionId)
                return { ...e };
        }
        return null;
    }
    track(sessionId, prompt, now = new Date()) {
        const existing = this.bySession(sessionId);
        if (existing && ACTIVE.has(existing.status))
            return existing;
        const iso = now.toISOString();
        const entry = {
            run_id: `run_${randomBytes(6).toString('hex')}`,
            session_id: sessionId,
            prompt_norm: normalizePrompt(prompt),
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
        Object.assign(e, patch, { updated_at: now.toISOString() });
        if (!ACTIVE.has(e.status))
            this.notify(runId, { session_id: e.session_id, outcome: this.terminalOutcome(e) });
        this.persist();
        return { ...e };
    }
    updateSession(sessionId, patch, now = new Date()) {
        let updated = null;
        for (const e of this.entries.values()) {
            if (e.session_id === sessionId)
                updated = this.update(e.run_id, patch, now);
        }
        return updated;
    }
    active() {
        return [...this.entries.values()].filter((e) => e.status === 'running' && Boolean(e.session_id)).map((e) => ({ ...e }));
    }
    hasWork(now = new Date(), ttlMs = ACTIVE_WINDOW_MS) {
        const nowMs = now.getTime();
        return [...this.entries.values()].some((e) => (e.status === 'running' && Boolean(e.session_id))
            || (!e.session_id && ACTIVE.has(e.status) && nowMs - Date.parse(e.updated_at || e.started_at) > ttlMs));
    }
    expire(now = new Date(), ttlMs = ACTIVE_WINDOW_MS) {
        const nowMs = now.getTime();
        const iso = now.toISOString();
        const expired = [];
        for (const e of this.entries.values()) {
            if (e.session_id || !ACTIVE.has(e.status))
                continue;
            if (nowMs - Date.parse(e.updated_at || e.started_at) > ttlMs) {
                e.status = 'expired';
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
    prune(now = new Date()) {
        this.expire(now);
        const nowMs = now.getTime();
        let removed = 0;
        for (const [k, e] of this.entries) {
            if (ACTIVE.has(e.status))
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
