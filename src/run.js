import { spawn } from 'node:child_process';
import { extractSessionId } from './parse.js';
const DEFAULT_MAX_OUTPUT = 2 * 1024 * 1024;
const MAX_STDERR_LINE_BUF = 64 * 1024;
export const CHILD_ENV_ALLOWLIST = new Set([
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'USERPROFILE',
    'SystemRoot',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
    'SHELL',
    'TERM',
    'NO_COLOR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
    'XDG_CACHE_HOME',
    'XDG_RUNTIME_DIR',
    'ASIDE_HOME',
]);
function isAllowedEnvKey(key) {
    const upper = key.toUpperCase();
    return CHILD_ENV_ALLOWLIST.has(key) || upper === 'PATH' || upper === 'SYSTEMROOT';
}
export function sanitizeChildEnv(env, extraEnv) {
    const clean = {};
    if (env) {
        for (const [key, value] of Object.entries(env)) {
            if (value === undefined)
                continue;
            if (isAllowedEnvKey(key))
                clean[key] = value;
        }
    }
    if (extraEnv) {
        for (const [key, value] of Object.entries(extraEnv)) {
            if (value === undefined)
                continue;
            clean[key] = value;
        }
    }
    return clean;
}
export function createRunner(defaultEnv, defaultExtraEnv) {
    const safeDefaultEnv = sanitizeChildEnv(defaultEnv, defaultExtraEnv);
    return {
        run(cmd, args, opts = {}) {
            const timeoutMs = opts.timeoutMs ?? 20_000;
            const maxOutput = opts.maxOutput ?? DEFAULT_MAX_OUTPUT;
            const killOnTimeout = opts.killOnTimeout ?? true;
            const env = opts.env || opts.extraEnv
                ? sanitizeChildEnv(opts.env ?? defaultEnv, { ...defaultExtraEnv, ...opts.extraEnv })
                : safeDefaultEnv;
            return new Promise((resolve) => {
                let settled = false;
                let stdout = '';
                let stderr = '';
                let stderrBuf = '';
                let stderrLineTruncated = false;
                let seenSessionId = false;
                const child = spawn(cmd, args, {
                    stdio: ['ignore', 'pipe', 'pipe'],
                    env,
                });
                const finish = (res) => {
                    if (settled)
                        return;
                    settled = true;
                    clearTimeout(timer);
                    resolve(res);
                };
                const appendCapped = (cur, chunk) => {
                    if (cur.length >= maxOutput)
                        return cur;
                    const room = maxOutput - cur.length;
                    return cur + (chunk.length > room ? chunk.slice(0, room) : chunk);
                };
                const emitSession = (text) => {
                    if (seenSessionId || !opts.onSessionId)
                        return;
                    const sid = extractSessionId(text);
                    if (sid) {
                        seenSessionId = true;
                        opts.onSessionId(sid);
                    }
                };
                const appendStderrLineChunk = (chunk) => {
                    if (stderrLineTruncated || !chunk)
                        return;
                    const room = MAX_STDERR_LINE_BUF - stderrBuf.length;
                    if (room <= 0) {
                        stderrLineTruncated = true;
                        return;
                    }
                    if (chunk.length > room) {
                        stderrBuf += chunk.slice(0, room);
                        stderrLineTruncated = true;
                    }
                    else {
                        stderrBuf += chunk;
                    }
                };
                child.stdout?.on('data', (d) => {
                    const text = d.toString('utf8');
                    stdout = appendCapped(stdout, text);
                    emitSession(stdout.length <= 65_536 ? stdout : stdout.slice(-8192));
                });
                child.stderr?.on('data', (d) => {
                    const text = d.toString('utf8');
                    stderr = appendCapped(stderr, text);
                    let pos = 0;
                    let nl = text.indexOf('\n', pos);
                    while (nl >= 0) {
                        appendStderrLineChunk(text.slice(pos, nl));
                        const line = stderrBuf.trim();
                        stderrBuf = '';
                        stderrLineTruncated = false;
                        if (line) {
                            opts.onStderrLine?.(line);
                            emitSession(line);
                        }
                        pos = nl + 1;
                        nl = text.indexOf('\n', pos);
                    }
                    appendStderrLineChunk(text.slice(pos));
                });
                child.once('error', (err) => {
                    finish({
                        code: 1,
                        signal: null,
                        stdout,
                        stderr: stderr ? `${stderr}\n${err.message}` : err.message,
                        timedOut: false,
                    });
                });
                child.once('close', (code, signal) => {
                    if (stderrBuf.trim()) {
                        const line = stderrBuf.trim();
                        opts.onStderrLine?.(line);
                        emitSession(line);
                    }
                    finish({ code, signal, stdout, stderr, timedOut: false });
                });
                const timer = setTimeout(() => {
                    if (killOnTimeout) {
                        try {
                            child.kill('SIGTERM');
                        }
                        catch { }
                        setTimeout(() => {
                            try {
                                child.kill('SIGKILL');
                            }
                            catch { }
                        }, 400).unref?.();
                    }
                    else {
                        child.unref();
                    }
                    finish({ code: null, signal: null, stdout, stderr, timedOut: true });
                }, timeoutMs);
                timer.unref?.();
            });
        },
    };
}
