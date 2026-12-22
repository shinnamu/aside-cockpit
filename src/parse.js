const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const BLOCKED_TAG_RE = /(?:^|[\s(`])\[blocked\](?:$|[\s)`.,:!?;])/i;
const POLICY_BLOCK_RE = /blocked by this task['’]s permission policy/i;
const HISTORY_ID_RE = /⟨([^⟩]+)⟩/;
const HISTORY_MORE_TO_RE = /\[more:\s*to="([^"]+)"/i;
export function normalizeSessionId(sessionId) {
    return sessionId.trim().replace(/^\d{4}-\d{2}-\d{2}_/, '');
}
export function isValidSessionId(sessionId) {
    return SESSION_ID_RE.test(sessionId);
}
export function isValidProfileId(profileId) {
    return PROFILE_ID_RE.test(profileId);
}
export function safeJsonParse(raw) {
    const trimmed = raw.trim();
    if (!trimmed)
        return null;
    try {
        return JSON.parse(trimmed);
    }
    catch {
        return null;
    }
}
export function asRecord(val) {
    return val && typeof val === 'object' && !Array.isArray(val) ? val : null;
}
export function isBlockedAnswer(answer) {
    if (typeof answer !== 'string' || !answer.trim())
        return false;
    return BLOCKED_TAG_RE.test(answer) || POLICY_BLOCK_RE.test(answer);
}
export function parseBrowserProfiles(rawStdout) {
    const parsed = safeJsonParse(rawStdout);
    if (parsed === null)
        return null;
    const top = asRecord(parsed);
    const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray(top?.profiles)
            ? top.profiles
            : null;
    if (!arr)
        return null;
    const topHost = typeof top?.host === 'string' && top.host ? top.host : undefined;
    const profiles = [];
    for (const item of arr) {
        const rec = asRecord(item);
        if (!rec)
            continue;
        const id = typeof rec.profileId === 'string'
            ? rec.profileId
            : typeof rec.profile_id === 'string'
                ? rec.profile_id
                : '';
        if (!id)
            continue;
        const label = typeof rec.label === 'string' && rec.label ? rec.label : undefined;
        const host = typeof rec.host === 'string' && rec.host ? rec.host : topHost;
        profiles.push({
            profile_id: id,
            ...(label ? { label } : {}),
            connected: Boolean(rec.connected),
            ...(host ? { host } : {}),
        });
    }
    return {
        ...(topHost ? { host: topHost } : {}),
        profiles,
    };
}
function countQueueField(obj, arrKey, countKey) {
    const arr = obj[arrKey];
    if (Array.isArray(arr))
        return arr.length;
    const cnt = obj[countKey];
    return typeof cnt === 'number' && Number.isFinite(cnt) ? cnt : 0;
}
export function classifySessionStatus(raw) {
    const norm = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (norm === 'running' || norm === 'suspended' || norm === 'queued' || norm === 'starting')
        return 'pending';
    if (norm === 'idle' || norm === 'completed')
        return 'completed';
    if (norm === 'errored' || norm === 'error' || norm === 'failed')
        return 'error';
    if (norm === 'stopped' || norm === 'cancelled' || norm === 'canceled')
        return 'stopped';
    return 'unknown';
}
export function parseSessionList(rawStdout) {
    const parsed = safeJsonParse(rawStdout);
    if (parsed === null)
        return null;
    const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asRecord(parsed)?.sessions)
            ? asRecord(parsed).sessions
            : null;
    if (!arr)
        return null;
    const out = [];
    for (const item of arr) {
        const rec = asRecord(item);
        if (!rec)
            continue;
        const src = asRecord(rec.session) ?? rec;
        const id = typeof src.id === 'string' ? src.id : typeof src.session_id === 'string' ? src.session_id : '';
        if (!id)
            continue;
        const rawStatus = typeof src.status === 'string' ? src.status.trim() : '';
        out.push({
            session_id: id,
            ...(typeof src.title === 'string' && src.title ? { title: src.title } : {}),
            status: rawStatus || 'unknown',
            ...(typeof src.createdAt === 'string' ? { created_at: src.createdAt } : {}),
            ...(typeof src.updatedAt === 'string' ? { updated_at: src.updatedAt } : {}),
            queued_count: countQueueField(src, 'queuedMessages', 'queuedMessagesCount'),
            steering_count: countQueueField(src, 'steeringMessages', 'steeringMessagesCount'),
        });
    }
    out.sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')));
    return out;
}
export function parseSessionInspect(rawStdout, fallbackId) {
    const top = asRecord(safeJsonParse(rawStdout));
    if (!top)
        return null;
    const src = asRecord(top.session) ?? top;
    const id = typeof src.id === 'string'
        ? src.id
        : typeof src.session_id === 'string'
            ? src.session_id
            : fallbackId ?? '';
    if (!id)
        return null;
    const rawAnswer = top.answer ?? src.answer ?? null;
    const answer = typeof rawAnswer === 'string' ? rawAnswer : rawAnswer === null ? null : JSON.stringify(rawAnswer);
    const rawError = top.error ?? src.error ?? null;
    const error = typeof rawError === 'string' ? rawError : rawError === null ? null : JSON.stringify(rawError);
    const rawStatus = typeof src.status === 'string' ? src.status.trim() : '';
    return {
        session_id: id,
        ...(typeof src.title === 'string' && src.title ? { title: src.title } : {}),
        status: rawStatus || 'unknown',
        queued_count: countQueueField(src, 'queuedMessages', 'queuedMessagesCount'),
        steering_count: countQueueField(src, 'steeringMessages', 'steeringMessagesCount'),
        answer,
        error,
        blocked: isBlockedAnswer(answer),
        ...(typeof src.createdAt === 'string' ? { created_at: src.createdAt } : {}),
        ...(typeof src.updatedAt === 'string' ? { updated_at: src.updatedAt } : {}),
    };
}
export function parseMemorySearch(rawStdout, query, opts = {}) {
    const parsed = safeJsonParse(rawStdout);
    const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asRecord(parsed)?.results)
            ? asRecord(parsed).results
            : null;
    if (!list) {
        if (opts.requirePath)
            return [];
        const text = rawStdout.trim();
        return text ? [{ path: '', excerpt: text, query }] : [];
    }
    const hits = [];
    for (const item of list) {
        const rec = asRecord(item);
        if (!rec)
            continue;
        const path = typeof rec.path === 'string' ? rec.path.trim() : '';
        if (opts.requirePath && !path)
            continue;
        const excerpt = typeof rec.excerpt === 'string' ? rec.excerpt : typeof rec.snippet === 'string' ? rec.snippet : '';
        const score = typeof rec.relevance === 'number'
            ? rec.relevance
            : typeof rec.score === 'number'
                ? rec.score
                : undefined;
        hits.push({
            path,
            ...(typeof rec.title === 'string' && rec.title ? { title: rec.title } : {}),
            ...(Array.isArray(rec.headings) ? { headings: rec.headings.map(String) } : {}),
            excerpt,
            ...(typeof rec.line === 'number' ? { line: rec.line } : {}),
            ...(typeof rec.lineEnd === 'number' ? { line_end: rec.lineEnd } : {}),
            ...(score !== undefined ? { score } : {}),
            ...(typeof rec.chunkId === 'string' ? { chunk_id: rec.chunkId } : {}),
            query,
        });
    }
    return hits;
}
export function mergeMemoryResults(groups, maxResults) {
    const byKey = new Map();
    for (const group of groups) {
        for (const hit of group.slice(0, maxResults)) {
            const key = hit.chunk_id || `${hit.path}:${hit.line ?? 0}:${hit.excerpt.slice(0, 60)}`;
            const existing = byKey.get(key);
            if (!existing || (hit.score ?? 0) > (existing.score ?? 0)) {
                byKey.set(key, hit);
            }
        }
    }
    return [...byKey.values()]
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
        .slice(0, Math.max(1, maxResults * 3));
}
export function parseHistorySearch(rawStdout) {
    const raw_text = rawStdout.trim();
    const entries = [];
    let next_to;
    for (const rawLine of raw_text.split('\n')) {
        const line = rawLine.trimEnd();
        if (!line.trim())
            continue;
        const more = HISTORY_MORE_TO_RE.exec(line);
        if (more) {
            next_to = more[1];
            continue;
        }
        const idMatch = HISTORY_ID_RE.exec(line);
        if (idMatch) {
            entries.push({ id: idMatch[1], line: line.trim() });
        }
    }
    return {
        entries,
        ...(next_to ? { next_to } : {}),
        raw_text,
    };
}
export function mergeHistorySearchResults(groups, limit) {
    const seen = new Set();
    const entries = [];
    const rawParts = [];
    const cursors = groups.map(() => 0);
    for (const g of groups) {
        if (g.raw_text)
            rawParts.push(g.raw_text);
    }
    let progressed = true;
    while (entries.length < limit && progressed) {
        progressed = false;
        for (let i = 0; i < groups.length && entries.length < limit; i++) {
            const list = groups[i].entries;
            while (cursors[i] < list.length) {
                const entry = list[cursors[i]++];
                const key = entry.id ?? entry.line;
                if (seen.has(key))
                    continue;
                seen.add(key);
                entries.push(entry);
                progressed = true;
                break;
            }
        }
    }
    return {
        entries,
        raw_text: rawParts.join('\n\n'),
    };
}
export function parseHistoryRead(rawStdout, requestedIds) {
    const raw_text = rawStdout.trim();
    if (!raw_text)
        return { items: [], raw_text: '' };
    const lines = raw_text.split('\n');
    const items = [];
    let currentId;
    let buf = [];
    for (const line of lines) {
        const m = /^⟨([^⟩]+)⟩/.exec(line.trim());
        if (m) {
            if (buf.length > 0) {
                items.push({ ...(currentId ? { id: currentId } : {}), text: buf.join('\n').trimEnd() });
            }
            currentId = m[1];
            buf = [line];
        }
        else {
            buf.push(line);
        }
    }
    if (buf.length > 0) {
        const fallback = currentId ?? (requestedIds.length === 1 ? requestedIds[0] : undefined);
        items.push({ ...(fallback ? { id: fallback } : {}), text: buf.join('\n').trimEnd() });
    }
    return { items, raw_text };
}
export function extractSessionId(text) {
    const patterns = [
        /"session"\s*:\s*\{[^}]*"id"\s*:\s*"([A-Za-z0-9_-]{8,128})"/,
        /"session_id"\s*:\s*"([A-Za-z0-9_-]{8,128})"/,
        /\bsession(?:_id)?\s*[:=]\s*([A-Za-z0-9_-]{8,128})\b/i,
        /\b(ses_[A-Za-z0-9]{4,64})\b/,
    ];
    for (const re of patterns) {
        const m = re.exec(text);
        if (m?.[1] && isValidSessionId(m[1]))
            return normalizeSessionId(m[1]);
    }
    return null;
}
