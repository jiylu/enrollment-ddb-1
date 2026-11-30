const path = require('path');
const express = require('express');
const config = require('./config');
const { getDashboard } = require('./dashboard');
const { closeAll } = require('./nodes');

const app = express();
app.disable('x-powered-by');

app.get('/api/dashboard', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await getDashboard());
  } catch (err) {
    next(err);
  }
});

app.use(express.static(path.join(__dirname, '..', 'public')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'The dashboard could not be built. Check the server log.' });
});

const server = app.listen(config.port, () => {
  console.log(`Dashboard running at http://localhost:${config.port}`);
});

function shutdown() {
  server.close(() => closeAll().finally(() => process.exit(0)));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
