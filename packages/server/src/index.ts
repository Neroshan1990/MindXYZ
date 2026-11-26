import { buildApp } from './app';
import { ConfigError, loadConfig } from './config';

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Config error: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  const app = await buildApp(config);

  const shutdown = async (signal: string) => {
    app.log.info(`${signal} received, shutting down`);
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.host, port: config.port });
  if (config.hostSocket) app.log.info(`Workspace host: ${config.hostSocket}`);
  else app.log.info(`Workspace root: ${config.workspaceRoot} (files and terminals in-process)`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
