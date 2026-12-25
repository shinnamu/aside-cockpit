import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import {
  INSTRUCTIONS,
  TOOL_DESCRIPTIONS,
  TOOL_NAMES,
  createServer,
  type ServerSlots,
} from '../src/server.ts';
import { createTestHarness, makeTempDir } from './helpers.ts';

async function listToolsFromServer(slots?: ServerSlots) {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(
      dir,
      () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }),
    );
    const server = createServer({ core: h.core, config: h.config, logger: h.logger, slots });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const pending = new Map<number, (msg: unknown) => void>();
    clientT.onmessage = (msg: unknown) => {
      const id = (msg as { id?: number })?.id;
      if (typeof id === 'number') {
        pending.get(id)?.(msg);
        pending.delete(id);
      }
    };
    const rpc = (id: number, method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        pending.set(id, (m) => resolve(m as Record<string, unknown>));
        void clientT.send({ jsonrpc: '2.0', id, method, params } as never);
      });

    await server.connect(serverT);
    await clientT.start();
    const init = await rpc(1, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'snapshot-test', version: '1.0' },
    });
    await clientT.send({ jsonrpc: '2.0', method: 'notifications/initialized' } as never);
    const list = await rpc(2, 'tools/list', {});
    await clientT.close();
    await server.close();
    return { init, list };
  } finally {
    cleanup();
  }
}

test('core tools/list exposes 9 tools, undefined instructions, declarative descriptions, wait_sec, no outputSchema, and honest annotations', async () => {
  const coreSnap = await listToolsFromServer();
  const initResult = coreSnap.init.result as { instructions?: string; capabilities: Record<string, unknown> };
  assert.equal(INSTRUCTIONS, '');
  assert.equal(initResult.instructions, undefined);

  const tools = (coreSnap.list.result as { tools: Array<Record<string, unknown>> }).tools;
  assert.deepEqual(tools.map((t) => t.name), [...TOOL_NAMES]);
  assert.equal(tools.length, 9);

  const totalDescChars = tools.reduce((sum, t) => sum + String(t.description ?? '').length, 0);
  assert.ok(totalDescChars >= 700 && totalDescChars <= 1100, `expected ~915 chars, got ${totalDescChars}`);

  const byName = new Map(tools.map((t) => [String(t.name), t]));
  assert.ok(String(byName.get('exec')!.description).startsWith('Run the browser agent on logged-in sites. Returns session_id to continue.'));
  assert.equal(byName.get('browser_profiles')!.description, TOOL_DESCRIPTIONS.browser_profiles);
  assert.equal(byName.get('session_inspect')!.description, TOOL_DESCRIPTIONS.session_inspect);
  assert.equal(byName.get('memory_search')!.description, TOOL_DESCRIPTIONS.memory_search);
  assert.equal(byName.get('memory_read')!.description, TOOL_DESCRIPTIONS.memory_read);
  assert.equal(byName.get('history_search')!.description, TOOL_DESCRIPTIONS.history_search);
  assert.equal(byName.get('history_read')!.description, TOOL_DESCRIPTIONS.history_read);

  const memReadProps = (byName.get('memory_read')!.inputSchema as { properties: Record<string, unknown> }).properties;
  assert.ok(memReadProps.path);
  assert.ok(memReadProps.offset);
  assert.ok(memReadProps.limit);

  const execProps = (byName.get('exec')!.inputSchema as { properties: Record<string, unknown> }).properties;
  assert.equal(execProps.lane, undefined);
  assert.equal(execProps.effort, undefined);
  assert.ok(execProps.steer);
  assert.ok(execProps.profile_id);
  assert.ok(execProps.timeout_sec);
  assert.ok(execProps.idempotency_key);

  const inspectProps = (byName.get('session_inspect')!.inputSchema as { properties: Record<string, unknown> }).properties;
  assert.ok(inspectProps.session_id);
  assert.ok(inspectProps.max_chars);
  assert.ok(inspectProps.offset);
  assert.ok(inspectProps.wait_sec);

  const hangulRe = /[\uAC00-\uD7A3]/;
  const imperativeRe = /\b(always|never)\b/i;
  for (const t of tools) {
    assert.equal(t.outputSchema, undefined, `${String(t.name)} must not expose outputSchema`);
    assert.ok(t.annotations, `${String(t.name)} missing annotations`);
    assert.equal(hangulRe.test(String(t.description)), false, `${String(t.name)} description has Hangul`);
    assert.equal(imperativeRe.test(String(t.description)), false, `${String(t.name)} description has always/never`);
    const ann = t.annotations as Record<string, unknown>;
    if (['browser_profiles', 'session_list', 'session_inspect', 'memory_search', 'memory_read', 'history_search', 'history_read'].includes(String(t.name))) {
      assert.equal(ann.readOnlyHint, true, `${String(t.name)} should be readOnlyHint=true`);
      assert.equal(ann.destructiveHint, false, `${String(t.name)} should be destructiveHint=false`);
      assert.equal(ann.openWorldHint, false, `${String(t.name)} should be openWorldHint=false`);
    } else if (t.name === 'exec') {
      assert.equal(ann.readOnlyHint, false, 'exec should be readOnlyHint=false');
      assert.equal(ann.destructiveHint, true, 'exec should be destructiveHint=true');
      assert.equal(ann.idempotentHint, false, 'exec should be idempotentHint=false');
      assert.equal(ann.openWorldHint, true, 'exec should be openWorldHint=true');
    } else {
      assert.equal(ann.readOnlyHint, false, `${String(t.name)} should be readOnlyHint=false`);
      assert.equal(ann.destructiveHint, false, `${String(t.name)} should be destructiveHint=false`);
      assert.equal(ann.openWorldHint, false, `${String(t.name)} should be openWorldHint=false`);
    }
  }
});
