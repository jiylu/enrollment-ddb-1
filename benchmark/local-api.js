// Benchmark-only launcher. Serve the application's routes on loopback and run
// its normal outbox worker at the same interval as api/server.js.
const { createApp } = require('../api/server');
const config = require('../api/config');
const nodes = require('../api/nodes');

let syncInProgress = false;
async function sync() {
  if (syncInProgress) return;
  syncInProgress = true;
  try {
    await nodes.flushPendingReplication();
  } finally {
    syncInProgress = false;
  }
}

const server = createApp().listen(0, '127.0.0.1', () => {
  process.send(server.address().port);
  void sync();
});
const timer = setInterval(sync, config.syncIntervalMs);

process.once('disconnect', () => {
  clearInterval(timer);
  server.close(async () => {
    await nodes.closeAll();
    process.exit(0);
  });
});
