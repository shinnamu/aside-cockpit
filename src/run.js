import { spawn } from 'node:child_process';
import { extractSessionId } from './parse.js';
const DEFAULT_MAX_OUTPUT = 2 * 1024 * 1024;
const STRIPPED_ENV_RE = /^ASIDE_COCKPIT_.*(?:SECRET|TOKEN|KEY)$/i;
export function sanitizeChildEnv(env) {
    if (!env)
        return undefined;
    const clean = {};
    for (const [key, value] of Object.entries(env)) {
        if (STRIPPED_ENV_RE.test(key))
            continue;
        clean[key] = value;
    }
    return clean;
}
export function createRunner(defaultEnv) {
    const safeDefaultEnv = sanitizeChildEnv(defaultEnv);
    return {
        run(cmd, args, opts = {}) {
            const timeoutMs = opts.timeoutMs ?? 20_000;
            const maxOutput = opts.maxOutput ?? DEFAULT_MAX_OUTPUT;
            const killOnTimeout = opts.killOnTimeout ?? true;
            const env = opts.env ? sanitizeChildEnv(opts.env) : safeDefaultEnv;
            return new Promise((resolve) => {
                let settled = false;
                let stdout = '';
                let stderr = '';
                let stderrBuf = '';
                let seenSessionId = false;
                const child = spawn(cmd, args, {
                    stdio: ['ignore', 'pipe', 'pipe'],
                    ...(env ? { env } : {}),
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
                child.stdout?.on('data', (d) => {
                    const text = d.toString('utf8');
                    stdout = appendCapped(stdout, text);
                    emitSession(stdout.length <= 65_536 ? stdout : stdout.slice(-8192));
                });
                child.stderr?.on('data', (d) => {
                    const text = d.toString('utf8');
                    stderr = appendCapped(stderr, text);
                    stderrBuf += text;
                    let nl = stderrBuf.indexOf('\n');
                    while (nl >= 0) {
                        const line = stderrBuf.slice(0, nl).trim();
                        stderrBuf = stderrBuf.slice(nl + 1);
                        if (line) {
                            opts.onStderrLine?.(line);
                            emitSession(line);
                        }
                        nl = stderrBuf.indexOf('\n');
                    }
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
