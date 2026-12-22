#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realHome } from '../../src/config.js';
import { ASIDE_PREFIX, buildAskEnvelope, createPendingCallback, ensureTagPrefix, pushToPoke, waitForCallback, } from './poke.js';
const ROOT_USAGE = `usage: node integrations/poke/cli.js <command> [options]

Send updates or silent callback questions from Aside to Poke (POKE_API_KEY required).

Commands:
  push    Send a one-way message to Poke via V2 inbound API
  ask     Send a silent question and wait for callback_reply via MCP

Run 'node integrations/poke/cli.js <command> --help' for command options.
`;
const PUSH_USAGE = `usage: node integrations/poke/cli.js push [--session <id>] [--json] [--dry-run] (<message> | -)

Send a one-way message to Poke via POST /api/v1/inbound/api-message.

Options:
  --session <id>   Attach an Aside session_id for follow-up via session_inspect
  --json           Print raw JSON response
  --dry-run        Print JSON payload without sending
  -h, --help       Show help and exit 0
`;
const ASK_USAGE = `usage: node integrations/poke/cli.js ask [--timeout <sec>] [--round <n/m>] [--callback-dir <dir>] [--json] [--dry-run] (<message> | -)

Send a silent callback question to Poke and wait for callback_reply.

Options:
  --timeout <sec>       Seconds to wait for callback_reply (1..180, default 60)
  --round <n/m>         Round tag (default 1/3, max 3)
  --callback-dir <dir>  Shared callback directory (default: ASIDE_COCKPIT_CALLBACK_DIR)
  --json                Print callback JSON record
  --dry-run             Print outbound envelope without sending or creating files
  -h, --help            Show help and exit 0
`;
const ROUND_RE = /^([1-9][0-9]*)\/([1-9][0-9]*)$/;
function usageErr(msg, cmd) {
    const next = cmd ? `node integrations/poke/cli.js ${cmd} --help` : 'node integrations/poke/cli.js --help';
    process.stderr.write(`poke: ${msg}\nnext: ${next}\n`);
    return 2;
}
function readMessage(positional, stdinText) {
    if (positional.length === 1 && positional[0] === '-') {
        return (stdinText ?? readFileSync(0, 'utf8')).trim();
    }
    if (positional.length > 0) {
        return positional.join(' ').trim();
    }
    if (stdinText !== undefined)
        return stdinText.trim();
    if (!process.stdin.isTTY)
        return readFileSync(0, 'utf8').trim();
    return '';
}
export async function runPokeCli(argv, deps = {}) {
    if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
        process.stdout.write(ROOT_USAGE);
        return 0;
    }
    const env = deps.env ?? process.env;
    const cmd = argv[0];
    const rest = argv.slice(1);
    if (cmd === 'push') {
        if (rest.includes('-h') || rest.includes('--help')) {
            process.stdout.write(PUSH_USAGE);
            return 0;
        }
        let sessionId = '';
        let asJson = false;
        let dryRun = false;
        const positional = [];
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--json')
                asJson = true;
            else if (a === '--dry-run')
                dryRun = true;
            else if (a === '--session' || a.startsWith('--session=')) {
                sessionId = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                if (!sessionId.trim())
                    return usageErr('--session requires a value', 'push');
            }
            else if (a === '--') {
                positional.push(...rest.slice(i + 1));
                break;
            }
            else if (a.startsWith('-') && a !== '-') {
                return usageErr(`unknown option: ${a}`, 'push');
            }
            else {
                positional.push(a);
            }
        }
        const message = readMessage(positional, deps.stdinText);
        if (!message)
            return usageErr('message is required', 'push');
        const tagged = ensureTagPrefix(message, ASIDE_PREFIX);
        const payload = sessionId.trim()
            ? { message: tagged, session_id: sessionId.trim() }
            : { message: tagged };
        if (dryRun) {
            process.stdout.write(JSON.stringify(payload) + '\n');
            return 0;
        }
        const apiKey = (env.POKE_API_KEY ?? env.ASIDE_COCKPIT_POKE_API_KEY ?? '').trim();
        if (!apiKey)
            return usageErr('POKE_API_KEY is not set', 'push');
        if (apiKey.startsWith('pk_'))
            return usageErr('legacy pk_ key is not supported; use a V2 key from poke.com/kitchen', 'push');
        const res = await pushToPoke(payload, {
            apiKey,
            apiUrl: (env.POKE_API_URL ?? env.ASIDE_COCKPIT_POKE_API_URL ?? '').trim() || undefined,
            fetchFn: deps.fetchFn,
            strictSuccess: true,
        });
        if (!res.ok) {
            process.stderr.write(`poke push: ${res.message ?? res.error ?? 'failed'}\n`);
            return 1;
        }
        if (asJson) {
            process.stdout.write(JSON.stringify(res.response ?? { success: true }) + '\n');
        }
        else {
            process.stdout.write(`ok (HTTP ${res.http_status ?? 200})\n`);
        }
        return 0;
    }
    if (cmd === 'ask') {
        if (rest.includes('-h') || rest.includes('--help')) {
            process.stdout.write(ASK_USAGE);
            return 0;
        }
        let timeoutSec = 60;
        let round = 1;
        let maxRounds = 3;
        let callbackDir = (env.ASIDE_COCKPIT_CALLBACK_DIR ?? '').trim()
            || join(realHome(env), '.local', 'state', 'aside-cockpit', 'callbacks');
        let asJson = false;
        let dryRun = false;
        const positional = [];
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--json')
                asJson = true;
            else if (a === '--dry-run')
                dryRun = true;
            else if (a === '--timeout' || a.startsWith('--timeout=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                const n = Number(val);
                if (!Number.isInteger(n) || n < 1 || n > 180)
                    return usageErr(`invalid --timeout: ${val}`, 'ask');
                timeoutSec = n;
            }
            else if (a === '--round' || a.startsWith('--round=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                const m = ROUND_RE.exec(val.trim());
                if (!m)
                    return usageErr(`invalid --round: ${val}`, 'ask');
                round = Number(m[1]);
                maxRounds = Math.min(3, Number(m[2]));
            }
            else if (a === '--callback-dir' || a.startsWith('--callback-dir=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : (rest[++i] ?? '');
                if (!val.trim())
                    return usageErr('--callback-dir requires a path', 'ask');
                callbackDir = val.trim();
            }
            else if (a === '--') {
                positional.push(...rest.slice(i + 1));
                break;
            }
            else if (a.startsWith('-') && a !== '-') {
                return usageErr(`unknown option: ${a}`, 'ask');
            }
            else {
                positional.push(a);
            }
        }
        const message = readMessage(positional, deps.stdinText);
        if (!message)
            return usageErr('message is required', 'ask');
        if (dryRun) {
            const envelope = buildAskEnvelope({ callbackId: 'cb_dryrun000000', message, round, maxRounds });
            process.stdout.write(JSON.stringify({ message: envelope, callback_dir: callbackDir, timeout_sec: timeoutSec }) + '\n');
            return 0;
        }
        const apiKey = (env.POKE_API_KEY ?? env.ASIDE_COCKPIT_POKE_API_KEY ?? '').trim();
        if (!apiKey)
            return usageErr('POKE_API_KEY is not set', 'ask');
        if (apiKey.startsWith('pk_'))
            return usageErr('legacy pk_ key is not supported; use a V2 key from poke.com/kitchen', 'ask');
        const cb = createPendingCallback(callbackDir, { round, maxRounds });
        const envelope = buildAskEnvelope({ callbackId: cb.id, message, round, maxRounds });
        const sent = await pushToPoke({ message: envelope }, {
            apiKey,
            apiUrl: (env.POKE_API_URL ?? env.ASIDE_COCKPIT_POKE_API_URL ?? '').trim() || undefined,
            fetchFn: deps.fetchFn,
            strictSuccess: true,
        });
        if (!sent.ok) {
            process.stderr.write(`poke ask: ${sent.message ?? sent.error ?? 'send failed'}\n`);
            return 1;
        }
        const waited = await waitForCallback(cb.path, timeoutSec, deps.pollMs ?? 200);
        if (!waited.record) {
            process.stderr.write(`poke ask: timeout waiting for callback_reply (${cb.id}) after ${waited.elapsedSec}s\n`);
            return 1;
        }
        if (asJson) {
            process.stdout.write(JSON.stringify({
                ok: true,
                callback_id: cb.id,
                elapsed_sec: waited.elapsedSec,
                done: Boolean(waited.record.done),
                message: waited.record.message ?? '',
            }) + '\n');
        }
        else {
            process.stdout.write((waited.record.message ?? '') + '\n');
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
    runPokeCli(process.argv.slice(2))
        .then((code) => process.exit(code))
        .catch((err) => {
        process.stderr.write(`poke: ${String(err?.message ?? err)}\n`);
        process.exit(1);
    });
}
