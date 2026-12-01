const path = require('path');
const express = require('express');
const config = require('./config');
const nodes = require('./nodes');
const { dashboardRoutes } = require('./routes');
const { handleDashboardError } = require('./handlers');

const app = express();
app.disable('x-powered-by');

app.use(dashboardRoutes);
app.use(express.static(path.join(__dirname, '..', '..', 'public')));
app.use(handleDashboardError);

const server = app.listen(config.port, () => {
  console.log(`Dashboard running at http://localhost:${config.port}`);
});

function shutdown() {
  server.close(async () => {
    await nodes.closeAll();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
