#!/usr/bin/env node
import { join } from 'node:path';
import { createAside } from '../../src/aside.js';
import { isLoopbackBind, isValidOAuthIssuer, loadConfig } from '../../src/config.js';
import { startHttp } from '../../src/http.js';
import { Inflight } from '../../src/inflight.js';
import { createLog } from '../../src/log.js';
import { createRunner } from '../../src/run.js';
import { createPokeSlot } from './poke.js';
const USAGE = `usage: node integrations/poke/serve.js [--port N] [--bind ADDR] [--no-auth]

Start aside-cockpit Streamable HTTP with the Poke slot enabled (onDone completion push + callback_reply).

Environment variables:
  POKE_API_KEY                Poke V2 API key (from poke.com/kitchen -> API Keys)
  ASIDE_COCKPIT_CALLBACK_DIR  Shared directory for callback_reply (default: <stateDir>/callbacks)
  ASIDE_COCKPIT_*             Standard aside-cockpit core variables (see root README)
`;
const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
    process.stdout.write(USAGE);
    process.exit(0);
}
let portOverride;
let bindOverride;
let noAuthOverride;
for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--no-auth')
        noAuthOverride = true;
    else if (a === '--port' || a.startsWith('--port=')) {
        const val = a.includes('=') ? a.split('=', 2)[1] : args[++i];
        const p = Number(val);
        if (!Number.isInteger(p) || p < 0 || p > 65535) {
            process.stderr.write(`aside-cockpit-poke: invalid port: ${val ?? ''}\n`);
            process.exit(2);
        }
        portOverride = p;
    }
    else if (a === '--bind' || a.startsWith('--bind=')) {
        const val = a.includes('=') ? a.split('=', 2)[1] : args[++i];
        if (!val) {
            process.stderr.write('aside-cockpit-poke: --bind requires an address\n');
            process.exit(2);
        }
        bindOverride = val;
    }
    else {
        process.stderr.write(`aside-cockpit-poke: unknown option: ${a}\n`);
        process.exit(2);
    }
}
const config = loadConfig(process.env, {
    ...(!process.env.ASIDE_COCKPIT_AGENT?.trim() ? { agent: 'other' } : {}),
    ...(portOverride !== undefined ? { port: portOverride } : {}),
    ...(bindOverride !== undefined ? { bind: bindOverride } : {}),
    ...(noAuthOverride !== undefined ? { noAuth: noAuthOverride } : {}),
});
if (config.oauthIssuer !== undefined) {
    if (config.noAuth) {
        process.stderr.write('aside-cockpit-poke: --no-auth cannot be combined with ASIDE_COCKPIT_OAUTH_ISSUER\n');
        process.exit(2);
    }
    if (config.secret.length < 32) {
        process.stderr.write('aside-cockpit-poke: ASIDE_COCKPIT_SECRET (>= 32 chars) is required when ASIDE_COCKPIT_OAUTH_ISSUER is set\n');
        process.exit(2);
    }
    if (!isValidOAuthIssuer(config.oauthIssuer)) {
        process.stderr.write('aside-cockpit-poke: ASIDE_COCKPIT_OAUTH_ISSUER must be a valid https:// URL (or http:// on loopback only)\n');
        process.exit(2);
    }
}
if (config.noAuth && !isLoopbackBind(config.bind)) {
    process.stderr.write('aside-cockpit-poke: --no-auth is only allowed with a loopback --bind address (127.0.0.1, localhost, ::1)\n');
    process.exit(2);
}
if (!config.noAuth && config.secret.length < 32) {
    process.stderr.write('aside-cockpit-poke: ASIDE_COCKPIT_SECRET (>= 32 chars) is required unless --no-auth is passed\n');
    process.exit(2);
}
const apiKey = (process.env.POKE_API_KEY ?? process.env.ASIDE_COCKPIT_POKE_API_KEY ?? '').trim();
const apiUrl = (process.env.POKE_API_URL ?? process.env.ASIDE_COCKPIT_POKE_API_URL ?? '').trim() || undefined;
const callbackDir = (process.env.ASIDE_COCKPIT_CALLBACK_DIR ?? '').trim() || join(config.stateDir, 'callbacks');
if (!apiKey) {
    process.stderr.write('aside-cockpit-poke: warning: POKE_API_KEY is not set; background completion pushes (onDone) are disabled\n');
}
const logger = createLog({ logPath: config.logPath, alertsPath: config.alertsPath });
const inflight = new Inflight(config.inflightPath);
const childEnv = { ...process.env };
delete childEnv.POKE_API_KEY;
delete childEnv.ASIDE_COCKPIT_POKE_API_KEY;
const runner = createRunner(childEnv);
const poke = createPokeSlot({
    apiKey,
    apiUrl,
    callbackDir,
    alertsPath: config.alertsPath,
    logger,
});
const onDone = apiKey ? poke.onDone : undefined;
const core = createAside({
    config,
    runner,
    inflight,
    logger,
    onDone,
    promptPrefix: poke.promptPrefix,
});
const handle = await startHttp({
    core,
    config,
    inflight,
    logger,
    slots: poke.slots,
    onDone,
    requestMeta: poke.requestMeta,
});
process.stderr.write(`aside-cockpit: listening on http://${config.bind}:${handle.port}${config.mcpPath} (permission=${config.permission}, poke-slot=enabled, onDone=${onDone ? 'enabled' : 'disabled'})\n`);
