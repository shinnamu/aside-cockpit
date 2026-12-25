import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { type AsideCore } from './aside.ts';
import { type Config } from './config.ts';
import { extractRpcMeta, type Logger } from './log.ts';
import { createServer, type ServerSlots } from './server.ts';

export async function startStdio(opts: {
  core: AsideCore;
  config: Config;
  logger: Logger;
  slots?: ServerSlots;
}): Promise<{ close: () => Promise<void> }> {
  const { core, config, logger, slots } = opts;
  const server = createServer({ core, config, logger, slots });
  const transport = new StdioServerTransport();

  await server.connect(transport);

  const prevOnMessage = transport.onmessage;
  transport.onmessage = (msg) => {
    const meta = extractRpcMeta(msg);
    if (meta.method === 'notifications/cancelled') {
      logger.log({
        event: 'rpc_cancelled',
        transport: 'stdio',
        requestId: meta.cancelTargetId ?? null,
        reason: meta.cancelReason ?? null,
      });
    } else if (meta.method) {
      logger.log({
        event: 'rpc_request',
        transport: 'stdio',
        method: meta.method,
        ...(meta.requestId !== undefined ? { requestId: meta.requestId } : {}),
        ...(meta.tool !== undefined ? { tool: meta.tool } : {}),
        ...(meta.argKeys ? { argKeys: meta.argKeys } : {}),
        ...(meta.clientInfo ? { clientInfo: meta.clientInfo } : {}),
        ...(meta.capabilities ? { capabilities: meta.capabilities } : {}),
      });
    }
    prevOnMessage?.(msg);
  };

  logger.log({
    event: 'startup',
    transport: 'stdio',
    permission: config.permission,
  });

  const pruneTimer = setInterval(() => {
    try {
      core.pruneStale();
    } catch {}
  }, config.watchMs);
  pruneTimer.unref?.();

  return {
    close: async () => {
      clearInterval(pruneTimer);
      await server.close();
    },
  };
}
