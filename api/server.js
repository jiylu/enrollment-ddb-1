const express = require('express');
const config = require('./config');
const nodes = require('./nodes');
const routes = require('./routes');
const { handleError } = require('./handlers');

function alwaysJson() {
  return true;
}

function allowCors(req, res, next) {
  res.set('Access-Control-Allow-Origin', config.corsOrigin);
  res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
}

function createApp(db) {
  const app = express();
  app.disable('x-powered-by');
  app.locals.db = db || nodes;

  app.use(allowCors);
  // Accept JSON bodies regardless of Content-Type to match Go's json.NewDecoder behavior.
  app.use(express.json({ type: alwaysJson }));
  app.use(routes);
  app.use(handleError);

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
  let syncInProgress = false;
  const syncTimer = setInterval(async () => {
    if (syncInProgress) return;
    syncInProgress = true;
    try {
      await nodes.flushPendingReplication();
    } finally {
      syncInProgress = false;
    }
  }, config.syncIntervalMs);
  syncTimer.unref();

  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(`API listening on http://0.0.0.0:${config.port}`);
    logNodeStatus();
    nodes.flushPendingReplication();
  });

  function shutdown() {
    clearInterval(syncTimer);
    server.close(async () => {
      await nodes.closeAll();
      process.exit(0);
    });
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createApp };
