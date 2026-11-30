const mysql = require('mysql2/promise');
const config = require('./config');

// One connection pool per node.
const pools = new Map(
  config.nodes.map((node) => [
    node.id,
    mysql.createPool({
      ...node.connection,
      connectionLimit: 5,
      waitForConnections: true,
      queueLimit: 0,
      connectTimeout: config.timeoutMs,
    }),
  ]),
);

// Rejects if the promise has not settled within ms. Guards against a node
// that accepts the TCP connection but never answers.
function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function query(nodeId, sql) {
  const [rows] = await withTimeout(
    pools.get(nodeId).query({ sql, timeout: config.timeoutMs }),
    config.timeoutMs + 500,
    `Node ${nodeId} query`,
  );
  return rows;
}

// Health check for a single node.
async function ping(node) {
  const started = Date.now();
  try {
    await query(node.id, 'SELECT 1');
    return { id: node.id, name: node.name, label: node.label, online: true, latencyMs: Date.now() - started, error: null };
  } catch (err) {
    return { id: node.id, name: node.name, label: node.label, online: false, latencyMs: null, error: err.code || err.message };
  }
}

function pingAll() {
  return Promise.all(config.nodes.map(ping));
}

function readSections(nodeId) {
  return query(
    nodeId,
    `SELECT id, course_title, section, room, schedule, enlisted, capacity FROM \`${config.table}\``,
  );
}

async function closeAll() {
  await Promise.allSettled([...pools.values()].map((pool) => pool.end()));
}

module.exports = { pingAll, readSections, closeAll };
