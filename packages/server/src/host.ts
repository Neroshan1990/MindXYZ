import { ConfigError, loadHostConfig } from './config';
import { buildHostApp, listenOnSocket } from './host-app';

// Entry point of the workspace host (dist/host.js). See host-app.ts.
async function main() {
  let config;
  try {
    config = loadHostConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Config error: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  const app = await buildHostApp(config);

  const shutdown = async (signal: string) => {
    app.log.info(`${signal} received, shutting down`);
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await listenOnSocket(app, config);
  app.log.info(`Workspace host on ${config.socketPath}, workspace root: ${config.workspaceRoot}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
