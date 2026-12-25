import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAside } from '../src/aside.ts';
import { loadConfig } from '../src/config.ts';
import { Inflight } from '../src/inflight.ts';
import { createRunner } from '../src/run.ts';
import { makeTempDir } from './helpers.ts';

const LIVE_ASIDE = join(homedir(), '.local', 'bin', 'aside');

test('live local aside CLI read-only smoke: session_list, session_inspect, memory_search, memory_read, history_search', async (t) => {
  if (!existsSync(LIVE_ASIDE)) {
    t.skip('aside CLI not present on this host');
    return;
  }

  const { dir, cleanup } = makeTempDir();
  try {
    const config = loadConfig({
      ASIDE_COCKPIT_STATE_DIR: dir,
      ASIDE_COCKPIT_ASIDE_BIN: LIVE_ASIDE,
      ASIDE_COCKPIT_ALLOW_MEMORY: 'true',
    });
    const core = createAside({
      config,
      runner: createRunner(),
      inflight: new Inflight(config.inflightPath),
    });

    const listRes = await core.sessionList({ limit: 5 });
    assert.equal(listRes.ok, true, `sessionList failed: ${JSON.stringify(listRes)}`);
    if (!listRes.ok) return;
    const sessions = listRes.data.sessions as Array<{ session_id: string }>;
    assert.ok(sessions.length > 0, 'expected at least 1 local session');

    const inspectRes = await core.sessionInspect({ session_id: sessions[0].session_id });
    assert.equal(inspectRes.ok, true, `sessionInspect failed: ${JSON.stringify(inspectRes)}`);
    if (inspectRes.ok) {
      assert.equal(typeof inspectRes.data.status, 'string');
      assert.equal(typeof inspectRes.data.queued_count, 'number');
    }

    const memSearch = await core.memorySearch({ queries: ['Aside'], max_results: 2 });
    assert.equal(memSearch.ok, true, `memorySearch failed: ${JSON.stringify(memSearch)}`);

    const memRead = await core.memoryRead({ path: 'MEMORY.md' });
    assert.equal(memRead.ok, true, `memoryRead failed: ${JSON.stringify(memRead)}`);
    if (memRead.ok) {
      assert.ok(String(memRead.data.content).length > 20);
    }

    const histSearch = await core.historySearch({ limit: 2 });
    assert.equal(histSearch.ok, true, `historySearch failed: ${JSON.stringify(histSearch)}`);
  } finally {
    cleanup();
  }
});
