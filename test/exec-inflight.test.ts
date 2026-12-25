import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DEFAULT_POLL_AFTER_SEC } from '../src/aside.ts';
import { createTestHarness, makeTempDir } from './helpers.ts';

test('exec defaults to 20s timeout, enforces 45s hard cap, passes env overrides, and does not auto-archive', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(
      dir,
      async (_cmd, args, opts) => {
        if (args[0] === 'exec') {
          assert.ok(args.includes('--model') && args.includes('group/aside-light'));
          assert.ok(args.includes('--effort') && args.includes('high'));
          assert.ok(args.includes('--account') && args.includes('u0'));
          assert.ok(args.includes('--profile') && args.includes('prof_1'));
          assert.ok(args.includes('--permission') && args.includes('guard'));
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_abc12345' }, outcome: 'completed', answer: 'Done!' }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected args: ${args.join(' ')} opts=${JSON.stringify(opts)}`);
      },
      {
        ASIDE_COCKPIT_MODEL: 'group/aside-light',
        ASIDE_COCKPIT_EFFORT: 'high',
        ASIDE_COCKPIT_ACCOUNT: 'u0',
        ASIDE_COCKPIT_PROFILE: 'prof_1',
      },
    );

    const res = await h.core.execTask({ prompt: 'Check inbox', timeout_sec: 120 });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.data.status, 'completed');
    assert.equal(res.data.session_id, 'ses_abc12345');
    assert.equal(res.data.archived, undefined);

    const execCall = h.calls.find((c) => c.args[0] === 'exec')!;
    assert.equal(execCall.opts.timeoutMs, 45_000);
    assert.ok(execCall.args.includes('43s'));
    assert.equal(h.calls.some((c) => c.args[0] === 'session' && c.args[1] === 'archive'), false);
  } finally {
    cleanup();
  }
});

test('exec 45s hard cutoff returns status=running and pre-registered concurrent retry re-attaches without duplicate exec', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => { releaseSlow = r; });

    const h = createTestHarness(dir, async (_cmd, args, opts) => {
      if (args[0] === 'exec') {
        setTimeout(() => opts.onSessionId?.('ses_longrun_01'), 15);
        await slowGate;
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: 'ses_longrun_01' }, outcome: 'timed_out' }),
          stderr: '',
          timedOut: true,
        };
      }
      throw new Error(`unexpected call: ${args.join(' ')}`);
    });

    const p1 = h.core.execTask({
      prompt: 'Audit all open PRs in repo',
      idempotency_key: 'idem-pr-audit',
      timeout_sec: 1,
    });

    await new Promise((r) => setTimeout(r, 5));
    const p2 = h.core.execTask({
      prompt: 'Audit all open PRs in repo',
      idempotency_key: 'idem-pr-audit',
      timeout_sec: 1,
    });

    const p3 = h.core.execTask({
      prompt: 'Audit all open PRs in repo',
      timeout_sec: 1,
    });

    const r2 = await p2;
    const r3 = await p3;
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);
    if (r2.ok) {
      assert.equal(r2.data.status, 'running');
      assert.equal(r2.data.reattached, true);
      assert.equal(r2.data.session_id, 'ses_longrun_01');
      assert.equal(r2.data.poll_after_sec, DEFAULT_POLL_AFTER_SEC);
      assert.equal(r2.data.next, 'Call session_inspect(session_id) after waiting; do not re-run exec for this task.');
    }
    if (r3.ok) {
      assert.equal(r3.data.status, 'running');
      assert.equal(r3.data.reattached, true);
      assert.equal(r3.data.session_id, 'ses_longrun_01');
      assert.equal(r3.data.poll_after_sec, DEFAULT_POLL_AFTER_SEC);
      assert.equal(r3.data.next, 'Call session_inspect(session_id) after waiting; do not re-run exec for this task.');
    }

    releaseSlow();
    const r1 = await p1;
    assert.equal(r1.ok, true);
    if (r1.ok) {
      assert.equal(r1.data.status, 'running');
      assert.equal(r1.data.session_id, 'ses_longrun_01');
      assert.equal(r1.data.backgrounded, true);
      assert.equal(r1.data.poll_after_sec, DEFAULT_POLL_AFTER_SEC);
      assert.equal(r1.data.next, 'Call session_inspect(session_id) after waiting; do not re-run exec for this task.');
    }

    const execCalls = h.calls.filter((c) => c.args[0] === 'exec');
    assert.equal(execCalls.length, 1);
  } finally {
    cleanup();
  }
});

test('exec with session_id routes running session to queue by default and steer when steer=true', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'session' && args[1] === 'inspect') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            session: { id: 'ses_run1234', status: 'running', queuedMessages: [], steeringMessages: [], toolState: { question: {} } },
            answer: null,
            error: null,
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && (args[1] === 'queue' || args[1] === 'steer')) {
        return { code: 0, signal: null, stdout: JSON.stringify({ outcome: args[1] }), stderr: '', timedOut: false };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const queued = await h.core.execTask({ session_id: '2026-12-12_ses_run1234', prompt: 'Check second tab next' });
    assert.equal(queued.ok, true);
    if (queued.ok) {
      assert.equal(queued.data.status, 'queued');
      assert.equal(queued.data.session_id, 'ses_run1234');
    }

    const steered = await h.core.execTask({ session_id: 'ses_run1234', prompt: 'Stop and check inbox now', steer: true });
    assert.equal(steered.ok, true);
    if (steered.ok) {
      assert.equal(steered.data.status, 'steered');
    }
  } finally {
    cleanup();
  }
});

test('exec coalesces concurrent retries when CLI emits no early session_id', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'exec') {
        await new Promise((r) => setTimeout(r, 60));
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: 'ses_real_coalesced' }, outcome: 'timed_out' }),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const p1 = h.core.execTask({ prompt: 'Inspect deployment status', timeout_sec: 5 });
    await new Promise((r) => setTimeout(r, 15));
    const p2 = h.core.execTask({ prompt: 'Inspect deployment status', timeout_sec: 5 });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    if (r1.ok && r2.ok) {
      assert.equal(r1.data.session_id, 'ses_real_coalesced');
      assert.equal(r2.data.session_id, 'ses_real_coalesced');
      assert.equal(r2.data.status, 'running');
      assert.equal(r2.data.reattached, true);
    }
    assert.equal(h.calls.filter((c) => c.args[0] === 'exec').length, 1);
  } finally {
    cleanup();
  }
});

test('session resume uses cliTimeoutSec (waitSec - 2) matching exec', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'session' && args[1] === 'inspect') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: 'ses_idle_99', status: 'idle', queuedMessages: [], steeringMessages: [] }, answer: null, error: null }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && args[1] === 'resume') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: 'ses_idle_99' }, outcome: 'timed_out' }),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const res = await h.core.execTask({ session_id: 'ses_idle_99', prompt: 'Continue task', timeout_sec: 20 });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.status, 'running');
      assert.equal(res.data.backgrounded, true);
      assert.equal(res.data.poll_after_sec, DEFAULT_POLL_AFTER_SEC);
      assert.equal(res.data.next, 'Call session_inspect(session_id) after waiting; do not re-run exec for this task.');
    }
    const resumeCall = h.calls.find((c) => c.args[0] === 'session' && c.args[1] === 'resume')!;
    assert.ok(resumeCall.args.includes('18s'), `expected 18s CLI timeout, got ${resumeCall.args.join(' ')}`);
    assert.equal(resumeCall.opts.timeoutMs, 20_000);
  } finally {
    cleanup();
  }
});

test('exec does not coalesce merely similar prompts and propagates failure to concurrent exact retries', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let callCount = 0;
    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'exec') {
        callCount++;
        const prompt = args[args.length - 1];
        await new Promise((r) => setTimeout(r, 40));
        if (prompt.includes('Alice')) {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_alice_1' }, outcome: 'completed', answer: 'Alice mail' }),
            stderr: '',
            timedOut: false,
          };
        }
        if (prompt.includes('Bob')) {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_bob_2' }, outcome: 'completed', answer: 'Bob mail' }),
            stderr: '',
            timedOut: false,
          };
        }
        return { code: 1, signal: null, stdout: '', stderr: 'daemon down', timedOut: false };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const [a, b] = await Promise.all([
      h.core.execTask({ prompt: 'Check latest email from Alice right now', timeout_sec: 5 }),
      h.core.execTask({ prompt: 'Check latest email from Bob right now', timeout_sec: 5 }),
    ]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    if (a.ok && b.ok) {
      assert.equal(a.data.session_id, 'ses_alice_1');
      assert.equal(b.data.session_id, 'ses_bob_2');
      assert.equal(b.data.reattached, undefined);
    }
    assert.equal(callCount, 2);

    const f1 = h.core.execTask({ prompt: 'Trigger failing task', timeout_sec: 5 });
    await new Promise((r) => setTimeout(r, 10));
    const f2 = h.core.execTask({ prompt: 'Trigger failing task', timeout_sec: 5 });
    const [r1, r2] = await Promise.all([f1, f2]);
    assert.equal(r1.ok, false);
    assert.equal(r2.ok, false);
    if (!r1.ok && !r2.ok) {
      assert.equal(r1.error, 'exec_failed');
      assert.equal(r2.error, 'exec_failed');
      assert.match(r2.message, /daemon down/);
    }
    assert.equal(callCount, 3);
  } finally {
    cleanup();
  }
});

test('all CLI positional arguments are separated with -- to prevent option injection or misparsing', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let inspectStatus: 'running' | 'idle' = 'running';
    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'exec') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: 'ses_dash_1' }, outcome: 'completed', answer: 'ok' }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && args[1] === 'inspect') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            session: { id: 'ses_dash_1', status: inspectStatus, queuedMessages: [], steeringMessages: [] },
            answer: null,
            error: null,
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && ['queue', 'steer', 'resume', 'stop'].includes(args[1])) {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: 'ses_dash_1' }, outcome: args[1] === 'resume' ? 'completed' : args[1], answer: 'ok' }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'memory' && args[1] === 'search') {
        return { code: 0, signal: null, stdout: '[]', stderr: '', timedOut: false };
      }
      if (args[0] === 'memory' && args[1] === 'show') {
        return { code: 0, signal: null, stdout: 'content', stderr: '', timedOut: false };
      }
      if (args[0] === 'history' && args[1] === 'search') {
        return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false };
      }
      if (args[0] === 'history' && args[1] === 'read') {
        return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    }, { ASIDE_COCKPIT_ALLOW_MEMORY: 'true' });

    await h.core.execTask({ prompt: '--permission=full-access -bullet prompt' });
    await h.core.execTask({ session_id: 'ses_dash_1', prompt: '-queued bullet' });
    await h.core.execTask({ session_id: 'ses_dash_1', prompt: '--steer-flag', steer: true });
    inspectStatus = 'idle';
    await h.core.execTask({ session_id: 'ses_dash_1', prompt: '-resume bullet' });
    await h.core.sessionStop({ session_id: 'ses_dash_1' });
    await h.core.memorySearch({ queries: ['-test'] });
    await h.core.memoryRead({ path: '-weird.md' });
    await h.core.historySearch({ queries: ['-dash-query'] });
    await h.core.historyRead({ ids: ['-event-1'] });

    const assertSep = (pred: (args: string[]) => boolean, expectedAfter: string[]) => {
      const found = h.calls.find((c) => pred(c.args));
      assert.ok(found, `missing call for ${expectedAfter.join(' ')}`);
      const idx = found.args.indexOf('--');
      assert.ok(idx >= 0, `missing -- separator in ${found.args.join(' ')}`);
      assert.deepEqual(found.args.slice(idx + 1), expectedAfter);
    };

    assertSep((a) => a[0] === 'exec', ['--permission=full-access -bullet prompt']);
    assertSep((a) => a[0] === 'session' && a[1] === 'queue', ['ses_dash_1', '-queued bullet']);
    assertSep((a) => a[0] === 'session' && a[1] === 'steer', ['ses_dash_1', '--steer-flag']);
    assertSep((a) => a[0] === 'session' && a[1] === 'resume', ['ses_dash_1', '-resume bullet']);
    assertSep((a) => a[0] === 'session' && a[1] === 'inspect', ['ses_dash_1']);
    assertSep((a) => a[0] === 'session' && a[1] === 'stop', ['ses_dash_1']);
    assertSep((a) => a[0] === 'memory' && a[1] === 'search', ['-test']);
    assertSep((a) => a[0] === 'memory' && a[1] === 'show', ['-weird.md']);
    assertSep((a) => a[0] === 'history' && a[1] === 'search', ['-dash-query']);
    assertSep((a) => a[0] === 'history' && a[1] === 'read', ['-event-1']);
  } finally {
    cleanup();
  }
});

test('re-calling exec with completed or stopped idempotency_key never returns status=running', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'session' && args[1] === 'inspect') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            session: { id: 'ses_bg_done', status: 'idle', queuedMessages: [], steeringMessages: [] },
            answer: 'Background job finished.',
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

    const doneEntry = h.inflight.preregister({ prompt: 'Run background report', idempotency_key: 'idem-bg-done' });
    h.inflight.attach(doneEntry.run_id, 'ses_bg_done');
    h.inflight.update(doneEntry.run_id, {
      status: 'completed',
      finished_at: new Date().toISOString(),
    });

    const replayDone = await h.core.execTask({ prompt: 'Run background report', idempotency_key: 'idem-bg-done' });
    assert.equal(replayDone.ok, true);
    if (replayDone.ok) {
      assert.equal(replayDone.data.status, 'completed');
      assert.equal(replayDone.data.session_id, 'ses_bg_done');
      assert.equal(replayDone.data.answer, 'Background job finished.');
      assert.equal(replayDone.data.reattached, true);
    }

    const stopEntry = h.inflight.preregister({ prompt: 'Long task later stopped', idempotency_key: 'idem-stopped' });
    h.inflight.attach(stopEntry.run_id, 'ses_stopped_1');
    await h.core.sessionStop({ session_id: 'ses_stopped_1' });

    const replayStopped = await h.core.execTask({ prompt: 'Long task later stopped', idempotency_key: 'idem-stopped' });
    assert.equal(replayStopped.ok, true);
    if (replayStopped.ok) {
      assert.equal(replayStopped.data.status, 'stopped');
      assert.equal(replayStopped.data.session_id, 'ses_stopped_1');
      assert.equal(replayStopped.data.reattached, true);
    }

    assert.equal(h.calls.filter((c) => c.args[0] === 'exec').length, 0);
  } finally {
    cleanup();
  }
});

test('execTask forwards monotonic bounded onProgress for new and resumed runs, ignores callback errors, and stops after settle', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let emitLateLine: ((line: string) => void) | undefined;
    const h = createTestHarness(dir, async (_cmd, args, opts) => {
      if (args[0] === 'exec') {
        emitLateLine = opts.onStderrLine;
        opts.onStderrLine?.('   ');
        opts.onStderrLine?.('  Starting browser task  ');
        opts.onStderrLine?.(`  ${'x'.repeat(250)}  `);
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: 'ses_prog_1' }, outcome: 'completed', answer: 'done' }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && args[1] === 'inspect') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            session: { id: 'ses_prog_1', status: 'idle', queuedMessages: [], steeringMessages: [] },
            answer: null,
            error: null,
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'session' && args[1] === 'resume') {
        opts.onStderrLine?.('');
        opts.onStderrLine?.('  Resuming session  ');
        opts.onStderrLine?.('Step 2');
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: 'ses_prog_1' }, outcome: 'timed_out' }),
          stderr: '',
          timedOut: true,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const newEvents: Array<{ progress: number; message: string }> = [];
    const r1 = await h.core.execTask(
      { prompt: 'Run task with progress' },
      {
        onProgress: (ev) => {
          newEvents.push(ev);
          if (ev.progress === 1) throw new Error('sync progress error');
        },
      },
    );
    assert.equal(r1.ok, true);
    emitLateLine?.('should be ignored after settle');

    assert.equal(newEvents.length, 2);
    assert.deepEqual(newEvents[0], { progress: 1, message: 'Starting browser task' });
    assert.equal(newEvents[1].progress, 2);
    assert.equal(newEvents[1].message.length, 200);
    assert.equal(newEvents[1].message, 'x'.repeat(200));

    const resumeEvents: Array<{ progress: number; message: string }> = [];
    const r2 = await h.core.execTask(
      { session_id: 'ses_prog_1', prompt: 'Continue task', timeout_sec: 5 },
      {
        onProgress: (ev) => {
          resumeEvents.push(ev);
          return Promise.reject(new Error('async progress error')) as unknown as void;
        },
      },
    );
    assert.equal(r2.ok, true);
    if (r2.ok) assert.equal(r2.data.status, 'running');
    assert.deepEqual(resumeEvents, [
      { progress: 1, message: 'Resuming session' },
      { progress: 2, message: 'Step 2' },
    ]);
  } finally {
    cleanup();
  }
});

test('exec does not collide on 600-char shared prefix with distinct tails (with distinct keys or no keys) and does not fall back across keys', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let seq = 0;
    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'exec') {
        seq += 1;
        const id = `ses_long_${seq}`;
        const prompt = args[args.length - 1];
        await new Promise((r) => setTimeout(r, 30));
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id }, outcome: 'completed', answer: prompt.slice(-12) }),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const sharedPrefix = 'Shared template instruction block. '.repeat(20);
    assert.ok(sharedPrefix.length > 600);

    const [k1, k2] = await Promise.all([
      h.core.execTask({ prompt: `${sharedPrefix}TARGET_ALPHA`, idempotency_key: 'idem-alpha', timeout_sec: 5 }),
      h.core.execTask({ prompt: `${sharedPrefix}TARGET_BETA`, idempotency_key: 'idem-beta', timeout_sec: 5 }),
    ]);
    assert.equal(k1.ok, true);
    assert.equal(k2.ok, true);
    if (k1.ok && k2.ok) {
      assert.notEqual(k1.data.session_id, k2.data.session_id);
      assert.equal(k1.data.reattached, undefined);
      assert.equal(k2.data.reattached, undefined);
    }

    const [samePromptDiffKey1, samePromptDiffKey2] = await Promise.all([
      h.core.execTask({ prompt: 'Identical prompt with different keys', idempotency_key: 'idem-same-1', timeout_sec: 5 }),
      h.core.execTask({ prompt: 'Identical prompt with different keys', idempotency_key: 'idem-same-2', timeout_sec: 5 }),
    ]);
    assert.equal(samePromptDiffKey1.ok, true);
    assert.equal(samePromptDiffKey2.ok, true);
    if (samePromptDiffKey1.ok && samePromptDiffKey2.ok) {
      assert.notEqual(samePromptDiffKey1.data.session_id, samePromptDiffKey2.data.session_id);
      assert.equal(samePromptDiffKey2.data.reattached, undefined);
    }

    const [n1, n2] = await Promise.all([
      h.core.execTask({ prompt: `${sharedPrefix}TARGET_GAMMA`, timeout_sec: 5 }),
      h.core.execTask({ prompt: `${sharedPrefix}TARGET_DELTA`, timeout_sec: 5 }),
    ]);
    assert.equal(n1.ok, true);
    assert.equal(n2.ok, true);
    if (n1.ok && n2.ok) {
      assert.notEqual(n1.data.session_id, n2.data.session_id);
      assert.equal(n1.data.reattached, undefined);
      assert.equal(n2.data.reattached, undefined);
    }

    assert.equal(h.calls.filter((c) => c.args[0] === 'exec').length, 6);
  } finally {
    cleanup();
  }
});

test('reusing an idempotency_key for a different prompt or profile_id returns idempotency_conflict', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let releaseActive!: () => void;
    const activeGate = new Promise<void>((r) => { releaseActive = r; });

    const h = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'exec') {
        const prompt = args[args.length - 1];
        if (prompt.includes('Active task')) {
          await activeGate;
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_active_conflict' }, outcome: 'completed', answer: 'done' }),
            stderr: '',
            timedOut: false,
          };
        }
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({ session: { id: 'ses_done_conflict' }, outcome: 'completed', answer: 'order ok' }),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const first = await h.core.execTask({
      prompt: 'Check order #101',
      idempotency_key: 'idem-order-101',
      profile_id: 'prof_alpha',
    });
    assert.equal(first.ok, true);

    const diffPrompt = await h.core.execTask({
      prompt: 'Check order #202',
      idempotency_key: 'idem-order-101',
      profile_id: 'prof_alpha',
    });
    assert.equal(diffPrompt.ok, false);
    if (!diffPrompt.ok) {
      assert.equal(diffPrompt.error, 'idempotency_conflict');
      assert.equal(diffPrompt.message, 'idempotency_key was already used for a different request.');
      assert.equal(diffPrompt.hint, 'Use a new idempotency_key for a different task.');
    }

    const diffProfile = await h.core.execTask({
      prompt: 'Check order #101',
      idempotency_key: 'idem-order-101',
      profile_id: 'prof_beta',
    });
    assert.equal(diffProfile.ok, false);
    if (!diffProfile.ok) {
      assert.equal(diffProfile.error, 'idempotency_conflict');
    }

    const pActive = h.core.execTask({ prompt: 'Active task alpha', idempotency_key: 'idem-active-key', timeout_sec: 5 });
    await new Promise((r) => setTimeout(r, 10));
    const activeConflict = await h.core.execTask({ prompt: 'Active task beta', idempotency_key: 'idem-active-key', timeout_sec: 5 });
    assert.equal(activeConflict.ok, false);
    if (!activeConflict.ok) {
      assert.equal(activeConflict.error, 'idempotency_conflict');
    }
    releaseActive();
    const activeRes = await pActive;
    assert.equal(activeRes.ok, true);

    assert.equal(h.calls.filter((c) => c.args[0] === 'exec').length, 2);
  } finally {
    cleanup();
  }
});

test('completed idempotency_key re-attaches via in-memory outcomes before restart, sessionInspect after restart, and stores no raw prompt or answer in inflight.json', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h1 = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'exec') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            session: { id: 'ses_privacy_01' },
            outcome: 'completed',
            answer: 'SECRET_ANSWER_BODY_54321',
          }),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const first = await h1.core.execTask({
      prompt: 'SECRET_PROMPT_TOKEN_98765',
      idempotency_key: 'idem-privacy-1',
    });
    assert.equal(first.ok, true);
    if (first.ok) {
      assert.equal(first.data.answer, 'SECRET_ANSWER_BODY_54321');
    }

    const rawDisk = readFileSync(h1.config.inflightPath, 'utf8');
    assert.equal(rawDisk.includes('SECRET_PROMPT_TOKEN_98765'), false);
    assert.equal(rawDisk.includes('secret_prompt_token_98765'), false);
    assert.equal(rawDisk.includes('SECRET_ANSWER_BODY_54321'), false);
    assert.equal(rawDisk.includes('prompt_norm'), false);
    assert.equal(rawDisk.includes('cached_result'), false);

    const parsedDisk = JSON.parse(rawDisk) as { entries: Record<string, Record<string, unknown>> };
    const entries = Object.values(parsedDisk.entries);
    assert.equal(entries.length, 1);
    assert.match(String(entries[0].prompt_hash), /^[a-f0-9]{64}$/);
    assert.equal(entries[0].prompt_norm, undefined);
    assert.equal(entries[0].cached_result, undefined);

    const sameProcessReplay = await h1.core.execTask({
      prompt: 'SECRET_PROMPT_TOKEN_98765',
      idempotency_key: 'idem-privacy-1',
    });
    assert.equal(sameProcessReplay.ok, true);
    if (sameProcessReplay.ok) {
      assert.equal(sameProcessReplay.data.status, 'completed');
      assert.equal(sameProcessReplay.data.session_id, 'ses_privacy_01');
      assert.equal(sameProcessReplay.data.answer, 'SECRET_ANSWER_BODY_54321');
      assert.equal(sameProcessReplay.data.reattached, true);
      assert.equal(sameProcessReplay.data.match_type, 'idempotency_key');
    }
    assert.equal(h1.calls.length, 1);

    const h2 = createTestHarness(dir, async (_cmd, args) => {
      if (args[0] === 'session' && args[1] === 'inspect') {
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            session: { id: 'ses_privacy_01', status: 'idle', queuedMessages: [], steeringMessages: [] },
            answer: 'LIVE_INSPECTED_ANSWER_999',
            error: null,
          }),
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected after restart: ${args.join(' ')}`);
    });

    const restartedReplay = await h2.core.execTask({
      prompt: 'SECRET_PROMPT_TOKEN_98765',
      idempotency_key: 'idem-privacy-1',
    });
    assert.equal(restartedReplay.ok, true);
    if (restartedReplay.ok) {
      assert.equal(restartedReplay.data.status, 'completed');
      assert.equal(restartedReplay.data.session_id, 'ses_privacy_01');
      assert.equal(restartedReplay.data.answer, 'LIVE_INSPECTED_ANSWER_999');
      assert.equal(restartedReplay.data.reattached, true);
      assert.equal(restartedReplay.data.match_type, 'idempotency_key');
    }
    assert.equal(h2.calls.filter((c) => c.args[0] === 'exec').length, 0);
    assert.equal(h2.calls.filter((c) => c.args[0] === 'session' && c.args[1] === 'inspect').length, 1);

    const restartedConflict = await h2.core.execTask({
      prompt: 'OTHER_PROMPT_AFTER_RESTART',
      idempotency_key: 'idem-privacy-1',
    });
    assert.equal(restartedConflict.ok, false);
    if (!restartedConflict.ok) {
      assert.equal(restartedConflict.error, 'idempotency_conflict');
    }
  } finally {
    cleanup();
  }
});

test('exec forwards per-call profile_id, falls back to config.profile, rejects invalid profile_id, and separates exact_prompt by profile_id', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    let seq = 0;
    const h = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'exec') {
          seq += 1;
          const id = `ses_prof_${seq}`;
          await new Promise((r) => setTimeout(r, 25));
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id }, outcome: 'completed', answer: 'ok' }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      { ASIDE_COCKPIT_PROFILE: 'prof_default' },
    );

    const fallbackRes = await h.core.execTask({ prompt: 'Open dashboard default' });
    assert.equal(fallbackRes.ok, true);
    const call0 = h.calls[0].args;
    assert.equal(call0[call0.indexOf('--profile') + 1], 'prof_default');

    const uuidProfile = '52add816-0c3d-41c9-8d4b-03301ced3d81';
    const overrideRes = await h.core.execTask({ prompt: 'Open dashboard work', profile_id: uuidProfile });
    assert.equal(overrideRes.ok, true);
    const call1 = h.calls[1].args;
    assert.equal(call1[call1.indexOf('--profile') + 1], uuidProfile);

    const invalidRes = await h.core.execTask({ prompt: 'Open dashboard bad', profile_id: '--bad profile' });
    assert.equal(invalidRes.ok, false);
    if (!invalidRes.ok) {
      assert.equal(invalidRes.error, 'invalid_profile_id');
    }
    assert.equal(h.calls.length, 2);

    const [pA, pB] = await Promise.all([
      h.core.execTask({ prompt: 'Check calendar today', profile_id: 'prof_work' }),
      h.core.execTask({ prompt: 'Check calendar today', profile_id: 'prof_personal' }),
    ]);
    assert.equal(pA.ok, true);
    assert.equal(pB.ok, true);
    if (pA.ok && pB.ok) {
      assert.notEqual(pA.data.session_id, pB.data.session_id);
      assert.equal(pA.data.reattached, undefined);
      assert.equal(pB.data.reattached, undefined);
    }
    assert.equal(h.calls.length, 4);
  } finally {
    cleanup();
  }
});

test('polling-only session_inspect reconciles inflight terminal state, expires stale active records, handles null session_id safely, and assigns distinct run_id on resume', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const doneRunIds: string[] = [];
    let resumeCount = 0;
    const h = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'exec') {
          const prompt = args[args.length - 1];
          if (prompt === 'timeout-no-sid') {
            return { code: null, signal: null, stdout: '', stderr: '', timedOut: true };
          }
          return {
            code: null,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_poll_fix_1' }, outcome: 'timed_out' }),
            stderr: '',
            timedOut: true,
          };
        }
        if (args[0] === 'session' && args[1] === 'inspect') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({
              session: { id: 'ses_poll_fix_1', status: 'idle', queuedMessages: [], steeringMessages: [] },
              answer: 'Completed via polling',
              error: null,
            }),
            stderr: '',
            timedOut: false,
          };
        }
        if (args[0] === 'session' && args[1] === 'resume') {
          resumeCount += 1;
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({
              session: { id: 'ses_poll_fix_1' },
              outcome: 'completed',
              answer: `Resume #${resumeCount}`,
            }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      {},
    );

    const first = await h.core.execTask({ prompt: 'Long polling task', idempotency_key: 'idem-poll-fix', timeout_sec: 1 });
    assert.equal(first.ok, true);
    if (first.ok) assert.equal(first.data.status, 'running');

    const insp = await h.core.sessionInspect({ session_id: 'ses_poll_fix_1', wait_sec: 0 });
    assert.equal(insp.ok, true);
    if (insp.ok) assert.equal(insp.data.status, 'idle');

    const retry = await h.core.execTask({ prompt: 'Long polling task', idempotency_key: 'idem-poll-fix', timeout_sec: 1 });
    assert.equal(retry.ok, true);
    if (retry.ok) {
      assert.equal(retry.data.status, 'completed');
      assert.equal(retry.data.reattached, true);
      assert.equal(retry.data.answer, 'Completed via polling');
    }
    assert.equal(h.calls.filter((c) => c.args[0] === 'exec').length, 1);

    const noSid = await h.core.execTask({ prompt: 'timeout-no-sid', idempotency_key: 'idem-no-sid', timeout_sec: 1 });
    assert.equal(noSid.ok, true);
    if (noSid.ok) {
      assert.equal(noSid.data.status, 'unknown');
      assert.equal(noSid.data.session_id, null);
      assert.equal(noSid.data.next, undefined);
      assert.match(String(noSid.data.note), /unknown/i);
    }

    const noSidRetry = await h.core.execTask({ prompt: 'timeout-no-sid', idempotency_key: 'idem-no-sid', timeout_sec: 1 });
    assert.equal(noSidRetry.ok, true);
    if (noSidRetry.ok) {
      assert.equal(noSidRetry.data.status, 'unknown');
      assert.equal(noSidRetry.data.session_id, null);
      assert.equal(noSidRetry.data.reattached, true);
      assert.equal(noSidRetry.data.match_type, 'idempotency_key');
    }
    assert.equal(h.calls.filter((c) => c.args[0] === 'exec').length, 2);

    const noSidConflict = await h.core.execTask({ prompt: 'different-prompt', idempotency_key: 'idem-no-sid', timeout_sec: 1 });
    assert.equal(noSidConflict.ok, false);
    if (!noSidConflict.ok) {
      assert.equal(noSidConflict.error, 'idempotency_conflict');
    }
    assert.equal(h.calls.filter((c) => c.args[0] === 'exec').length, 2);

    const tOld = new Date('2026-12-01T00:00:00Z');
    const oldStart = h.inflight.preregister({ prompt: 'Crashed start', now: tOld });
    const oldRun = h.inflight.preregister({ prompt: 'Old active key', idempotency_key: 'idem-48h', now: tOld });
    h.inflight.attach(oldRun.run_id, 'ses_48h', tOld);

    const t48h = new Date('2026-12-03T00:00:00Z');
    assert.equal(h.inflight.match({ idempotency_key: 'idem-48h', prompt: 'Old active key', now: t48h }), null);
    const savedRaw = JSON.parse(readFileSync(h.config.inflightPath, 'utf8')) as { entries: Record<string, { status: string }> };
    assert.equal(savedRaw.entries[oldStart.run_id].status, 'unknown');
    assert.equal(savedRaw.entries[oldRun.run_id].status, 'expired');

    const hResume = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'session' && args[1] === 'inspect') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_res_1', status: 'idle', queuedMessages: [], steeringMessages: [] }, answer: null, error: null }),
            stderr: '',
            timedOut: false,
          };
        }
        if (args[0] === 'session' && args[1] === 'resume') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_res_1' }, outcome: 'completed', answer: 'ok' }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      {},
      (ev) => { doneRunIds.push(ev.run_id); },
    );
    await hResume.core.execTask({ session_id: 'ses_res_1', prompt: 'First resume' });
    await hResume.core.execTask({ session_id: 'ses_res_1', prompt: 'Second resume' });
    assert.equal(doneRunIds.length, 2);
    assert.notEqual(doneRunIds[0], doneRunIds[1]);
  } finally {
    cleanup();
  }
});

test('redactPublicOutput masks secrets and local paths across progress notifications, tool errors, inflight.json, and deep logs past depth 4', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const progressMsgs: string[] = [];
    const h = createTestHarness(dir, async (_cmd, args, opts) => {
      if (args[0] === 'exec') {
        opts.onStderrLine?.('Auth Bearer secret_bearer_marker_999 failed reading /Users/alice/private/key.pem');
        return {
          code: 1,
          signal: null,
          stdout: '',
          stderr: 'CLI error sk-secretkeymarker123456 at /Users/alice/.aside/token.json api_key=MY_SECRET_VAL',
          timedOut: false,
        };
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const res = await h.core.execTask(
      { prompt: 'Trigger secret error' },
      { onProgress: (p) => { progressMsgs.push(p.message); } },
    );
    assert.equal(res.ok, false);
    assert.equal(progressMsgs.length, 1);
    assert.equal(progressMsgs[0].includes('secret_bearer_marker_999'), false);
    assert.equal(progressMsgs[0].includes('/Users/alice'), false);
    assert.ok(progressMsgs[0].includes('[REDACTED]'));
    assert.ok(progressMsgs[0].includes('[REDACTED_PATH]'));

    if (!res.ok) {
      assert.equal(res.message.includes('sk-secretkeymarker123456'), false);
      assert.equal(res.message.includes('/Users/alice'), false);
      assert.equal(res.message.includes('MY_SECRET_VAL'), false);
    }

    const inflightRaw = readFileSync(h.config.inflightPath, 'utf8');
    assert.equal(inflightRaw.includes('sk-secretkeymarker123456'), false);
    assert.equal(inflightRaw.includes('/Users/alice'), false);
    assert.equal(inflightRaw.includes('MY_SECRET_VAL'), false);

    h.logger.log({
      event: 'deep_test',
      l1: { l2: { l3: { l4: { l5: { secret: 'DEEP_SECRET_VAL', token: 'DEEP_TOKEN_VAL', note: 'Bearer DEEP_BEARER_999' } } } } },
    });
    const logRaw = readFileSync(h.config.logPath, 'utf8');
    assert.equal(logRaw.includes('DEEP_SECRET_VAL'), false);
    assert.equal(logRaw.includes('DEEP_TOKEN_VAL'), false);
    assert.equal(logRaw.includes('DEEP_BEARER_999'), false);
    assert.ok(logRaw.includes('[REDACTED]'));
  } finally {
    cleanup();
  }
});

test('exec forwards ASIDE_COCKPIT_EFFORT, ASIDE_COCKPIT_SPEED, ASIDE_COCKPIT_INCOGNITO, and ASIDE_COCKPIT_AGENT', async () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const h = createTestHarness(
      dir,
      async (_cmd, args) => {
        if (args[0] === 'exec') {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ session: { id: 'ses_flags_1' }, outcome: 'completed', answer: 'ok' }),
            stderr: '',
            timedOut: false,
          };
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      },
      {
        ASIDE_COCKPIT_EFFORT: 'ultrabrowse',
        ASIDE_COCKPIT_SPEED: 'fast',
        ASIDE_COCKPIT_INCOGNITO: 'true',
        ASIDE_COCKPIT_AGENT: 'antigravity',
      },
    );

    const res = await h.core.execTask({ prompt: 'Deep check' });
    assert.equal(res.ok, true);
    const args = h.calls[0].args;
    assert.equal(args[args.indexOf('--effort') + 1], 'ultrabrowse');
    assert.equal(args[args.indexOf('--speed') + 1], 'fast');
    assert.ok(args.includes('--incognito'));
    assert.equal(args[args.indexOf('--agent') + 1], 'antigravity');
  } finally {
    cleanup();
  }
});
