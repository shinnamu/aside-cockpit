import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAside } from './aside.js';
import { isLoopbackBind, isValidOAuthIssuer, loadConfig } from './config.js';
import { startHttp } from './http.js';
import { Inflight } from './inflight.js';
import { createLog } from './log.js';
import { createRunner } from './run.js';
import { composeInstructions, INSTRUCTIONS, listTools, TOOL_DESCRIPTIONS } from './server.js';
import { startStdio } from './stdio.js';
const ROOT_USAGE = `usage: aside-cockpit <command> [options]

Timeout-safe MCP server for long-running Aside CLI tasks over Streamable HTTP and stdio.

Commands:
  serve    Start MCP server (Streamable HTTP or --stdio)
  tools    Print registered MCP tool names and description char budget

Run 'aside-cockpit <command> --help' for command options.

Exit codes:
  0    Success
  1    Runtime error
  2    Usage or argument error
`;
const SERVE_USAGE = `usage: aside-cockpit serve [--http | --stdio] [--port N] [--bind ADDR] [--no-auth]

Start the aside-cockpit MCP server (default: Streamable HTTP on 127.0.0.1:2040).

Options:
  --http          Serve Streamable HTTP (default)
  --stdio         Serve MCP JSON-RPC over stdio
  --port <N>      HTTP listen port (default: ASIDE_COCKPIT_PORT or 2040)
  --bind <ADDR>   HTTP bind address (default: 127.0.0.1)
  --no-auth       Allow HTTP /mcp without Bearer secret (loopback bind only)
  -h, --help      Show help and exit 0
`;
const TOOLS_USAGE = `usage: aside-cockpit tools [--json]

List MCP tools in deterministic order.
`;
function usageErr(msg, cmd) {
    const next = cmd ? `aside-cockpit ${cmd} --help` : 'aside-cockpit --help';
    process.stderr.write(`aside-cockpit: ${msg}\nnext: ${next}\n`);
    return 2;
}
export async function runCli(argv, deps = {}) {
    if (argv.length === 0) {
        process.stdout.write(ROOT_USAGE);
        return 0;
    }
    const cmd = argv[0];
    const restArgs = argv.slice(1);
    if (cmd === '-h' || cmd === '--help') {
        process.stdout.write(ROOT_USAGE);
        return 0;
    }
    if (cmd === 'tools') {
        if (restArgs.includes('-h') || restArgs.includes('--help')) {
            process.stdout.write(TOOLS_USAGE);
            return 0;
        }
        const asJson = restArgs.includes('--json');
        const unknown = restArgs.filter((a) => a !== '--json');
        if (unknown.length > 0)
            return usageErr(`unknown option: ${unknown[0]}`, 'tools');
        const env = deps.env ?? process.env;
        const config = loadConfig(env, deps.configOverrides);
        let names;
        try {
            names = listTools(deps.slots?.tools, config.allowedTools);
        }
        catch (err) {
            return usageErr(String(err?.message ?? err), 'tools');
        }
        if (asJson) {
            const descriptionsChars = names.reduce((acc, n) => {
                const desc = TOOL_DESCRIPTIONS[n]
                    ?? deps.slots?.tools?.find((t) => t.name === n)?.description
                    ?? '';
                return acc + desc.length;
            }, 0);
            process.stdout.write(JSON.stringify({
                tools: names,
                descriptions_chars: descriptionsChars,
                instructions_chars: (composeInstructions(deps.slots?.instructions) ?? INSTRUCTIONS).length,
            }) + '\n');
        }
        else {
            process.stdout.write(names.join('\n') + '\n');
        }
        return 0;
    }
    if (cmd === 'serve') {
        if (restArgs.includes('-h') || restArgs.includes('--help')) {
            process.stdout.write(SERVE_USAGE);
            return 0;
        }
        let mode = 'http';
        let portOverride;
        let bindOverride;
        let noAuthOverride;
        for (let i = 0; i < restArgs.length; i++) {
            const a = restArgs[i];
            if (a === '--http')
                mode = 'http';
            else if (a === '--stdio')
                mode = 'stdio';
            else if (a === '--no-auth')
                noAuthOverride = true;
            else if (a === '--port' || a.startsWith('--port=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : restArgs[++i];
                const trimmed = val?.trim() ?? '';
                const p = Number(trimmed);
                if (!trimmed || !Number.isInteger(p) || p < 0 || p > 65535)
                    return usageErr(`invalid port: ${val ?? ''}`, 'serve');
                portOverride = p;
            }
            else if (a === '--bind' || a.startsWith('--bind=')) {
                const val = a.includes('=') ? a.split('=', 2)[1] : restArgs[++i];
                if (!val)
                    return usageErr('--bind requires an address', 'serve');
                bindOverride = val;
            }
            else {
                return usageErr(`unknown option: ${a}`, 'serve');
            }
        }
        const env = deps.env ?? process.env;
        const config = loadConfig(env, {
            ...deps.configOverrides,
            ...(portOverride !== undefined ? { port: portOverride } : {}),
            ...(bindOverride !== undefined ? { bind: bindOverride } : {}),
            ...(noAuthOverride !== undefined ? { noAuth: noAuthOverride } : {}),
        });
        if (mode === 'http' && config.oauthIssuer !== undefined) {
            if (config.noAuth) {
                return usageErr('--no-auth cannot be combined with ASIDE_COCKPIT_OAUTH_ISSUER', 'serve');
            }
            if (config.secret.length < 32) {
                return usageErr('ASIDE_COCKPIT_SECRET (>= 32 chars) is required when ASIDE_COCKPIT_OAUTH_ISSUER is set', 'serve');
            }
            if (!isValidOAuthIssuer(config.oauthIssuer)) {
                return usageErr('ASIDE_COCKPIT_OAUTH_ISSUER must be a valid https:// URL (or http:// on loopback only)', 'serve');
            }
        }
        if (mode === 'http' && config.noAuth && !isLoopbackBind(config.bind)) {
            return usageErr('--no-auth is only allowed with a loopback --bind address (127.0.0.1, localhost, ::1)', 'serve');
        }
        if (mode === 'http' && !config.noAuth && config.secret.length < 32) {
            return usageErr('ASIDE_COCKPIT_SECRET (>= 32 chars) is required for HTTP unless --no-auth is passed', 'serve');
        }
        if (config.allowedTools !== undefined) {
            try {
                listTools(deps.slots?.tools, config.allowedTools);
            }
            catch (err) {
                return usageErr(String(err?.message ?? err), 'serve');
            }
        }
        const logger = deps.logger ?? createLog({ logPath: config.logPath, alertsPath: config.alertsPath });
        const inflight = new Inflight(config.inflightPath);
        const runner = deps.runner ?? createRunner(env);
        const core = createAside({
            config,
            runner,
            inflight,
            logger,
            onDone: deps.onDone,
            promptPrefix: deps.promptPrefix ?? config.promptPrefix,
        });
        if (mode === 'stdio') {
            await startStdio({ core, config, logger, slots: deps.slots });
            return null;
        }
        const handle = await startHttp({ core, config, inflight, logger, slots: deps.slots, onDone: deps.onDone });
        process.stderr.write(`aside-cockpit: listening on http://${config.bind}:${handle.port}${config.mcpPath} (permission=${config.permission}${config.oauthIssuer ? ', oauth=enabled' : ''})\n`);
        return null;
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
    runCli(process.argv.slice(2))
        .then((code) => {
        if (code !== null && code !== undefined)
            process.exit(code);
    })
        .catch((err) => {
        process.stderr.write(`aside-cockpit: ${String(err?.message ?? err)}\n`);
        process.exit(1);
    });
}
