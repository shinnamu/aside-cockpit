import assert from 'node:assert/strict';
import test from 'node:test';
import { createAside, DEFAULT_POLL_AFTER_SEC } from '../src/aside.ts';
import { loadConfig } from '../src/config.ts';
import { Inflight } from '../src/inflight.ts';
import { createLog } from '../src/log.ts';
import {
  isValidProfileId,
  parseBrowserProfiles,
  parseHistoryRead,
  parseHistorySearch,
  parseMemorySearch,
  parseSessionInspect,
  parseSessionList,
} from '../src/parse.ts';
import { createMockRunner, createTestHarness, makeTempDir } from './helpers.ts';

test('session_list, session_inspect, and session_stop normalize real aside JSON shapes', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'session' && args[1] === 'list') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            sessions: [
              { id: 'older1234', title: 'Older', status: 'idle', updatedAt: '2026-12-11T10:00:00Z' },
              { id: 'newer5678', title: 'Waiting', status: 'suspended', updatedAt: '2026-12-12T02:00:00Z' },
            ],
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && args[1] === 'inspect') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            session: {
              id: 'newer5678',
              title: 'Waiting',
              status: 'suspended',
              queuedMessages: [{ role: 'user' }],
              steeringMessages: [],
              toolState: { question: { prompt: '2FA code?' } },
            },
            answer: null,
            error: null,
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && args[1] === 'stop') {
        return { code: 0, signal: null, stdout: JSON.stringify({ outcome: 'stopped' }), stderr: '', timedOut: false };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const list = await h.core.sessionList({ limit: 10 });
    assert.equal(list.ok, true);
    if (list.ok) {
      const sessions = list.data.sessions as Array<Record<string, unknown>>;
      assert.equal(sessions[0].session_id, 'newer5678');
      assert.equal(sessions[0].status, 'suspended');
      assert.equal(sessions[1].status, 'idle');
    }

    const insp = await h.core.sessionInspect({ session_id: '2026-12-12_newer5678' });
    assert.equal(insp.ok, true);
    if (insp.ok) {
      assert.equal(insp.data.session_id, 'newer5678');
      assert.equal(insp.data.status, 'suspended');
      assert.equal(insp.data.queued_count, 1);
      assert.equal(insp.data.steering_count, 0);
    }

    const stopped = await h.core.sessionStop({ session_id: 'newer5678' });
    assert.equal(stopped.ok, true);
    if (stopped.ok) assert.equal(stopped.data.status, 'stopped');
  } finally {
    cleanup();
  }
});

test('memory_search OR-merges/deduplicates, memory_read rejects path traversal, history parsers handle real CLI format', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'memory' && args[1] === 'search') {
        const q = args[args.length - 1];
        if (q === 'alpha') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify([
              { path: '/mem/a.md', excerpt: 'A', chunkId: 'c1', relevance: 0.9 },
              { path: '/mem/b.md', excerpt: 'B', chunkId: 'c2', relevance: 0.4 },
            ]),
            stderr: '',
            timedOut: false,
          };
        }
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify([
            { path: '/mem/a.md', excerpt: 'A', chunkId: 'c1', relevance: 0.8 },
            { path: '/mem/c.md', excerpt: 'C', chunkId: 'c3', relevance: 0.7 },
          ]),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'memory' && args[1] === 'show') {
        const targetPath = args[args.length - 1];
        if (targetPath === '/mem/long.md') {
          return { code: 0, signal: null, stdout: 'line1\nline2\nline3\nline4\n', stderr: '', timedOut: false };
        }
        return { code: 0, signal: null, stdout: '# Note content\n', stderr: '', timedOut: false };
      }
      if (args[0] === 'history' && args[1] === 'search') {
        const last = args[args.length - 1];
        if (last === 'foo') {
          return {
            code: 0,
            signal: null,
            stdout: '2026-12-12 Sat\n  03:23 Antigravity "Foo" ⟨e:shared⟩ click\n  03:24 Antigravity "Foo2" ⟨e:onlyfoo⟩ click\n',
            stderr: '',
            timedOut: false,
          };
        }
        if (last === 'bar') {
          return {
            code: 0,
            signal: null,
            stdout: '2026-12-12 Sat\n  03:23 Antigravity "Foo" ⟨e:shared⟩ click\n  03:25 Antigravity "Bar" ⟨e:onlybar⟩ click\n',
            stderr: '',
            timedOut: false,
          };
        }
        return {
          code: 0,
          signal: null,
          stdout: '2026-12-12 Sat\n  03:23 Antigravity "Work" ⟨e:abc123⟩ click\n[More: to="2026-12-12T03:23:39.553+01:00", offset=0]\n',
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'history' && args[1] === 'read') {
        return {
          code: 0,
          signal: null,
          stdout: '⟨e:abc123⟩ 2026-12-12 Sat 03:23:44 Antigravity "Work" click\n  text: "hello"\n',
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    }, { ASIDE_COCKPIT_ALLOW_MEMORY: 'true' });

    const ms = await h.core.memorySearch({ queries: ['alpha', 'beta'], max_results: 5 });
    assert.equal(ms.ok, true);
    if (ms.ok) {
      const results = ms.data.results as Array<{ chunk_id: string; score: number }>;
      assert.deepEqual(results.map((r) => r.chunk_id), ['c1', 'c3', 'c2']);
      assert.equal(results[0].score, 0.9);
      assert.equal('freshness' in ms.data, false);
      assert.equal('note' in ms.data, false);
    }

    const mr = await h.core.memoryRead({ path: '/mem/a.md' });
    assert.equal(mr.ok, true);
    if (mr.ok) {
      assert.equal(mr.data.content, '# Note content\n');
      assert.equal('offset' in mr.data, false);
      assert.equal('total_lines' in mr.data, false);
      assert.equal('freshness' in mr.data, false);
      assert.equal('note' in mr.data, false);
    }

    const mrPage1 = await h.core.memoryRead({ path: '/mem/long.md', offset: 1, limit: 2 });
    assert.equal(mrPage1.ok, true);
    if (mrPage1.ok) {
      assert.deepEqual(mrPage1.data, {
        path: '/mem/long.md',
        content: 'line1\nline2',
        offset: 1,
        total_lines: 4,
        truncated: true,
        next_offset: 3,
      });
    }

    const mrPage2 = await h.core.memoryRead({ path: '/mem/long.md', offset: 3, limit: 2 });
    assert.equal(mrPage2.ok, true);
    if (mrPage2.ok) {
      assert.deepEqual(mrPage2.data, {
        path: '/mem/long.md',
        content: 'line3\nline4',
        offset: 3,
        total_lines: 4,
      });
    }

    const mrOffsetOnly = await h.core.memoryRead({ path: '/mem/long.md', offset: 2 });
    assert.equal(mrOffsetOnly.ok, true);
    if (mrOffsetOnly.ok) {
      assert.deepEqual(mrOffsetOnly.data, {
        path: '/mem/long.md',
        content: 'line2\nline3\nline4',
        offset: 2,
        total_lines: 4,
      });
    }

    const mrLimitOnly = await h.core.memoryRead({ path: '/mem/long.md', limit: 2 });
    assert.equal(mrLimitOnly.ok, true);
    if (mrLimitOnly.ok) {
      assert.deepEqual(mrLimitOnly.data, {
        path: '/mem/long.md',
        content: 'line1\nline2',
        offset: 1,
        total_lines: 4,
        truncated: true,
        next_offset: 3,
      });
    }

    const badRead = await h.core.memoryRead({ path: '../../etc/passwd' });
    assert.equal(badRead.ok, false);
    if (!badRead.ok) assert.equal(badRead.error, 'invalid_path');

    const hs = await h.core.historySearch({ limit: 5 });
    assert.equal(hs.ok, true);
    if (hs.ok) {
      assert.equal(hs.data.next_to, '2026-12-12T03:23:39.553+01:00');
      assert.equal((hs.data.entries as Array<{ id: string }>)[0].id, 'e:abc123');
      assert.equal('freshness' in hs.data, false);
      assert.equal('note' in hs.data, false);
    }

    const hsMulti = await h.core.historySearch({ queries: ['foo', 'bar'], limit: 5 });
    assert.equal(hsMulti.ok, true);
    if (hsMulti.ok) {
      assert.deepEqual(
        (hsMulti.data.entries as Array<{ id: string }>).map((e) => e.id),
        ['e:shared', 'e:onlybar', 'e:onlyfoo'],
      );
      assert.equal(hsMulti.data.next_to, undefined);
      assert.equal('freshness' in hsMulti.data, false);
      assert.equal('note' in hsMulti.data, false);
    }

    const hsMultiCapped = await h.core.historySearch({ queries: ['foo', 'bar'], limit: 2 });
    assert.equal(hsMultiCapped.ok, true);
    if (hsMultiCapped.ok) {
      assert.deepEqual(
        (hsMultiCapped.data.entries as Array<{ id: string }>).map((e) => e.id),
        ['e:shared', 'e:onlybar'],
      );
    }

    const hr = await h.core.historyRead({ ids: ['e:abc123'] });
    assert.equal(hr.ok, true);
    if (hr.ok) {
      assert.equal((hr.data.items as Array<{ id: string }>)[0].id, 'e:abc123');
      assert.equal('freshness' in hr.data, false);
      assert.equal('note' in hr.data, false);
    }

    assert.equal(parseSessionList('not json'), null);
    assert.equal(parseSessionInspect('{"session":{"id":"x1","status":"idle"},"answer":"[blocked] cannot send"}')?.blocked, true);
    assert.equal(parseMemorySearch('plain fallback', 'q')[0].excerpt, 'plain fallback');
    assert.equal(parseHistorySearch('no id line').entries.length, 0);
    assert.equal(parseHistoryRead('⟨e:1⟩ line1\nline2', ['e:1']).items.length, 1);
  } finally {
    cleanup();
  }
});

test('browser_profiles calls aside host profiles and parses real v2 JSON shapes and profile ids', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'host' && args[1] === 'profiles') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({
              host: 'local',
              profiles: [
                {
                  profileId: '52add816-0c3d-41c9-8d4b-03301ced3d81',
                  label: 'Work (alice)',
                  connected: true,
                },
                {
                  profile_id: 'prof.personal:2',
                  label: 'Personal',
                  connected: false,
                  host: 'remote-mac',
                },
              ],
            }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_ACCOUNT: 'acct_1' },
    );

    const res = await h.core.browserProfiles();
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.host, 'local');
      assert.equal(res.data.total, 2);
      assert.deepEqual(res.data.profiles, [
        {
          profile_id: '52add816-0c3d-41c9-8d4b-03301ced3d81',
          label: 'Work (alice)',
          connected: true,
          host: 'local',
        },
        {
          profile_id: 'prof.personal:2',
          label: 'Personal',
          connected: false,
          host: 'remote-mac',
        },
      ]);
    }

    assert.deepEqual(h.calls[0].args, ['host', 'profiles', '--host', 'local', '--account', 'acct_1', '--json']);

    assert.deepEqual(
      parseBrowserProfiles(JSON.stringify([{ profile_id: 'p1', label: 'Default', connected: true, host: 'h1' }])),
      { profiles: [{ profile_id: 'p1', label: 'Default', connected: true, host: 'h1' }] },
    );
    assert.equal(parseBrowserProfiles('not json'), null);
    assert.equal(parseBrowserProfiles('{}'), null);

    assert.equal(isValidProfileId('52add816-0c3d-41c9-8d4b-03301ced3d81'), true);
    assert.equal(isValidProfileId('prof.work:1_a-b'), true);
    assert.equal(isValidProfileId(''), false);
    assert.equal(isValidProfileId('-leading-dash'), false);
    assert.equal(isValidProfileId('has space'), false);
    assert.equal(isValidProfileId('bad/slash'), false);
    assert.equal(isValidProfileId('a'.repeat(129)), false);
  } finally {
    cleanup();
  }
});

test('sessionInspect bounds answers at 16,000 chars by default and supports offset/max_chars paging', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const shortAnswer = 'a'.repeat(16_000);
    const longAnswer = `${'A'.repeat(16_000)}${'B'.repeat(4_000)}`;
    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'session' && args[1] === 'inspect') {
        const sid = args[args.length - 1];
        const answer = sid === 'ses_short' ? shortAnswer : sid === 'ses_null' ? null : longAnswer;
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            session: { id: sid, status: 'idle', title: 'Bounded' },
            answer,
            error: null,
          }),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const nullRes = await h.core.sessionInspect({ session_id: 'ses_null' });
    assert.equal(nullRes.ok, true);
    if (nullRes.ok) {
      assert.equal(nullRes.data.answer, null);
      assert.equal('answer_truncated' in nullRes.data, false);
    }

    const shortRes = await h.core.sessionInspect({ session_id: 'ses_short' });
    assert.equal(shortRes.ok, true);
    if (shortRes.ok) {
      assert.equal((shortRes.data.answer as string).length, 16_000);
      assert.equal('answer_truncated' in shortRes.data, false);
      assert.equal('answer_total_chars' in shortRes.data, false);
      assert.equal('next_offset' in shortRes.data, false);
    }

    const page1 = await h.core.sessionInspect({ session_id: 'ses_long' });
    assert.equal(page1.ok, true);
    if (page1.ok) {
      assert.equal(page1.data.answer, 'A'.repeat(16_000));
      assert.equal(page1.data.answer_truncated, true);
      assert.equal(page1.data.answer_total_chars, 20_000);
      assert.equal(page1.data.answer_offset, 0);
      assert.equal(page1.data.next_offset, 16_000);
    }

    const page2 = await h.core.sessionInspect({ session_id: 'ses_long', offset: 16_000 });
    assert.equal(page2.ok, true);
    if (page2.ok) {
      assert.equal(page2.data.answer, 'B'.repeat(4_000));
      assert.equal(page2.data.answer_truncated, true);
      assert.equal(page2.data.answer_total_chars, 20_000);
      assert.equal(page2.data.answer_offset, 16_000);
      assert.equal('next_offset' in page2.data, false);
    }

    const clamped = await h.core.sessionInspect({ session_id: 'ses_long', max_chars: 100, offset: -5 });
    assert.equal(clamped.ok, true);
    if (clamped.ok) {
      assert.equal((clamped.data.answer as string).length, 500);
      assert.equal(clamped.data.answer_offset, 0);
      assert.equal(clamped.data.next_offset, 500);
    }
  } finally {
    cleanup();
  }
});

test('sync exec and session resume truncate returned answers over 16,000 chars while preserving full answer for onDone', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const longAnswer = `${'X'.repeat(16_000)}${'Y'.repeat(4_000)}`;
    const doneAnswers: Array<string | null> = [];
    const h = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'exec') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_exec_long' }, outcome: 'completed', answer: longAnswer }),
            stderr: '',
            timedOut: false,
          };
        }
        if (args[0] === 'session' && args[1] === 'inspect') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_exec_long', status: 'idle' }, answer: null, error: null }),
            stderr: '',
            timedOut: false,
          };
        }
        if (args[0] === 'session' && args[1] === 'resume') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_exec_long' }, outcome: 'completed', answer: longAnswer }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      {},
      (ev) => {
        doneAnswers.push(ev.answer);
      },
    );

    const execRes = await h.core.execTask({ prompt: 'large new task' });
    assert.equal(execRes.ok, true);
    if (execRes.ok) {
      assert.equal(execRes.data.answer, 'X'.repeat(16_000));
      assert.equal(execRes.data.answer_truncated, true);
      assert.equal(execRes.data.answer_total_chars, 20_000);
      assert.equal(execRes.data.next_offset, 16_000);
    }

    const resumeRes = await h.core.execTask({ prompt: 'follow up', session_id: 'ses_exec_long' });
    assert.equal(resumeRes.ok, true);
    if (resumeRes.ok) {
      assert.equal(resumeRes.data.answer, 'X'.repeat(16_000));
      assert.equal(resumeRes.data.answer_truncated, true);
      assert.equal(resumeRes.data.answer_total_chars, 20_000);
      assert.equal(resumeRes.data.next_offset, 16_000);
    }

    assert.equal(doneAnswers.length, 2);
    assert.equal(doneAnswers[0]?.length, 20_000);
    assert.equal(doneAnswers[1]?.length, 20_000);
  } finally {
    cleanup();
  }
});

test('sessionInspect long-polls running sessions until completion or timeout and honors wait_sec=0', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const config = loadConfig({ ASIDE_COCKPIT_STATE_DIR: dir, ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside' });
    const inflight = new Inflight(config.inflightPath);
    const logger = createLog({ logPath: config.logPath, alertsPath: config.alertsPath });
    let phaseBySid = new Map<string, number>();

    const mock = createMockRunner(async (_cmd, args) => {
      if (args[0] === 'session' && args[1] === 'inspect') {
        const sid = args[args.length - 1];
        const count = (phaseBySid.get(sid) ?? 0) + 1;
        phaseBySid.set(sid, count);

        if (sid === 'ses_idle_fast') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: sid, status: 'idle' }, answer: 'Already done', error: null }),
            stderr: '',
            timedOut: false,
          };
        }
        if (sid === 'ses_finishes_on_2nd') {
          const done = count >= 2;
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({
              session: { id: sid, status: done ? 'idle' : 'running' },
              answer: done ? 'Finished on poll 2' : null,
              error: null,
            }),
            stderr: '',
            timedOut: false,
          };
        }
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: sid, status: 'running' }, answer: null, error: null }),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const core = createAside({ config, runner: mock.runner, inflight, logger, inspectPollMs: 10 });

    const idleRes = await core.sessionInspect({ session_id: 'ses_idle_fast' });
    assert.equal(idleRes.ok, true);
    assert.equal(phaseBySid.get('ses_idle_fast'), 1);
    if (idleRes.ok) {
      assert.equal(idleRes.data.status, 'idle');
      assert.equal(idleRes.data.answer, 'Already done');
      assert.equal(idleRes.data.poll_after_sec, undefined);
      assert.equal(idleRes.data.next, undefined);
    }

    const poll2Res = await core.sessionInspect({ session_id: 'ses_finishes_on_2nd' });
    assert.equal(poll2Res.ok, true);
    assert.equal(phaseBySid.get('ses_finishes_on_2nd'), 2);
    if (poll2Res.ok) {
      assert.equal(poll2Res.data.status, 'idle');
      assert.equal(poll2Res.data.answer, 'Finished on poll 2');
      assert.equal(poll2Res.data.poll_after_sec, undefined);
      assert.equal(poll2Res.data.next, undefined);
    }

    const stillRunningRes = await core.sessionInspect({ session_id: 'ses_always_running', wait_sec: 1 });
    assert.equal(stillRunningRes.ok, true);
    assert.ok((phaseBySid.get('ses_always_running') ?? 0) >= 2);
    if (stillRunningRes.ok) {
      assert.equal(stillRunningRes.data.status, 'running');
      assert.equal(stillRunningRes.data.poll_after_sec, DEFAULT_POLL_AFTER_SEC);
      assert.equal(stillRunningRes.data.next, 'Still running; wait before calling session_inspect again and do not re-run exec.');
    }

    const immediateRes = await core.sessionInspect({ session_id: 'ses_wait_zero', wait_sec: 0 });
    assert.equal(immediateRes.ok, true);
    assert.equal(phaseBySid.get('ses_wait_zero'), 1);
    if (immediateRes.ok) {
      assert.equal(immediateRes.data.status, 'running');
      assert.equal(immediateRes.data.poll_after_sec, DEFAULT_POLL_AFTER_SEC);
      assert.equal(immediateRes.data.next, 'Still running; wait before calling session_inspect again and do not re-run exec.');
    }
  } finally {
    cleanup();
  }
});

test('sweep never coerces missing/unrecognized status or bodyless error status to completed', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const doneEvents: Array<{ session_id: string | null; status: string; outcome: string | null; error: string | null }> = [];
    const h = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'session' && args[1] === 'inspect') {
          const sid = args[args.length - 1];
          if (sid === 'ses_missing_status') {
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({ session: { id: sid }, answer: null, error: null }),
              stderr: '',
              timedOut: false,
            };
          }
          if (sid === 'ses_error_no_body') {
            return {
              code: 0,
              signal: null,
              stdout: JSON.stringify({ session: { id: sid, status: 'error' }, answer: null, error: null }),
              stderr: '',
              timedOut: false,
            };
          }
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      {},
      (ev) => {
        doneEvents.push({ session_id: ev.session_id, status: ev.status, outcome: ev.outcome, error: ev.error });
      },
    );

    const e1 = h.inflight.preregister({ prompt: 'Unknown status job' });
    h.inflight.attach(e1.run_id, 'ses_missing_status');
    const e2 = h.inflight.preregister({ prompt: 'Bodyless error job' });
    h.inflight.attach(e2.run_id, 'ses_error_no_body');

    const res = await h.core.sweep();
    assert.ok(res.pending.includes('ses_missing_status'));
    assert.ok(res.done.includes('ses_error_no_body'));
    assert.equal(doneEvents.length, 1);
    assert.equal(doneEvents[0].session_id, 'ses_error_no_body');
    assert.equal(doneEvents[0].status, 'error');
    assert.equal(doneEvents[0].outcome, 'errored');
    assert.ok(doneEvents[0].error);

    const inspUnknown = await h.core.sessionInspect({ session_id: 'ses_missing_status', wait_sec: 0 });
    assert.equal(inspUnknown.ok, true);
    if (inspUnknown.ok) assert.equal(inspUnknown.data.status, 'unknown');
  } finally {
    cleanup();
  }
});
