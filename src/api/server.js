const express = require('express');
const config = require('./config');
const nodes = require('./nodes');
const { apiRoutes } = require('./routes');
const { handleApiError } = require('./handlers');

function alwaysJson() {
  return true;
}

function createApp(db) {
  const app = express();
  app.disable('x-powered-by');
  app.locals.db = db || nodes;

  // Accept JSON bodies regardless of Content-Type to match Go's json.NewDecoder behavior.
  app.use(express.json({ type: alwaysJson }));
  app.use(apiRoutes);
  app.use(handleApiError);

  return app;
}

async function logNodeStatus() {
  const statuses = await nodes.pingAll();
  for (const node of statuses) {
    if (node.online) {
      console.log(`[${node.name}] connected`);
    } else {
      console.log(`[${node.name}] warning - unreachable: ${node.error}`);
    }
  }
}

if (require.main === module) {
  const app = createApp();
  const server = app.listen(config.apiPort, () => {
    console.log(`API listening on http://localhost:${config.apiPort}`);
    logNodeStatus();
  });

  function shutdown() {
    server.close(async () => {
      await nodes.closeAll();
      process.exit(0);
    });
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createApp };
