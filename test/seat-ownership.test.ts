import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createAside, type DoneEvent } from '../src/aside.ts';
import { loadConfig, type Config, type SessionScope } from '../src/config.ts';
import { hashPrompt, Inflight } from '../src/inflight.ts';
import { createLog } from '../src/log.ts';
import { createMockRunner, createTestHarness, makeTempDir } from './helpers.ts';

test('ASIDE_COCKPIT_SESSION_SCOPE defaults to unrestricted, accepts owned, and fails closed on invalid values', async () => {
  const unset = loadConfig({});
  assert.equal(unset.sessionScope, 'unrestricted');

  const explicitUnrestricted = loadConfig({ ASIDE_COCKPIT_SESSION_SCOPE: ' UNRESTRICTED ' });
  assert.equal(explicitUnrestricted.sessionScope, 'unrestricted');

  const owned = loadConfig({ ASIDE_COCKPIT_SESSION_SCOPE: ' Owned ' });
  assert.equal(owned.sessionScope, 'owned');

  const overridden = loadConfig(
    { ASIDE_COCKPIT_SESSION_SCOPE: 'unrestricted' },
    { sessionScope: 'owned' },
  );
  assert.equal(overridden.sessionScope, 'owned');

  for (const bad of ['', '   ', 'strict', 'seat', 'foreign', 'true']) {
    assert.throws(
      () => loadConfig({ ASIDE_COCKPIT_SESSION_SCOPE: bad }),
      /Invalid ASIDE_COCKPIT_SESSION_SCOPE/,
    );
  }
  assert.throws(
    () => loadConfig({}, { sessionScope: 'bogus' as SessionScope }),
    /Invalid ASIDE_COCKPIT_SESSION_SCOPE/,
  );

  const { dir, cleanup } = makeTempDir();
  try {
    const baseCfg = loadConfig({ ASIDE_COCKPIT_STATE_DIR: dir, ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside' });
    const badCfg: Config = { ...baseCfg, sessionScope: 'bogus' as SessionScope };
    const inflight = new Inflight(badCfg.inflightPath);
    const mock = createMockRunner(() => {
      throw new Error('CLI must not be invoked on invalid sessionScope');
    });
    const core = createAside({ config: badCfg, runner: mock.runner, inflight });

    const rExecNew = await core.execTask({ prompt: 'Hello' });
    const rExecCont = await core.execTask({ session_id: 'ses_any_01', prompt: 'Continue' });
    const rList = await core.sessionList();
    const rInspect = await core.sessionInspect({ session_id: 'ses_any_01' });
    const rStop = await core.sessionStop({ session_id: 'ses_any_01' });
    const rSweep = await core.sweep();

    assert.equal(rExecNew.ok, false);
    assert.equal(rExecCont.ok, false);
    assert.equal(rList.ok, false);
    assert.equal(rInspect.ok, false);
    assert.equal(rStop.ok, false);
    assert.deepEqual(rSweep, { done: [], pending: [], expired: [] });
    assert.equal(mock.calls.length, 0);
  } finally {
    cleanup();
  }
});

test('unrestricted default mode preserves legacy behavior and does not create session-owners.json', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'session' && args[1] === 'inspect') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: 'ses_external_99', status: 'idle' }, answer: 'Legacy ok', error: null }),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    assert.equal(existsSync(h.config.sessionOwnersPath), false);
    const res = await h.core.sessionInspect({ session_id: 'ses_external_99', wait_sec: 0 });
    assert.equal(res.ok, true);
    assert.equal(h.calls.length, 1);
    assert.equal(existsSync(h.config.sessionOwnersPath), false);
  } finally {
    cleanup();
  }
});

test('owned mode binds fresh sessions, scopes session_list, persists across restart, preserves completed and background results, and never leaks owner_id', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const sessions = new Map<string, { status: string; answer: string | null }>([
      ['ses_foreign_01', { status: 'idle', answer: 'Foreign secret' }],
    ]);
    let seq = 0;

    const handler = async (_cmd: string, args: string[], opts: { onSessionId?: (sid: string) => void }) => {
      if (args[0] === 'exec') {
        const prompt = args[args.length - 1];
        seq += 1;
        const sid = `ses_owned_0${seq}`;
        if (prompt.includes('background')) {
          opts.onSessionId?.(sid);
          sessions.set(sid, { status: 'running', answer: null });
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: sid }, outcome: 'timed_out' }),
            stderr: '',
            timedOut: true,
          };
        }
        sessions.set(sid, { status: 'idle', answer: `Result for ${sid}` });
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: sid }, outcome: 'completed', answer: `Result for ${sid}` }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && args[1] === 'list') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            sessions: [...sessions.entries()].map(([id, s]) => ({
              id,
              status: s.status,
              updatedAt: '2026-12-19T12:00:00Z',
            })),
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && args[1] === 'inspect') {
        const sid = args[args.length - 1];
        const rec = sessions.get(sid);
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: sid, status: rec?.status ?? 'idle' }, answer: rec?.answer ?? null, error: null }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && (args[1] === 'queue' || args[1] === 'steer')) {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ outcome: args[1] }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && args[1] === 'resume') {
        const sid = args[args.length - 2];
        sessions.set(sid, { status: 'idle', answer: `Resumed ${sid}` });
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: sid }, outcome: 'completed', answer: `Resumed ${sid}` }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && args[1] === 'stop') {
        const sid = args[args.length - 1];
        sessions.set(sid, { status: 'stopped', answer: null });
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ outcome: 'stopped' }),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    };

    const h1 = createTestHarness(dir, handler, { ASIDE_COCKPIT_SESSION_SCOPE: 'owned' });
    assert.equal(existsSync(h1.config.sessionOwnersPath), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(h1.config.sessionOwnersPath).mode & 0o777, 0o600);
    }

    const emptyList = await h1.core.sessionList();
    assert.equal(emptyList.ok, true);
    if (emptyList.ok) {
      assert.deepEqual(emptyList.data.sessions, []);
      assert.equal(emptyList.data.total, 0);
    }
    assert.equal(h1.calls.length, 0);

    const r1 = await h1.core.execTask({ prompt: 'Sync task', idempotency_key: 'idem_sync_1' });
    assert.equal(r1.ok, true);
    if (!r1.ok) return;
    assert.equal(r1.data.session_id, 'ses_owned_01');

    const r2 = await h1.core.execTask({ prompt: 'Long background task', idempotency_key: 'idem_bg_1' });
    assert.equal(r2.ok, true);
    if (!r2.ok) return;
    assert.equal(r2.data.status, 'running');
    assert.equal(r2.data.session_id, 'ses_owned_02');
    assert.equal(r2.data.backgrounded, true);

    const queued = await h1.core.execTask({ session_id: 'ses_owned_02', prompt: 'Queue follow-up' });
    assert.equal(queued.ok, true);
    if (queued.ok) assert.equal(queued.data.status, 'queued');

    const steered = await h1.core.execTask({ session_id: 'ses_owned_02', prompt: 'Steer follow-up', steer: true });
    assert.equal(steered.ok, true);
    if (steered.ok) assert.equal(steered.data.status, 'steered');

    const listed = await h1.core.sessionList();
    assert.equal(listed.ok, true);
    if (listed.ok) {
      const ids = (listed.data.sessions as Array<{ session_id: string }>).map((s) => s.session_id).sort();
      assert.deepEqual(ids, ['ses_owned_01', 'ses_owned_02']);
      assert.equal(listed.data.total, 2);
    }

    const storeData = JSON.parse(readFileSync(h1.config.sessionOwnersPath, 'utf8')) as {
      version: number;
      owner_id: string;
      sessions: Record<string, { owner_id: string }>;
    };
    assert.equal(storeData.version, 1);
    assert.match(storeData.owner_id, /^own_[a-f0-9]{48}$/);
    assert.equal(storeData.sessions.ses_owned_01.owner_id, storeData.owner_id);
    assert.equal(storeData.sessions.ses_owned_02.owner_id, storeData.owner_id);

    assert.equal(JSON.stringify(r1.data).includes(storeData.owner_id), false);
    assert.equal(JSON.stringify(r2.data).includes(storeData.owner_id), false);
    if (existsSync(h1.config.logPath)) {
      assert.equal(readFileSync(h1.config.logPath, 'utf8').includes(storeData.owner_id), false);
    }

    const doneEvents: DoneEvent[] = [];
    const h2 = createTestHarness(
      dir,
      handler,
      { ASIDE_COCKPIT_SESSION_SCOPE: 'owned' },
      (ev) => { doneEvents.push(ev); },
    );

    const inspPrefixed = await h2.core.sessionInspect({ session_id: '2026-12-19_ses_owned_01', wait_sec: 0 });
    assert.equal(inspPrefixed.ok, true);
    if (inspPrefixed.ok) assert.equal(inspPrefixed.data.answer, 'Result for ses_owned_01');

    const replayDone = await h2.core.execTask({ prompt: 'Sync task', idempotency_key: 'idem_sync_1' });
    assert.equal(replayDone.ok, true);
    if (replayDone.ok) {
      assert.equal(replayDone.data.reattached, true);
      assert.equal(replayDone.data.session_id, 'ses_owned_01');
      assert.equal(replayDone.data.answer, 'Result for ses_owned_01');
    }

    const resumed = await h2.core.execTask({ session_id: 'ses_owned_01', prompt: 'Follow up after restart' });
    assert.equal(resumed.ok, true);
    if (resumed.ok) assert.equal(resumed.data.answer, 'Resumed ses_owned_01');

    sessions.set('ses_owned_02', { status: 'idle', answer: 'Background finished after restart' });
    const swept = await h2.core.sweep();
    assert.deepEqual(swept.done, ['ses_owned_02']);
    const bgDone = doneEvents.filter((ev) => ev.backgrounded);
    assert.equal(bgDone.length, 1);
    assert.equal(bgDone[0].session_id, 'ses_owned_02');
    assert.equal(bgDone[0].answer, 'Background finished after restart');

    const stopped = await h2.core.sessionStop({ session_id: 'ses_owned_01' });
    assert.equal(stopped.ok, true);
    if (stopped.ok) assert.equal(stopped.data.status, 'stopped');

    const inspAfterStop = await h2.core.sessionInspect({ session_id: 'ses_owned_01', wait_sec: 0 });
    assert.equal(inspAfterStop.ok, true);
  } finally {
    cleanup();
  }
});

test('cross-seat isolation blocks all operations on another seat session with zero CLI calls', async () => {
  const seatA = makeTempDir('seat-a-');
  const seatB = makeTempDir('seat-b-');
  try {
    let seq = 0;
    const makeHandler = () => async (_cmd: string, args: string[]) => {
      if (args[0] === 'exec') {
        seq += 1;
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: `ses_seat_${seq}` }, outcome: 'completed', answer: `ans_${seq}` }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && args[1] === 'list') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            sessions: [
              { id: 'ses_seat_1', status: 'idle', updatedAt: '2026-12-19T12:00:00Z' },
              { id: 'ses_seat_2', status: 'idle', updatedAt: '2026-12-19T12:01:00Z' },
            ],
          }),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected CLI call: ${args.join(' ')}`);
    };

    const a = createTestHarness(seatA.dir, makeHandler(), { ASIDE_COCKPIT_SESSION_SCOPE: 'owned' });
    const b = createTestHarness(seatB.dir, makeHandler(), { ASIDE_COCKPIT_SESSION_SCOPE: 'owned' });

    const createdA = await a.core.execTask({ prompt: 'Seat A private task' });
    assert.equal(createdA.ok, true);
    if (!createdA.ok) return;
    assert.equal(createdA.data.session_id, 'ses_seat_1');

    const bInspect = await b.core.sessionInspect({ session_id: 'ses_seat_1', wait_sec: 0 });
    const bInspectPrefixed = await b.core.sessionInspect({ session_id: '2026-12-19_ses_seat_1', wait_sec: 0 });
    const bStop = await b.core.sessionStop({ session_id: 'ses_seat_1' });
    const bResume = await b.core.execTask({ session_id: 'ses_seat_1', prompt: 'Read A' });
    const bSteer = await b.core.execTask({ session_id: 'ses_seat_1', prompt: 'Hijack A', steer: true });
    const bListEmpty = await b.core.sessionList();

    assert.equal(bInspect.ok, false);
    assert.equal(bInspectPrefixed.ok, false);
    assert.equal(bStop.ok, false);
    assert.equal(bResume.ok, false);
    assert.equal(bSteer.ok, false);
    assert.equal(bListEmpty.ok, true);
    if (bListEmpty.ok) assert.deepEqual(bListEmpty.data.sessions, []);
    assert.equal(b.calls.length, 0);

    const createdB = await b.core.execTask({ prompt: 'Seat B task' });
    assert.equal(createdB.ok, true);
    if (!createdB.ok) return;
    assert.equal(createdB.data.session_id, 'ses_seat_2');

    const bList = await b.core.sessionList();
    assert.equal(bList.ok, true);
    if (bList.ok) {
      assert.deepEqual(
        (bList.data.sessions as Array<{ session_id: string }>).map((s) => s.session_id),
        ['ses_seat_2'],
      );
      assert.equal(bList.data.total, 1);
    }

    const aCallsBefore = a.calls.length;
    const aTryB = await a.core.sessionInspect({ session_id: 'ses_seat_2', wait_sec: 0 });
    const aStopB = await a.core.sessionStop({ session_id: 'ses_seat_2' });
    const aExecB = await a.core.execTask({ session_id: 'ses_seat_2', prompt: 'Cross seat' });
    assert.equal(aTryB.ok, false);
    assert.equal(aStopB.ok, false);
    assert.equal(aExecB.ok, false);
    assert.equal(a.calls.length, aCallsBefore);
  } finally {
    seatA.cleanup();
    seatB.cleanup();
  }
});

test('pre-update inflight entries without ownership are never grandfathered, migrated, inspected, steered, or swept', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(dir, 'inflight.json'),
      JSON.stringify({
        version: 1,
        entries: {
          run_pre_1: {
            run_id: 'run_pre_1',
            session_id: 'ses_pre_running',
            idempotency_key: 'idem_pre_run',
            prompt_hash: hashPrompt('Check preexisting billing'),
            status: 'running',
            started_at: nowIso,
            updated_at: nowIso,
          },
          run_pre_2: {
            run_id: 'run_pre_2',
            session_id: 'ses_pre_done',
            idempotency_key: 'idem_pre_done',
            prompt_hash: hashPrompt('Check preexisting inbox'),
            status: 'completed',
            started_at: nowIso,
            updated_at: nowIso,
            finished_at: nowIso,
          },
        },
      }, null, 2) + '\n',
      { mode: 0o600 },
    );

    const doneEvents: DoneEvent[] = [];
    const h = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'exec') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_fresh_local_01' }, outcome: 'completed', answer: 'Fresh' }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`forbidden CLI call on preexisting session: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_SESSION_SCOPE: 'owned' },
      (ev) => { doneEvents.push(ev); },
    );

    const r1 = await h.core.sessionInspect({ session_id: 'ses_pre_running', wait_sec: 0 });
    const r2 = await h.core.sessionInspect({ session_id: 'ses_pre_done', wait_sec: 0 });
    const r3 = await h.core.sessionStop({ session_id: 'ses_pre_running' });
    const r4 = await h.core.execTask({ session_id: 'ses_pre_running', prompt: 'queue' });
    const r5 = await h.core.execTask({ session_id: 'ses_pre_running', prompt: 'steer', steer: true });
    const r6 = await h.core.execTask({ session_id: 'ses_pre_done', prompt: 'resume' });
    const rList = await h.core.sessionList();
    const rSweep = await h.core.sweep();

    assert.equal(r1.ok, false);
    assert.equal(r2.ok, false);
    assert.equal(r3.ok, false);
    assert.equal(r4.ok, false);
    assert.equal(r5.ok, false);
    assert.equal(r6.ok, false);
    assert.equal(rList.ok, true);
    if (rList.ok) assert.deepEqual(rList.data.sessions, []);
    assert.deepEqual(rSweep, { done: [], pending: [], expired: [] });
    assert.equal(doneEvents.length, 0);
    assert.equal(h.calls.length, 0);

    const rDupIdem = await h.core.execTask({
      prompt: 'Check preexisting billing',
      idempotency_key: 'idem_pre_run',
      steer: true,
    });
    assert.equal(rDupIdem.ok, true);
    if (rDupIdem.ok) {
      assert.equal(rDupIdem.data.session_id, 'ses_fresh_local_01');
      assert.equal(rDupIdem.data.reattached, undefined);
    }
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].args[0], 'exec');

    const rStillDenied = await h.core.sessionInspect({ session_id: 'ses_pre_running', wait_sec: 0 });
    assert.equal(rStillDenied.ok, false);
    assert.equal(h.calls.length, 1);
  } finally {
    cleanup();
  }
});

test('stale owner_id, tampered inflight, missing store, and corrupt store all fail closed with zero CLI calls', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h1 = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'exec') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_valid_01' }, outcome: 'completed', answer: 'ok' }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_SESSION_SCOPE: 'owned' },
    );
    const created = await h1.core.execTask({ prompt: 'Initial owned session' });
    assert.equal(created.ok, true);

    const storeJson = JSON.parse(readFileSync(h1.config.sessionOwnersPath, 'utf8')) as {
      version: number;
      owner_id: string;
      sessions: Record<string, unknown>;
    };
    const nowIso = new Date().toISOString();
    const staleOwnerId = `own_${'b'.repeat(48)}`;

    writeFileSync(
      h1.config.inflightPath,
      JSON.stringify({
        version: 1,
        entries: {
          run_stale: {
            run_id: 'run_stale',
            session_id: 'ses_stale_01',
            owner_id: staleOwnerId,
            idempotency_key: 'idem_stale',
            prompt_hash: hashPrompt('Stale task'),
            status: 'running',
            started_at: nowIso,
            updated_at: nowIso,
          },
          run_tampered: {
            run_id: 'run_tampered',
            session_id: 'ses_tampered_01',
            owner_id: storeJson.owner_id,
            idempotency_key: 'idem_tampered',
            prompt_hash: hashPrompt('Tampered task'),
            status: 'running',
            started_at: nowIso,
            updated_at: nowIso,
          },
        },
      }, null, 2) + '\n',
      { mode: 0o600 },
    );

    const h2 = createTestHarness(
      dir,
      async (_cmd, args) => {
        throw new Error(`forbidden CLI call: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_SESSION_SCOPE: 'owned' },
    );

    assert.equal((await h2.core.sessionInspect({ session_id: 'ses_stale_01', wait_sec: 0 })).ok, false);
    assert.equal((await h2.core.sessionInspect({ session_id: 'ses_tampered_01', wait_sec: 0 })).ok, false);
    assert.equal((await h2.core.sessionStop({ session_id: 'ses_tampered_01' })).ok, false);
    assert.equal((await h2.core.execTask({ session_id: 'ses_tampered_01', prompt: 'steer', steer: true })).ok, false);
    assert.deepEqual(await h2.core.sweep(), { done: [], pending: [], expired: [] });
    assert.equal(h2.calls.length, 0);

    writeFileSync(
      h1.config.sessionOwnersPath,
      JSON.stringify({
        version: 1,
        owner_id: storeJson.owner_id,
        sessions: {
          ...storeJson.sessions,
          ses_injected_foreign: {
            session_id: 'ses_injected_foreign',
            owner_id: staleOwnerId,
            created_at: nowIso,
          },
          ses_injected_old: {
            session_id: 'ses_injected_old',
            created_at: nowIso,
          },
        },
      }, null, 2) + '\n',
      { mode: 0o600 },
    );

    const hInjected = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'session' && args[1] === 'inspect' && args[args.length - 1] === 'ses_valid_01') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_valid_01', status: 'idle' }, answer: 'still ok', error: null }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`forbidden CLI call: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_SESSION_SCOPE: 'owned' },
    );
    assert.equal((await hInjected.core.sessionInspect({ session_id: 'ses_injected_foreign', wait_sec: 0 })).ok, false);
    assert.equal((await hInjected.core.sessionInspect({ session_id: 'ses_injected_old', wait_sec: 0 })).ok, false);
    assert.equal(hInjected.calls.length, 0);
    assert.equal((await hInjected.core.sessionInspect({ session_id: 'ses_valid_01', wait_sec: 0 })).ok, true);
    assert.equal(hInjected.calls.length, 1);

    rmSync(h1.config.sessionOwnersPath);
    const hMissing = createTestHarness(
      dir,
      async (_cmd, args) => {
        throw new Error(`forbidden CLI call after missing store: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_SESSION_SCOPE: 'owned' },
    );
    assert.equal((await hMissing.core.sessionInspect({ session_id: 'ses_valid_01', wait_sec: 0 })).ok, false);
    assert.deepEqual(await hMissing.core.sweep(), { done: [], pending: [], expired: [] });
    assert.equal(hMissing.calls.length, 0);

    for (const corruptPayload of [
      '{not-json',
      JSON.stringify({ version: 2, owner_id: storeJson.owner_id, sessions: {} }),
      JSON.stringify({ version: 1, owner_id: 'bad', sessions: {} }),
      JSON.stringify({ version: 1, owner_id: storeJson.owner_id, sessions: [] }),
    ]) {
      writeFileSync(h1.config.sessionOwnersPath, corruptPayload, { mode: 0o600 });
      const hCorrupt = createTestHarness(
        dir,
        async (_cmd, args) => {
          throw new Error(`forbidden CLI call on corrupt store: ${args.join(' ')}`);
        },
        { ASIDE_COCKPIT_SESSION_SCOPE: 'owned' },
      );
      assert.equal((await hCorrupt.core.execTask({ prompt: 'Blocked by corrupt store' })).ok, false);
      assert.equal((await hCorrupt.core.execTask({ session_id: 'ses_valid_01', prompt: 'Blocked' })).ok, false);
      assert.equal((await hCorrupt.core.sessionList()).ok, false);
      assert.equal((await hCorrupt.core.sessionInspect({ session_id: 'ses_valid_01', wait_sec: 0 })).ok, false);
      assert.equal((await hCorrupt.core.sessionStop({ session_id: 'ses_valid_01' })).ok, false);
      assert.deepEqual(await hCorrupt.core.sweep(), { done: [], pending: [], expired: [] });
      assert.equal(hCorrupt.calls.length, 0);
      assert.equal(readFileSync(h1.config.sessionOwnersPath, 'utf8'), corruptPayload);
    }
  } finally {
    cleanup();
  }
});

test('owned mode rejects profile_id overrides with zero CLI calls while preserving server-configured profile', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'exec') {
          assert.ok(args.includes('--profile'));
          assert.equal(args[args.indexOf('--profile') + 1], 'prof_server_trusted');
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_prof_01' }, outcome: 'completed', answer: 'ok' }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      {
        ASIDE_COCKPIT_SESSION_SCOPE: 'owned',
        ASIDE_COCKPIT_PROFILE: 'prof_server_trusted',
      },
    );

    const overrideDiff = await h.core.execTask({ prompt: 'Run', profile_id: 'prof_other' });
    const overrideSame = await h.core.execTask({ prompt: 'Run', profile_id: 'prof_server_trusted' });
    const overrideInvalid = await h.core.execTask({ prompt: 'Run', profile_id: '../bad' });

    assert.equal(overrideDiff.ok, false);
    if (!overrideDiff.ok) assert.equal(overrideDiff.error, 'access_denied');
    assert.equal(overrideSame.ok, false);
    if (!overrideSame.ok) assert.equal(overrideSame.error, 'access_denied');
    assert.equal(overrideInvalid.ok, false);
    if (!overrideInvalid.ok) assert.equal(overrideInvalid.error, 'access_denied');
    assert.equal(h.calls.length, 0);

    const trusted = await h.core.execTask({ prompt: 'Run with server profile' });
    assert.equal(trusted.ok, true);
    assert.equal(h.calls.length, 1);
  } finally {
    cleanup();
  }
});

test('failed exec and user-content spoofing never bind ownership, and same-seat concurrent duplicates coalesce safely', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => { releaseSlow = r; });

    const h = createTestHarness(
      dir,
      async (_cmd, args, opts) => {
        if (args[0] === 'exec') {
          const prompt = args[args.length - 1];
          if (prompt === 'Fail exec') {
            opts.onSessionId?.('ses_failed_01');
            return {
              code: 1,
              signal: null,
              stdout: JSON.stringify({ session: { id: 'ses_failed_01' }, error: 'daemon error' }),
              stderr: '',
              timedOut: false,
            };
          }
          if (prompt.includes('ses_victim_999')) {
            opts.onSessionId?.('ses_victim_999');
            return {
              code: 0,
              signal: null,
              stdout: '',
              stderr: 'Starting: please inspect ses_victim_999',
              timedOut: true,
            };
          }
          if (prompt.includes('ses_plain_888')) {
            opts.onSessionId?.('ses_plain_888');
            return {
              code: 0,
              signal: null,
              stdout: 'unstructured output ses_plain_888',
              stderr: '',
              timedOut: false,
            };
          }
          if (prompt === 'Concurrent task') {
            setTimeout(() => opts.onSessionId?.('ses_concurrent_01'), 10);
            await slowGate;
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({ session: { id: 'ses_concurrent_01' }, outcome: 'timed_out' }),
              stderr: '',
              timedOut: true,
            };
          }
        }
        if (args[0] === 'session' && args[1] === 'steer') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ outcome: 'steer' }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_SESSION_SCOPE: 'owned' },
    );

    const failed = await h.core.execTask({ prompt: 'Fail exec' });
    assert.equal(failed.ok, false);
    const callsAfterFail = h.calls.length;
    assert.equal((await h.core.sessionInspect({ session_id: 'ses_failed_01', wait_sec: 0 })).ok, false);
    assert.equal((await h.core.sessionStop({ session_id: 'ses_failed_01' })).ok, false);
    assert.equal((await h.core.execTask({ session_id: 'ses_failed_01', prompt: 'retry' })).ok, false);
    assert.equal(h.calls.length, callsAfterFail);

    const spoofBg = await h.core.execTask({ prompt: 'please inspect ses_victim_999' });
    assert.equal(spoofBg.ok, true);
    const spoofPlain = await h.core.execTask({ prompt: 'echo ses_plain_888' });
    assert.equal(spoofPlain.ok, true);
    const callsAfterSpoof = h.calls.length;
    assert.equal((await h.core.sessionInspect({ session_id: 'ses_victim_999', wait_sec: 0 })).ok, false);
    assert.equal((await h.core.sessionInspect({ session_id: 'ses_plain_888', wait_sec: 0 })).ok, false);
    assert.equal(h.calls.length, callsAfterSpoof);

    const p1 = h.core.execTask({ prompt: 'Concurrent task', idempotency_key: 'idem_conc_1', timeout_sec: 2 });
    await new Promise((r) => setTimeout(r, 5));
    const p2 = h.core.execTask({ prompt: 'Concurrent task', idempotency_key: 'idem_conc_1', steer: true, timeout_sec: 2 });
    const p3 = h.core.execTask({ prompt: 'Concurrent task', timeout_sec: 2 });

    const r2 = await p2;
    const r3 = await p3;
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);
    if (r2.ok) {
      assert.equal(r2.data.status, 'running');
      assert.equal(r2.data.reattached, true);
      assert.equal(r2.data.session_id, 'ses_concurrent_01');
    }
    if (r3.ok) {
      assert.equal(r3.data.status, 'running');
      assert.equal(r3.data.reattached, true);
      assert.equal(r3.data.session_id, 'ses_concurrent_01');
    }
    assert.equal(h.calls.filter((c) => c.args[0] === 'session' && c.args[1] === 'steer').length, 0);

    releaseSlow();
    const r1 = await p1;
    assert.equal(r1.ok, true);
    if (r1.ok) assert.equal(r1.data.session_id, 'ses_concurrent_01');

    const steerAfterConfirm = await h.core.execTask({ prompt: 'Concurrent task', idempotency_key: 'idem_conc_1', steer: true });
    assert.equal(steerAfterConfirm.ok, true);
    if (steerAfterConfirm.ok) {
      assert.equal(steerAfterConfirm.data.status, 'steered');
      assert.equal(steerAfterConfirm.data.session_id, 'ses_concurrent_01');
    }
    assert.equal(h.calls.filter((c) => c.args[0] === 'session' && c.args[1] === 'steer').length, 1);
  } finally {
    cleanup();
  }
});

test('unwritable ownership store path fails closed without invoking CLI', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const blockerFile = join(dir, 'not-a-dir');
    writeFileSync(blockerFile, 'file');
    const config = loadConfig(
      { ASIDE_COCKPIT_STATE_DIR: dir, ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside', ASIDE_COCKPIT_SESSION_SCOPE: 'owned' },
      { sessionOwnersPath: join(blockerFile, 'session-owners.json') },
    );
    const inflight = new Inflight(config.inflightPath);
    const logger = createLog({ logPath: config.logPath, alertsPath: config.alertsPath });
    const mock = createMockRunner(() => {
      throw new Error('CLI must not run when ownership store cannot initialize');
    });
    const core = createAside({ config, runner: mock.runner, inflight, logger });

    const res = await core.execTask({ prompt: 'Should fail closed' });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error, 'ownership_error');
    assert.equal(mock.calls.length, 0);
  } finally {
    cleanup();
  }
});

test('owned mode never binds unstructured stdout/stderr capturedSid even when not present in prompt', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(
      dir,
      async (_cmd, args, opts) => {
        if (args[0] === 'exec') {
          const prompt = args[args.length - 1];
          if (prompt === 'bg-unstructured') {
            opts.onSessionId?.('ses_other_bg_777');
            return {
              code: 0,
              signal: null,
              stdout: '',
              stderr: 'debug log mentions ses_other_bg_777',
              timedOut: true,
            };
          }
          if (prompt === 'json-no-sid') {
            opts.onSessionId?.('ses_other_json_666');
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({ outcome: 'completed', answer: 'done' }),
              stderr: 'warn mentions ses_other_json_666',
              timedOut: false,
            };
          }
          if (prompt === 'plain-unstructured') {
            opts.onSessionId?.('ses_other_plain_555');
            return {
              code: 0,
              signal: null,
              stdout: 'plain output mentioning ses_other_plain_555',
              stderr: '',
              timedOut: false,
            };
          }
          if (prompt === 'structured-ok') {
            opts.onSessionId?.('ses_other_ignored_444');
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({ session: { id: 'ses_structured_ok_1' }, outcome: 'completed', answer: 'ok' }),
              stderr: 'warn mentions ses_other_ignored_444',
              timedOut: false,
            };
          }
        }
        if (args[0] === 'session' && args[1] === 'inspect' && args[args.length - 1] === 'ses_structured_ok_1') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_structured_ok_1', status: 'idle' }, answer: 'ok', error: null }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected CLI call: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_SESSION_SCOPE: 'owned' },
    );

    const bgRes = await h.core.execTask({ prompt: 'bg-unstructured' });
    assert.equal(bgRes.ok, true);
    if (bgRes.ok) assert.equal(bgRes.data.session_id, null);

    const jsonNoSidRes = await h.core.execTask({ prompt: 'json-no-sid' });
    assert.equal(jsonNoSidRes.ok, true);
    if (jsonNoSidRes.ok) assert.equal(jsonNoSidRes.data.session_id, null);

    const plainRes = await h.core.execTask({ prompt: 'plain-unstructured' });
    assert.equal(plainRes.ok, true);
    if (plainRes.ok) assert.equal(plainRes.data.session_id, null);

    const structuredRes = await h.core.execTask({ prompt: 'structured-ok' });
    assert.equal(structuredRes.ok, true);
    if (structuredRes.ok) assert.equal(structuredRes.data.session_id, 'ses_structured_ok_1');

    const callsBeforeChecks = h.calls.length;
    for (const foreignSid of ['ses_other_bg_777', 'ses_other_json_666', 'ses_other_plain_555', 'ses_other_ignored_444']) {
      assert.equal((await h.core.sessionInspect({ session_id: foreignSid, wait_sec: 0 })).ok, false);
      assert.equal((await h.core.sessionStop({ session_id: foreignSid })).ok, false);
      assert.equal((await h.core.execTask({ session_id: foreignSid, prompt: 'hijack' })).ok, false);
    }
    assert.equal(h.calls.length, callsBeforeChecks, 'unstructured capturedSid must never be bound or forwarded');

    const ownStore = JSON.parse(readFileSync(h.config.sessionOwnersPath, 'utf8')) as { sessions: Record<string, unknown> };
    assert.deepEqual(Object.keys(ownStore.sessions), ['ses_structured_ok_1']);

    const inflightRaw = JSON.parse(readFileSync(h.config.inflightPath, 'utf8')) as {
      entries: Record<string, { session_id: string | null }>;
    };
    for (const entry of Object.values(inflightRaw.entries)) {
      if (entry.session_id !== null) {
        assert.equal(entry.session_id, 'ses_structured_ok_1');
      }
    }

    const inspectOwned = await h.core.sessionInspect({ session_id: 'ses_structured_ok_1', wait_sec: 0 });
    assert.equal(inspectOwned.ok, true);
  } finally {
    cleanup();
  }
});
