import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAside, type DoneHook } from '../src/aside.ts';
import { loadConfig } from '../src/config.ts';
import { Inflight } from '../src/inflight.ts';
import { createLog } from '../src/log.ts';
import { type Runner, type RunOptions, type RunResult } from '../src/run.ts';

export type MockHandler = (cmd: string, args: string[], opts: RunOptions) => Promise<RunResult> | RunResult;

export function makeTempDir(prefix = 'aside-cockpit-test-'): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function createMockRunner(handler: MockHandler): {
  runner: Runner;
  calls: Array<{ cmd: string; args: string[]; opts: RunOptions }>;
} {
  const calls: Array<{ cmd: string; args: string[]; opts: RunOptions }> = [];
  const runner: Runner = {
    async run(cmd, args, opts = {}) {
      calls.push({ cmd, args: [...args], opts });
      return handler(cmd, args, opts);
    },
  };
  return { runner, calls };
}

export function createTestHarness(
  dir: string,
  handler: MockHandler,
  envOverrides: Record<string, string | undefined> = {},
  onDone?: DoneHook,
) {
  const config = loadConfig({
    ASIDE_COCKPIT_STATE_DIR: dir,
    ASIDE_COCKPIT_ASIDE_BIN: '/mock/aside',
    ...envOverrides,
  });
  const inflight = new Inflight(config.inflightPath);
  const logger = createLog({ logPath: config.logPath, alertsPath: config.alertsPath });
  const mock = createMockRunner(handler);
  const core = createAside({ config, runner: mock.runner, inflight, logger, onDone });
  return { config, inflight, logger, core, calls: mock.calls };
}
