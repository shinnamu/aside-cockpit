import assert from 'node:assert/strict';
import test from 'node:test';
import { createAside, isMemoryPathDenied } from '../src/aside.ts';
import { runCli } from '../src/cli.ts';
import { DEFAULT_MEMORY_DENY, loadConfig } from '../src/config.ts';
import { startHttp } from '../src/http.ts';
import { Inflight } from '../src/inflight.ts';
import { createLog } from '../src/log.ts';
import { createServer, listTools, TOOL_NAMES, z } from '../src/server.ts';
import { createMockRunner, makeTempDir } from './helpers.ts';

test('loadConfig parses ASIDE_COCKPIT_ALLOW_MEMORY, ASIDE_COCKPIT_MEMORY_DENY, ASIDE_COCKPIT_PATH, ASIDE_COCKPIT_AGENT, and ASIDE_COCKPIT_PROMPT_PREFIX with overrides', () => {
  const empty = loadConfig({});
  assert.equal(empty.allowMemory, false);
  assert.deepEqual(empty.memoryDenyPaths, [...DEFAULT_MEMORY_DENY]);
  assert.equal(empty.mcpPath, '/mcp');
  assert.equal(empty.agent, undefined);
  assert.equal(empty.promptPrefix, undefined);

  const cleared = loadConfig({ ASIDE_COCKPIT_MEMORY_DENY: '  NoNe  ', ASIDE_COCKPIT_ALLOW_MEMORY: 'true', ASIDE_COCKPIT_PATH: 'proxy/mcp/' });
  assert.deepEqual(cleared.memoryDenyPaths, []);
  assert.equal(cleared.allowMemory, true);
  assert.equal(cleared.mcpPath, '/proxy/mcp');

  const rootPath = loadConfig({ ASIDE_COCKPIT_PATH: '/' });
  assert.equal(rootPath.mcpPath, '/');

  const blankPath = loadConfig({ ASIDE_COCKPIT_PATH: '   ' });
  assert.equal(blankPath.mcpPath, '/mcp');

  const blankPrefix = loadConfig({ ASIDE_COCKPIT_AGENT: '  ', ASIDE_COCKPIT_PROMPT_PREFIX: '   ' });
  assert.equal(blankPrefix.agent, undefined);
  assert.equal(blankPrefix.promptPrefix, undefined);

  const parsed = loadConfig({
    ASIDE_COCKPIT_MEMORY_DENY: ' ./User/Accounts/ , tax , TAX , /finance// , , credentials ',
    ASIDE_COCKPIT_AGENT: ' other ',
    ASIDE_COCKPIT_PROMPT_PREFIX: ' [remote] ',
  });
  assert.deepEqual(parsed.memoryDenyPaths, ['user/accounts', 'tax', 'finance', 'credentials']);
  assert.equal(parsed.agent, 'other');
  assert.equal(parsed.promptPrefix, '[remote]');

  const overridden = loadConfig(
    { ASIDE_COCKPIT_MEMORY_DENY: 'tax,finance', ASIDE_COCKPIT_AGENT: 'other', ASIDE_COCKPIT_PROMPT_PREFIX: '[env]', ASIDE_COCKPIT_ALLOW_MEMORY: 'false' },
    { memoryDenyPaths: ['./Private/', 'private'], agent: 'hermes', promptPrefix: '[override]', allowMemory: true, mcpPath: '/custom/' },
  );
  assert.deepEqual(overridden.memoryDenyPaths, ['private']);
  assert.equal(overridden.agent, 'hermes');
  assert.equal(overridden.promptPrefix, '[override]');
  assert.equal(overridden.allowMemory, true);
  assert.equal(overridden.mcpPath, '/custom');
});

test('isMemoryPathDenied handles relative, absolute, token boundary, NFC/NFD, case, slashes, and traversal', () => {
  assert.equal(isMemoryPathDenied('user/tax-2026.md', ['tax']), true);
  assert.equal(isMemoryPathDenied('tax/notes.md', ['tax']), true);
  assert.equal(isMemoryPathDenied('User/Tax-2026.md', ['tax']), true);
  assert.equal(isMemoryPathDenied('./finance/ledger.md', ['finance']), true);
  assert.equal(isMemoryPathDenied('/finance/ledger.md', ['finance']), true);
  assert.equal(isMemoryPathDenied('a/../finance/ledger.md', ['finance']), true);
  assert.equal(isMemoryPathDenied('user\\accounts\\keys.md', ['user/accounts']), true);
  assert.equal(isMemoryPathDenied('user/accounts.md', ['user/accounts']), true);
  assert.equal(isMemoryPathDenied('user/accounts/keys.md', ['user/accounts']), true);
  assert.equal(isMemoryPathDenied('user/accounts-2026.md', ['user/accounts']), true);
  assert.equal(isMemoryPathDenied('USER.md', ['user.md']), true);
  assert.equal(isMemoryPathDenied('/Users/alice/.aside/u/0/memory/USER.md', ['user.md']), true);
  assert.equal(isMemoryPathDenied('user/work.md', ['user.md']), false);
  assert.equal(isMemoryPathDenied('projects/accounts.md', ['user/accounts']), false);
  assert.equal(isMemoryPathDenied('/Users/alice/.aside/u/0/memory/user/accounts.md', ['user/accounts']), true);
  assert.equal(isMemoryPathDenied('/Users/alice/.aside/u/0/memory/user/accounts/keys.md', ['user/accounts']), true);
  assert.equal(isMemoryPathDenied('/Users/alice/.aside/u/0/memory/work/syntax.md', ['tax']), false);
  assert.equal(isMemoryPathDenied('user/세금-2026.md'.normalize('NFD'), ['세금'.normalize('NFC')]), true);
  assert.equal(isMemoryPathDenied('user/notes.md', ['user/accounts', 'tax', '']), false);
  assert.equal(isMemoryPathDenied('user/notes.md', []), false);
  assert.equal(isMemoryPathDenied('', ['tax']), false);
});

test('memory_search and memory_read are disabled by default before invoking runner and honor DEFAULT_MEMORY_DENY when enabled', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let runnerCalls = 0;
    const mock = createMockRunner(async (_cmd, args) => {
      runnerCalls += 1;
      if (args[0] === 'memory' && args[1] === 'search') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify([
            { path: 'user/credentials.md', excerpt: 'blocked', chunkId: 'c1', relevance: 0.99 },
            { path: 'projects/notes.md', excerpt: 'allowed', chunkId: 'c2', relevance: 0.80 },
          ]),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'memory' && args[1] === 'show') {
        return { code: 0, signal: null, stdout: 'Note content', stderr: '', timedOut: false };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const defaultCfg = loadConfig({ ASIDE_COCKPIT_STATE_DIR: dir, ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside' });
    const defaultCore = createAside({
      config: defaultCfg,
      runner: mock.runner,
      inflight: new Inflight(defaultCfg.inflightPath),
      logger: createLog({ logPath: defaultCfg.logPath, alertsPath: defaultCfg.alertsPath }),
    });

    const deniedSearch = await defaultCore.memorySearch({ queries: ['notes'] });
    assert.deepEqual(deniedSearch, {
      ok: false,
      error: 'access_denied',
      message: 'Memory tools are disabled by default. Set ASIDE_COCKPIT_ALLOW_MEMORY=true to opt in.',
    });
    const deniedRead = await defaultCore.memoryRead({ path: 'projects/notes.md' });
    assert.deepEqual(deniedRead, {
      ok: false,
      error: 'access_denied',
      message: 'Memory tools are disabled by default. Set ASIDE_COCKPIT_ALLOW_MEMORY=true to opt in.',
    });
    assert.equal(runnerCalls, 0);

    const optInCfg = loadConfig({
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside',
      ASIDE_COCKPIT_ALLOW_MEMORY: 'true',
    });
    const optInCore = createAside({
      config: optInCfg,
      runner: mock.runner,
      inflight: new Inflight(optInCfg.inflightPath),
      logger: createLog({ logPath: optInCfg.logPath, alertsPath: optInCfg.alertsPath }),
    });

    const searchRes = await optInCore.memorySearch({ queries: ['notes'] });
    assert.equal(searchRes.ok, true);
    if (searchRes.ok) {
      assert.deepEqual((searchRes.data.results as Array<{ path: string }>).map((r) => r.path), ['projects/notes.md']);
    }

    const blockedByDefaultDeny = await optInCore.memoryRead({ path: 'secrets/password.md' });
    assert.equal(blockedByDefaultDeny.ok, false);
    if (!blockedByDefaultDeny.ok) assert.equal(blockedByDefaultDeny.error, 'access_denied');

    const clearedCfg = loadConfig({
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside',
      ASIDE_COCKPIT_ALLOW_MEMORY: 'true',
      ASIDE_COCKPIT_MEMORY_DENY: 'none',
    });
    const clearedCore = createAside({
      config: clearedCfg,
      runner: mock.runner,
      inflight: new Inflight(clearedCfg.inflightPath),
      logger: createLog({ logPath: clearedCfg.logPath, alertsPath: clearedCfg.alertsPath }),
    });
    const allowedAfterNone = await clearedCore.memoryRead({ path: 'secrets/password.md' });
    assert.equal(allowedAfterNone.ok, true);
  } finally {
    cleanup();
  }
});

test('memory_search drops denied hits while filling allowed results and memory_read blocks denied paths before spawning runner', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const config = loadConfig({
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside',
      ASIDE_COCKPIT_ALLOW_MEMORY: 'true',
      ASIDE_COCKPIT_MEMORY_DENY: 'tax,finance,user/accounts',
    });
    const inflight = new Inflight(config.inflightPath);
    const logger = createLog({ logPath: config.logPath, alertsPath: config.alertsPath });

    let showCalls = 0;
    const mock = createMockRunner(async (_cmd, args) => {
      if (args[0] === 'memory' && args[1] === 'search') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify([
            { path: 'User/Tax-2026.md', excerpt: 'blocked tax', chunkId: 'c1', relevance: 0.99 },
            { path: './finance/ledger.md', excerpt: 'blocked finance', chunkId: 'c2', relevance: 0.95 },
            { path: 'user/accounts.md', excerpt: 'blocked accounts', chunkId: 'c3', relevance: 0.92 },
            { path: 'user/accounts/keys.md', excerpt: 'blocked keys', chunkId: 'c4', relevance: 0.90 },
            { path: 'projects/roadmap.md', excerpt: 'allowed 1', chunkId: 'c5', relevance: 0.85 },
            { path: 'projects/notes.md', excerpt: 'allowed 2', chunkId: 'c6', relevance: 0.80 },
          ]),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'memory' && args[1] === 'show') {
        showCalls += 1;
        return {
          code: 0,
          signal: null,
          stdout: '# Roadmap\nShip milestone\n',
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const core = createAside({ config, runner: mock.runner, inflight, logger });

    const searchRes = await core.memorySearch({ queries: ['notes'], max_results: 2 });
    assert.equal(searchRes.ok, true);
    if (searchRes.ok) {
      const results = searchRes.data.results as Array<{ path: string }>;
      assert.deepEqual(results.map((r) => r.path), ['projects/roadmap.md', 'projects/notes.md']);
    }

    for (const blockedPath of ['User/Tax-2026.md', './finance/ledger.md', '/user/accounts.md', 'user/accounts/keys.md']) {
      const denied = await core.memoryRead({ path: blockedPath });
      assert.equal(denied.ok, false);
      if (!denied.ok) {
        assert.equal(denied.error, 'access_denied');
        assert.equal(denied.message, 'Memory path is blocked by server policy.');
      }
    }
    assert.equal(showCalls, 0);

    const traversal = await core.memoryRead({ path: '../finance/ledger.md' });
    assert.equal(traversal.ok, false);
    if (!traversal.ok) assert.equal(traversal.error, 'invalid_path');
    assert.equal(showCalls, 0);

    const allowed = await core.memoryRead({ path: 'projects/roadmap.md' });
    assert.equal(allowed.ok, true);
    if (allowed.ok) assert.equal(allowed.data.content, '# Roadmap\nShip milestone\n');
    assert.equal(showCalls, 1);
  } finally {
    cleanup();
  }
});

test('memory_search drops pathless and unstructured hits when memoryDeny is active', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let mode: 'plain' | 'mixed_json' = 'plain';
    const mock = createMockRunner(async (_cmd, args) => {
      if (args[0] === 'memory' && args[1] === 'search') {
        if (mode === 'plain') {
          return {
            code: 0,
            signal: null,
            stdout: 'sensitive plain text snippet without path',
            stderr: '',
            timedOut: false,
          };
        }
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify([
            { path: '', excerpt: 'missing path secret', chunkId: 'c0', relevance: 0.99 },
            { path: '   ', excerpt: 'blank path secret', chunkId: 'c1', relevance: 0.98 },
            { path: '../tax/file.md', excerpt: 'traversal secret', chunkId: 'c2', relevance: 0.97 },
            { excerpt: 'no path property secret', chunkId: 'c3', relevance: 0.96 },
            { path: 'projects/safe.md', excerpt: 'safe note', chunkId: 'c4', relevance: 0.80 },
          ]),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const deniedCfg = loadConfig({
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside',
      ASIDE_COCKPIT_ALLOW_MEMORY: 'true',
      ASIDE_COCKPIT_MEMORY_DENY: 'tax,secret',
    });
    const deniedCore = createAside({
      config: deniedCfg,
      runner: mock.runner,
      inflight: new Inflight(deniedCfg.inflightPath),
      logger: createLog({ logPath: deniedCfg.logPath, alertsPath: deniedCfg.alertsPath }),
    });

    const plainRes = await deniedCore.memorySearch({ queries: ['anything'] });
    assert.equal(plainRes.ok, true);
    if (plainRes.ok) {
      assert.deepEqual(plainRes.data.results, []);
    }

    mode = 'mixed_json';
    const mixedRes = await deniedCore.memorySearch({ queries: ['anything'] });
    assert.equal(mixedRes.ok, true);
    if (mixedRes.ok) {
      const results = mixedRes.data.results as Array<{ path: string; excerpt: string }>;
      assert.deepEqual(results.map((r) => r.path), ['projects/safe.md']);
    }
  } finally {
    cleanup();
  }
});

test('runCli serve rejects empty --port= with exit code 2', async () => {
  const code = await runCli(['serve', '--port='], { env: {} });
  assert.equal(code, 2);
});

test('core Streamable HTTP applies ASIDE_COCKPIT_PROMPT_PREFIX and ASIDE_COCKPIT_MEMORY_DENY end-to-end', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 'm'.repeat(32);
    const config = loadConfig({
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside',
      ASIDE_COCKPIT_ALLOW_MEMORY: 'true',
      ASIDE_COCKPIT_MEMORY_DENY: 'finance,tax',
      ASIDE_COCKPIT_PROMPT_PREFIX: '[client]',
    }, {
      port: 0,
      secret,
    });
    assert.equal(config.permission, 'guard');
    const logger = createLog({ logPath: config.logPath, alertsPath: config.alertsPath });
    const inflight = new Inflight(config.inflightPath);

    const receivedPrompts: string[] = [];
    let memoryShowCalls = 0;
    const mock = createMockRunner(async (_cmd, args) => {
      if (args[0] === 'exec') {
        receivedPrompts.push(args[args.length - 1]);
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: 'ses_client_1' }, outcome: 'completed', answer: 'Checked.' }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'memory' && args[1] === 'show') {
        memoryShowCalls += 1;
        return { code: 0, signal: null, stdout: 'Public note', stderr: '', timedOut: false };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const core = createAside({
      config,
      runner: mock.runner,
      inflight,
      logger,
      promptPrefix: config.promptPrefix,
    });
    const handle = await startHttp({
      core,
      config,
      inflight,
      logger,
      watch: false,
    });

    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const rpc = async (id: number, method: string, params: Record<string, unknown>) => {
        const res = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${secret}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        });
        assert.equal(res.status, 200);
        const text = await res.text();
        try {
          return JSON.parse(text) as { result: Record<string, unknown> };
        } catch {
          for (const line of text.split('\n')) {
            if (line.startsWith('data: ')) return JSON.parse(line.slice(6)) as { result: Record<string, unknown> };
          }
          throw new Error(`unexpected MCP response: ${text.slice(0, 200)}`);
        }
      };

      const init = await rpc(1, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'remote-client', version: '1.0' },
      });
      assert.equal(init.result.instructions, undefined);

      const list = await rpc(2, 'tools/list', {});
      const tools = list.result.tools as Array<Record<string, unknown>>;
      assert.equal(tools.length, 9);
      assert.deepEqual(tools.map((t) => t.name), [...TOOL_NAMES]);

      const execCall = await rpc(3, 'tools/call', {
        name: 'exec',
        arguments: { prompt: 'Check status page' },
      });
      assert.equal(execCall.result.isError, undefined);

      const taggedExecCall = await rpc(31, 'tools/call', {
        name: 'exec',
        arguments: { prompt: '[CLIENT]  Already tagged prompt' },
      });
      assert.equal(taggedExecCall.result.isError, undefined);
      assert.deepEqual(receivedPrompts, ['[client] Check status page', '[client] Already tagged prompt']);

      const blockedRead = await rpc(4, 'tools/call', {
        name: 'memory_read',
        arguments: { path: './finance/ledger.md' },
      });
      assert.equal(blockedRead.result.isError, true);
      const blockedContent = (blockedRead.result.content as Array<{ text: string }>)[0].text;
      assert.equal((JSON.parse(blockedContent) as { error: string }).error, 'access_denied');
      assert.equal(memoryShowCalls, 0);

      const allowedRead = await rpc(5, 'tools/call', {
        name: 'memory_read',
        arguments: { path: 'projects/guide.md' },
      });
      assert.equal(allowedRead.result.isError, undefined);
      assert.equal(memoryShowCalls, 1);
    } finally {
      await handle.close();
    }
  } finally {
    cleanup();
  }
});

test('exec forwards --agent when ASIDE_COCKPIT_AGENT is configured and omits it when unset', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const seenArgs: string[][] = [];
    const mock = createMockRunner(async (_cmd, args) => {
      seenArgs.push([...args]);
      return {
        code: 0,
        signal: null,
        stdout: JSON.stringify({ sessionId: 'ses_agent_test', outcome: 'completed', answer: 'ok' }),
        stderr: '',
        timedOut: false,
      };
    });

    const withAgentConfig = loadConfig({
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside',
      ASIDE_COCKPIT_AGENT: 'hermes',
    });
    const withAgent = createAside({
      config: withAgentConfig,
      runner: mock.runner,
      inflight: new Inflight(withAgentConfig.inflightPath),
      logger: createLog({ logPath: withAgentConfig.logPath, alertsPath: withAgentConfig.alertsPath }),
    });
    const r1 = await withAgent.execTask({ prompt: 'Task with agent' });
    assert.equal(r1.ok, true);

    const withoutAgentConfig = loadConfig({
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside',
    });
    const withoutAgent = createAside({
      config: withoutAgentConfig,
      runner: mock.runner,
      inflight: new Inflight(withoutAgentConfig.inflightPath),
      logger: createLog({ logPath: withoutAgentConfig.logPath, alertsPath: withoutAgentConfig.alertsPath }),
    });
    const r2 = await withoutAgent.execTask({ prompt: 'Task without agent' });
    assert.equal(r2.ok, true);

    assert.equal(seenArgs.length, 2);
    const agentIdx = seenArgs[0].indexOf('--agent');
    assert.notEqual(agentIdx, -1);
    assert.equal(seenArgs[0][agentIdx + 1], 'hermes');
    assert.equal(seenArgs[1].includes('--agent'), false);
  } finally {
    cleanup();
  }
});

test('loadConfig and listTools parse, deduplicate, and validate ASIDE_COCKPIT_TOOLS', () => {
  const unset = loadConfig({});
  assert.equal(unset.allowedTools, undefined);
  assert.deepEqual(listTools(undefined, unset.allowedTools), [...TOOL_NAMES]);

  const parsed = loadConfig({ ASIDE_COCKPIT_TOOLS: ' Memory_Read , memory_search , Memory_Read , ' });
  assert.deepEqual(parsed.allowedTools, ['Memory_Read', 'memory_search']);
  assert.deepEqual(listTools(undefined, parsed.allowedTools), ['memory_search', 'memory_read']);

  const emptyExplicit = loadConfig({ ASIDE_COCKPIT_TOOLS: '' });
  assert.deepEqual(emptyExplicit.allowedTools, []);
  assert.throws(() => listTools(undefined, emptyExplicit.allowedTools), /at least one valid tool name/);

  const whitespaceExplicit = loadConfig({ ASIDE_COCKPIT_TOOLS: '   ,  ' });
  assert.deepEqual(whitespaceExplicit.allowedTools, []);
  assert.throws(() => listTools(undefined, whitespaceExplicit.allowedTools), /at least one valid tool name/);

  const bogus = loadConfig({ ASIDE_COCKPIT_TOOLS: 'memory_search,bogus_tool' });
  assert.throws(() => listTools(undefined, bogus.allowedTools), /unknown tool\(s\) in ASIDE_COCKPIT_TOOLS: bogus_tool/);

  const customSlot = [{
    name: 'custom_ping',
    description: 'Custom ping tool',
    inputSchema: z.object({}).strict(),
    handler: async () => ({ ok: true as const, data: {} }),
  }, {
    name: 'customPing',
    description: 'Mixed-case ping tool',
    inputSchema: z.object({}).strict(),
    handler: async () => ({ ok: true as const, data: {} }),
  }];
  assert.deepEqual(listTools(customSlot, ['custom_ping', 'customPing', 'MEMORY_SEARCH']), ['memory_search', 'custom_ping', 'customPing']);
  assert.throws(() => listTools(customSlot, ['customping']), /unknown tool\(s\) in ASIDE_COCKPIT_TOOLS: customping/);
  assert.throws(() => listTools(undefined, ['custom_ping']), /unknown tool\(s\) in ASIDE_COCKPIT_TOOLS: custom_ping/);
});

test('ASIDE_COCKPIT_TOOLS restricts MCP tools/list, rejects unregistered tools, and updates /health', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const secret = 't'.repeat(32);
    const config = loadConfig({
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside',
      ASIDE_COCKPIT_ALLOW_MEMORY: 'true',
      ASIDE_COCKPIT_TOOLS: 'memory_search,memory_read',
    }, {
      port: 0,
      secret,
    });
    const logger = createLog({ logPath: config.logPath, alertsPath: config.alertsPath });
    const inflight = new Inflight(config.inflightPath);

    let runnerCalls = 0;
    const mock = createMockRunner(async (_cmd, args) => {
      runnerCalls += 1;
      if (args[0] === 'memory' && args[1] === 'show') {
        return { code: 0, signal: null, stdout: 'Allowed memory', stderr: '', timedOut: false };
      }
      throw new Error(`unexpected runner call: ${args.join(' ')}`);
    });

    const core = createAside({ config, runner: mock.runner, inflight, logger });
    const customSlot = {
      tools: [{
        name: 'custom_ping',
        description: 'Custom ping tool',
        inputSchema: z.object({}).strict(),
        handler: async () => ({ ok: true as const, data: { pong: true } }),
      }],
    };
    const handle = await startHttp({
      core,
      config,
      inflight,
      logger,
      slots: customSlot,
      watch: false,
    });

    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const healthRes = await fetch(`${base}/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json() as { tools: string[] };
      assert.deepEqual(health.tools, ['memory_search', 'memory_read']);

      const rpc = async (id: number, method: string, params: Record<string, unknown>) => {
        const res = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${secret}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        });
        assert.equal(res.status, 200);
        const text = await res.text();
        try {
          return JSON.parse(text) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
        } catch {
          for (const line of text.split('\n')) {
            if (line.startsWith('data: ')) {
              return JSON.parse(line.slice(6)) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
            }
          }
          throw new Error(`unexpected MCP response: ${text.slice(0, 200)}`);
        }
      };

      await rpc(1, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'allowlist-test', version: '1.0' },
      });

      const list = await rpc(2, 'tools/list', {});
      const tools = list.result?.tools as Array<{ name: string }>;
      assert.deepEqual(tools.map((t) => t.name), ['memory_search', 'memory_read']);

      const allowedCall = await rpc(3, 'tools/call', {
        name: 'memory_read',
        arguments: { path: 'projects/notes.md' },
      });
      assert.equal(allowedCall.result?.isError, undefined);
      assert.equal(runnerCalls, 1);

      for (const blocked of ['exec', 'history_search', 'custom_ping']) {
        const call = await rpc(4, 'tools/call', {
          name: blocked,
          arguments: {},
        });
        const isUnregisteredErr = call.error !== undefined || call.result?.isError === true;
        assert.equal(isUnregisteredErr, true, `${blocked} should fail as unregistered tool`);
      }
      assert.equal(runnerCalls, 1);

      const bogusCfg = loadConfig({
        ASIDE_COCKPIT_STATE_DIR: dir,
        ASIDE_COCKPIT_TOOLS: 'memory_search,bogus_tool',
      });
      assert.throws(() => createServer({ core, config: bogusCfg, logger }), /unknown tool\(s\).*bogus_tool/);

      const emptyCfg = loadConfig({
        ASIDE_COCKPIT_STATE_DIR: dir,
        ASIDE_COCKPIT_TOOLS: '',
      });
      assert.throws(() => createServer({ core, config: emptyCfg, logger }), /at least one valid tool name/);
    } finally {
      await handle.close();
    }
  } finally {
    cleanup();
  }
});

test('runCli tools --json and serve respect ASIDE_COCKPIT_TOOLS and fail loud when invalid', async () => {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;

  try {
    const code = await runCli(['tools', '--json'], {
      env: { ASIDE_COCKPIT_TOOLS: 'memory_search,memory_read' },
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout) as { tools: string[]; descriptions_chars: number; instructions_chars: number };
    assert.deepEqual(parsed.tools, ['memory_search', 'memory_read']);
    assert.ok(parsed.descriptions_chars > 0);
    assert.equal(parsed.instructions_chars, 0);

    stdout = '';
    stderr = '';
    const badToolsCode = await runCli(['tools', '--json'], {
      env: { ASIDE_COCKPIT_TOOLS: 'memory_search,bogus_tool' },
    });
    assert.equal(badToolsCode, 2);
    assert.match(stderr, /bogus_tool/);

    stdout = '';
    stderr = '';
    const emptyToolsCode = await runCli(['tools'], {
      env: { ASIDE_COCKPIT_TOOLS: '   ' },
    });
    assert.equal(emptyToolsCode, 2);
    assert.match(stderr, /at least one valid tool name/);

    stdout = '';
    stderr = '';
    const badServeCode = await runCli(['serve', '--no-auth'], {
      env: { ASIDE_COCKPIT_TOOLS: 'bogus_tool' },
    });
    assert.equal(badServeCode, 2);
    assert.match(stderr, /bogus_tool/);
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
});
