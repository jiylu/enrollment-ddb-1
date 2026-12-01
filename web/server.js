const path = require('path');
const express = require('express');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const webPort = Number.parseInt(process.env.WEB_PORT || process.env.PORT, 10) || 3000;
const apiPort = Number.parseInt(process.env.API_PORT, 10) || 3001;

const app = express();
app.disable('x-powered-by');

app.get('/env.js', (req, res) => {
  res.type('application/javascript').send(`window.API_PORT = ${apiPort};\n`);
});

app.use(express.static(__dirname));

app.listen(webPort, () => {
  console.log(`Web UI running at http://localhost:${webPort} (API port ${apiPort})`);
});
