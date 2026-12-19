#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realHome } from '../../src/config.js';
import { checkPallyJob, DEFAULT_PALLY_DISCOVERY_URL, DEFAULT_PALLY_MCP_URL, loadTokenRecord, runLoginFlow, sendPallyMessage, } from './pally.js';
const ROOT_USAGE = `usage: node integrations/pally/cli.js <command> [options]

OAuth 2.1 MCP client CLI for Pally (https://api.app.pally.com/mcp).

Commands:
  login    Run OAuth 2.1 PKCE + DCR login and persist tokens (0600)
  send     Send a message via message_pally (optional --wait polling)
  check    Check a pending Pally handle via check_pally
  status   Show connection state, token path, client_id, and expiry

Run 'node integrations/pally/cli.js <command> --help' for command options.
`;
const LOGIN_USAGE = `usage: node integrations/pally/cli.js login [--port N] [--timeout SEC] [--token-path PATH] [--discovery-url URL] [--mcp-url URL] [--scope SCOPE]

Start an ephemeral loopback callback server, register a DCR client, and exchange the OAuth code.
`;
const SEND_USAGE = `usage: node integrations/pally/cli.js send [--wait] [--json] [--token-path PATH] [--mcp-url URL] (<message> | -)

Call message_pally over Pally Streamable HTTP MCP.
`;
const CHECK_USAGE = `usage: node integrations/pally/cli.js check [--json] [--token-path PATH] [--mcp-url URL] [turn_id]

Call check_pally for a pending turn_id (omit to read the newest turn).
`;
const STATUS_USAGE = `usage: node integrations/pally/cli.js status [--json] [--token-path PATH]

Print Pally OAuth connection state without exposing raw tokens.
`;
function usageErr(msg, cmd) {
    const next = cmd ? `node integrations/pally/cli.js ${cmd} --help` : 'node integrations/pally/cli.js --help';
    process.stderr.write(`pally: ${msg}\nnext: ${next}\n`);
    return 2;
}
function defaultTokenPath(env) {
    const override = env.ASIDE_COCKPIT_PALLY_TOKEN_PATH?.trim();
    if (override)
        return override;
    const stateDir = env.ASIDE_COCKPIT_STATE_DIR?.trim() || join(realHome(env), '.local', 'state', 'aside-cockpit');
    return join(stateDir, 'pally-oauth.json');
}
function readMessage(positional, stdinText) {
    if (positional.length === 1 && positional[0] === '-') {
        return (stdinText ?? readFileSync(0, 'utf8')).trim();
    }
    if (positional.length > 0)
        return positional.join(' ').trim();
    if (stdinText !== undefined)
        return stdinText.trim();
    if (!process.stdin.isTTY)
        return readFileSync(0, 'utf8').trim();
    return '';
}
export async function runPallyCli(argv, deps = {}) {
    if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
        process.stdout.write(ROOT_USAGE);
        return 0;
    }
    const env = deps.env ?? process.env;
    const cmd = argv[0];
    const rest = argv.slice(1);
    if (cmd === 'login') {
        if (rest.includes('-h') || rest.includes('--help')) {
            process.stdout.write(LOGIN_USAGE);
            return 0;
        }
        let port = 0;
        let timeoutSec = 300;
        let tokenPath = defaultTokenPath(env);
        let discoveryUrl = (env.ASIDE_COCKPIT_PALLY_DISCOVERY_URL ?? '').trim() || DEFAULT_PALLY_DISCOVERY_URL;
        let mcpUrl = (env.ASIDE_COCKPIT_PALLY_MCP_URL ?? '').trim() || DEFAULT_PALLY_MCP_URL;
        let scope;
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--port' || a.startsWith('--port=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                const p = Number(val);
                if (!val.trim() || !Number.isInteger(p) || p < 0 || p > 65535)
                    return usageErr(`invalid --port: ${val}`, 'login');
                port = p;
            }
            else if (a === '--timeout' || a.startsWith('--timeout=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                const t = Number(val);
                if (!val.trim() || !Number.isInteger(t) || t < 5 || t > 900)
                    return usageErr(`invalid --timeout: ${val}`, 'login');
                timeoutSec = t;
            }
            else if (a === '--token-path' || a.startsWith('--token-path=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                if (!val.trim())
                    return usageErr('--token-path requires a path', 'login');
                tokenPath = val.trim();
            }
            else if (a === '--discovery-url' || a.startsWith('--discovery-url=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                if (!val.trim())
                    return usageErr('--discovery-url requires a URL', 'login');
                discoveryUrl = val.trim();
            }
            else if (a === '--mcp-url' || a.startsWith('--mcp-url=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                if (!val.trim())
                    return usageErr('--mcp-url requires a URL', 'login');
                mcpUrl = val.trim();
            }
            else if (a === '--scope' || a.startsWith('--scope=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                if (!val.trim())
                    return usageErr('--scope requires a value', 'login');
                scope = val.trim();
            }
            else {
                return usageErr(`unknown option: ${a}`, 'login');
            }
        }
        try {
            const res = await runLoginFlow({
                tokenPath,
                discoveryUrl,
                mcpUrl,
                scope,
                port,
                timeoutMs: timeoutSec * 1000,
                fetchFn: deps.fetchFn,
                onAuthorizeUrl: (url) => {
                    deps.onAuthorizeUrl?.(url);
                    process.stderr.write(`Open this URL to authorize Pally:\n${url}\n`);
                },
            });
            process.stdout.write(JSON.stringify({
                connected: true,
                token_path: res.tokenPath,
                client_id: res.record.client_id,
                expires_at: res.record.expires_at ? new Date(res.record.expires_at).toISOString() : null,
            }) + '\n');
            return 0;
        }
        catch (err) {
            process.stderr.write(`pally login: ${String(err?.message ?? err)}\n`);
            return 1;
        }
    }
    if (cmd === 'send') {
        if (rest.includes('-h') || rest.includes('--help')) {
            process.stdout.write(SEND_USAGE);
            return 0;
        }
        let wait = false;
        let asJson = false;
        let tokenPath = defaultTokenPath(env);
        let mcpUrl = (env.ASIDE_COCKPIT_PALLY_MCP_URL ?? '').trim() || undefined;
        const positional = [];
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--wait')
                wait = true;
            else if (a === '--json')
                asJson = true;
            else if (a === '--token-path' || a.startsWith('--token-path=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                if (!val.trim())
                    return usageErr('--token-path requires a path', 'send');
                tokenPath = val.trim();
            }
            else if (a === '--mcp-url' || a.startsWith('--mcp-url=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                if (!val.trim())
                    return usageErr('--mcp-url requires a URL', 'send');
                mcpUrl = val.trim();
            }
            else if (a === '--') {
                positional.push(...rest.slice(i + 1));
                break;
            }
            else if (a.startsWith('-') && a !== '-') {
                return usageErr(`unknown option: ${a}`, 'send');
            }
            else {
                positional.push(a);
            }
        }
        const message = readMessage(positional, deps.stdinText);
        if (!message)
            return usageErr('message is required', 'send');
        try {
            const res = await sendPallyMessage({
                tokenPath,
                message,
                mcpUrl,
                wait,
                pollIntervalMs: deps.pollIntervalMs,
                fetchFn: deps.fetchFn,
            });
            if (!res.ok) {
                process.stderr.write(`pally send: ${res.error ?? `HTTP ${res.status}`}\n`);
                return 1;
            }
            if (asJson) {
                process.stdout.write(JSON.stringify(res) + '\n');
            }
            else {
                process.stdout.write((res.text ?? JSON.stringify(res.result ?? { ok: true })) + '\n');
            }
            return 0;
        }
        catch (err) {
            process.stderr.write(`pally send: ${String(err?.message ?? err)}\n`);
            return 1;
        }
    }
    if (cmd === 'check') {
        if (rest.includes('-h') || rest.includes('--help')) {
            process.stdout.write(CHECK_USAGE);
            return 0;
        }
        let asJson = false;
        let tokenPath = defaultTokenPath(env);
        let mcpUrl = (env.ASIDE_COCKPIT_PALLY_MCP_URL ?? '').trim() || undefined;
        const positional = [];
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--json')
                asJson = true;
            else if (a === '--token-path' || a.startsWith('--token-path=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                if (!val.trim())
                    return usageErr('--token-path requires a path', 'check');
                tokenPath = val.trim();
            }
            else if (a === '--mcp-url' || a.startsWith('--mcp-url=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                if (!val.trim())
                    return usageErr('--mcp-url requires a URL', 'check');
                mcpUrl = val.trim();
            }
            else if (a === '--') {
                positional.push(...rest.slice(i + 1));
                break;
            }
            else if (a.startsWith('-')) {
                return usageErr(`unknown option: ${a}`, 'check');
            }
            else {
                positional.push(a);
            }
        }
        const handle = positional.join(' ').trim() || undefined;
        try {
            const res = await checkPallyJob({
                tokenPath,
                ...(handle ? { handle } : {}),
                mcpUrl,
                fetchFn: deps.fetchFn,
            });
            if (!res.ok) {
                process.stderr.write(`pally check: ${res.error ?? `HTTP ${res.status}`}\n`);
                return 1;
            }
            if (asJson) {
                process.stdout.write(JSON.stringify(res) + '\n');
            }
            else {
                process.stdout.write((res.text ?? JSON.stringify(res.result ?? { ok: true })) + '\n');
            }
            return 0;
        }
        catch (err) {
            process.stderr.write(`pally check: ${String(err?.message ?? err)}\n`);
            return 1;
        }
    }
    if (cmd === 'status') {
        if (rest.includes('-h') || rest.includes('--help')) {
            process.stdout.write(STATUS_USAGE);
            return 0;
        }
        let asJson = false;
        let tokenPath = defaultTokenPath(env);
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--json')
                asJson = true;
            else if (a === '--token-path' || a.startsWith('--token-path=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                if (!val.trim())
                    return usageErr('--token-path requires a path', 'status');
                tokenPath = val.trim();
            }
            else {
                return usageErr(`unknown option: ${a}`, 'status');
            }
        }
        const rec = loadTokenRecord(tokenPath);
        const expiresAtIso = rec?.expires_at ? new Date(rec.expires_at).toISOString() : null;
        const expired = rec?.expires_at ? rec.expires_at <= Date.now() : false;
        const info = {
            connected: Boolean(rec),
            token_path: tokenPath,
            client_id: rec?.client_id ?? null,
            expires_at: expiresAtIso,
            expired,
            has_refresh_token: Boolean(rec?.refresh_token),
        };
        if (asJson) {
            process.stdout.write(JSON.stringify(info) + '\n');
        }
        else {
            process.stdout.write([
                `connected: ${info.connected}`,
                `token_path: ${info.token_path}`,
                `client_id: ${info.client_id ?? '(none)'}`,
                `expires_at: ${info.expires_at ?? '(none)'}`,
            ].join('\n') + '\n');
        }
        return 0;
    }
    return usageErr(`unknown command: ${cmd}`);
}
function isMainEntry(argv1, metaUrl) {
    if (!argv1)
        return false;
    try {
        return realpathSync(argv1) === realpathSync(fileURLToPath(metaUrl));
    }
    catch {
        return resolve(argv1) === fileURLToPath(metaUrl);
    }
}
if (isMainEntry(process.argv[1], import.meta.url)) {
    runPallyCli(process.argv.slice(2))
        .then((code) => process.exit(code))
        .catch((err) => {
        process.stderr.write(`pally: ${String(err?.message ?? err)}\n`);
        process.exit(1);
    });
}
