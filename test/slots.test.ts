import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { type DoneEvent } from '../src/aside.ts';
import { createServer, TOOL_NAMES } from '../src/server.ts';
import { createTestHarness, makeTempDir } from './helpers.ts';

test('onDone slot fires on sync exec and background sweep with retry when returning false', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const events: DoneEvent[] = [];
    let inspectPhase: 'running' | 'suspended' | 'idle' = 'running';

    const h = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'exec') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_sync_1' }, outcome: 'completed', answer: 'Sync ok' }),
            stderr: '',
            timedOut: false,
          };
        }
        if (args[0] === 'session' && args[1] === 'inspect') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({
              session: { id: 'ses_bg_1', status: inspectPhase, queuedMessages: [], steeringMessages: [] },
              answer: inspectPhase === 'idle' ? 'Background done' : null,
              error: null,
            }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      {},
      (ev) => { events.push(ev); },
    );

    const syncRes = await h.core.execTask({ prompt: 'Quick check' });
    assert.equal(syncRes.ok, true);
    assert.equal(events.length, 1);
    assert.equal(events[0].backgrounded, false);
    assert.equal(events[0].session_id, 'ses_sync_1');

    const entry = h.inflight.preregister({ prompt: 'Long job', idempotency_key: 'idem-bg-slot' });
    h.inflight.attach(entry.run_id, 'ses_bg_1');

    const r1 = await h.core.sweep();
    assert.deepEqual(r1.pending, ['ses_bg_1']);

    inspectPhase = 'suspended';
    const r2 = await h.core.sweep();
    assert.deepEqual(r2.pending, ['ses_bg_1']);

    inspectPhase = 'idle';
    let attempt = 0;
    const r3 = await h.core.sweep(async (ev) => {
      attempt++;
      events.push(ev);
      return attempt >= 2;
    });
    assert.deepEqual(r3.pending, ['ses_bg_1']);
    assert.equal(r3.done.length, 0);

    const r4 = await h.core.sweep(async (ev) => {
      attempt++;
      events.push(ev);
      return attempt >= 2;
    });
    assert.deepEqual(r4.done, ['ses_bg_1']);
    assert.equal(events[events.length - 1].backgrounded, true);
    assert.equal(events[events.length - 1].answer, 'Background done');

    const replay = await h.core.execTask({ prompt: 'Long job', idempotency_key: 'idem-bg-slot' });
    assert.equal(replay.ok, true);
    if (replay.ok) {
      assert.equal(replay.data.status, 'completed');
      assert.equal(replay.data.answer, 'Background done');
      assert.equal(replay.data.reattached, true);
    }
  } finally {
    cleanup();
  }
});

test('sweep expires null-session orphans and >6h background sessions', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(dir, async () => {
      throw new Error('should not inspect expired entries');
    });

    const t0 = new Date('2026-12-12T00:00:00Z');
    const orphan = h.inflight.preregister({ prompt: 'Orphan run', now: t0 });
    h.inflight.update(orphan.run_id, { status: 'running' }, t0);
    const oldBg = h.inflight.preregister({ prompt: 'Very old bg', now: t0 });
    h.inflight.attach(oldBg.run_id, 'ses_old_bg', t0);

    const tLater = new Date('2026-12-12T07:00:00Z');
    const res = await h.core.sweep(undefined, tLater);
    assert.ok(res.expired.includes(orphan.run_id));
    assert.ok(res.expired.includes('ses_old_bg'));
  } finally {
    cleanup();
  }
});

test('sweep caps notify_pending retries at MAX_BG_AGE_MS when onDone or session_inspect keeps failing', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let inspectCalls = 0;
    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'session' && args[1] === 'inspect') {
        inspectCalls += 1;
        const sid = args[args.length - 1];
        if (sid === 'ses_deleted_inspect') {
          return { code: 1, signal: null, stdout: '', stderr: 'session not found', timedOut: false };
        }
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            session: { id: sid, status: 'idle', queuedMessages: [], steeringMessages: [] },
            answer: 'Finished',
            error: null,
          }),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const t0 = new Date('2026-12-12T00:00:00Z');
    const failingHookActive = h.inflight.preregister({ prompt: 'Active hook fail', now: t0 });
    h.inflight.attach(failingHookActive.run_id, 'ses_hook_fail_active', t0);

    const failingHookInactive = h.inflight.preregister({ prompt: 'Inactive hook fail', now: t0 });
    h.inflight.attach(failingHookInactive.run_id, 'ses_hook_fail_inactive', t0);
    h.inflight.update(failingHookInactive.run_id, {
      status: 'completed',
      finished_at: t0.toISOString(),
      notify_pending: true,
    }, t0);

    const failingInspectInactive = h.inflight.preregister({ prompt: 'Deleted session notify', now: t0 });
    h.inflight.attach(failingInspectInactive.run_id, 'ses_deleted_inspect', t0);
    h.inflight.update(failingInspectInactive.run_id, {
      status: 'completed',
      finished_at: t0.toISOString(),
      notify_pending: true,
    }, t0);

    const t5h = new Date('2026-12-12T05:00:00Z');
    const r5h = await h.core.sweep(async () => false, t5h);
    assert.deepEqual(r5h.pending.sort(), ['ses_deleted_inspect', 'ses_hook_fail_active', 'ses_hook_fail_inactive']);
    assert.equal(r5h.expired.length, 0);
    assert.equal(inspectCalls, 3);

    const t7h = new Date('2026-12-12T07:00:00Z');
    const r7h = await h.core.sweep(async () => false, t7h);
    assert.deepEqual(r7h.expired.sort(), ['ses_deleted_inspect', 'ses_hook_fail_active', 'ses_hook_fail_inactive']);
    assert.equal(r7h.pending.length, 0);
    assert.equal(inspectCalls, 3);
    assert.equal(h.inflight.active().length, 0);
    assert.equal(h.inflight.pendingNotify().length, 0);
    assert.equal(h.inflight.hasWork(t7h), false);

    const r8h = await h.core.sweep(async () => {
      throw new Error('hook should not be called after expiry');
    }, new Date('2026-12-12T08:00:00Z'));
    assert.equal(r8h.pending.length, 0);
    assert.equal(r8h.done.length, 0);
    assert.equal(inspectCalls, 3);
  } finally {
    cleanup();
  }
});

test('server slots extend instructions and tools while rejecting duplicate tool names', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(dir, async () => ({ code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false }));
    const customTool = {
      name: 'custom_ping',
      title: 'Custom ping',
      description: 'Return pong for testing user tool slot.',
      inputSchema: z.object({ msg: z.string().min(1) }).strict(),
      handler: async (args: { msg: string }) => ({ ok: true as const, data: { pong: args.msg } }),
    };

    const server = createServer({
      core: h.core,
      config: h.config,
      logger: h.logger,
      slots: {
        instructions: 'Use custom_ping for connectivity checks.',
        tools: [customTool],
      },
    });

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
      clientInfo: { name: 'slot-test', version: '1.0' },
    });
    await clientT.send({ jsonrpc: '2.0', method: 'notifications/initialized' } as never);
    const list = await rpc(2, 'tools/list', {});
    const call = await rpc(3, 'tools/call', { name: 'custom_ping', arguments: { msg: 'hello' } });
    await clientT.close();
    await server.close();

    assert.equal(
      (init.result as { instructions?: string }).instructions,
      'Use custom_ping for connectivity checks.',
    );
    const names = (list.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.deepEqual(names, [...TOOL_NAMES, 'custom_ping']);
    const text = ((call.result as { content: Array<{ text: string }> }).content[0]).text;
    assert.deepEqual(JSON.parse(text), { pong: 'hello' });

    const bareServer = createServer({
      core: h.core,
      config: h.config,
      logger: h.logger,
      slots: { instructions: '   ', tools: [customTool] },
    });
    const [bClientT, bServerT] = InMemoryTransport.createLinkedPair();
    const bPending = new Map<number, (msg: unknown) => void>();
    bClientT.onmessage = (msg: unknown) => {
      const id = (msg as { id?: number })?.id;
      if (typeof id === 'number') {
        bPending.get(id)?.(msg);
        bPending.delete(id);
      }
    };
    await bareServer.connect(bServerT);
    await bClientT.start();
    const bareInit = await new Promise<Record<string, unknown>>((resolve) => {
      bPending.set(1, (m) => resolve(m as Record<string, unknown>));
      void bClientT.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bare-slot', version: '1.0' } },
      } as never);
    });
    await bClientT.close();
    await bareServer.close();
    assert.equal((bareInit.result as { instructions?: string }).instructions, undefined);

    assert.throws(() => {
      createServer({
        core: h.core,
        config: h.config,
        slots: {
          tools: [{ ...customTool, name: 'exec' }],
        },
      });
    }, /duplicate tool name/);
  } finally {
    cleanup();
  }
});
