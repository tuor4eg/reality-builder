import { buildApp } from './app.ts';
import { readConfig } from './config.ts';

async function main() {
  const config = readConfig();
  const app = buildApp(config);

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    await app.close().catch((closeError: unknown) => {
      app.log.error({ err: closeError }, 'Cleanup after startup failure failed');
    });
    throw error;
  }

  let closing = false;
  function shutdown(signal: NodeJS.Signals) {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'Shutting down');
    void app.close().catch((error: unknown) => {
      process.exitCode = 1;
      app.log.error({ err: error }, 'Shutdown failed');
    });
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({
    level: 'fatal',
    message: error instanceof Error ? error.message : 'Startup failed',
  }));
  process.exitCode = 1;
});
