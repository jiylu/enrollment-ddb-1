const mysql = require('mysql2/promise');
const config = require('./config');

const ISOLATION_LEVELS = Object.freeze([
  'READ UNCOMMITTED',
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE',
]);

// One connection pool per node.
const pools = new Map();
for (const node of config.nodes) {
  const pool = mysql.createPool({
    host: node.connection.host,
    port: node.connection.port,
    user: node.connection.user,
    password: node.connection.password,
    database: node.connection.database,
    connectionLimit: 5,
    waitForConnections: true,
    queueLimit: 0,
    connectTimeout: config.timeoutMs,
  });
  pools.set(node.id, pool);
}

// Rejects if the promise has not settled within ms. Guards against a node
// that accepts the TCP connection but never answers.
function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${what} timed out after ${ms} ms`));
    }, ms);
  });

  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

async function query(nodeId, sql, values) {
  const pool = pools.get(nodeId);
  const result = await withTimeout(
    pool.query({ sql, values, timeout: config.timeoutMs }),
    config.timeoutMs + 500,
    `Node ${nodeId} query`,
  );
  return result[0];
}

// Health check for a single node.
async function ping(node) {
  const started = Date.now();
  try {
    await query(node.id, 'SELECT 1');
    return {
      id: node.id,
      name: node.name,
      label: node.label,
      online: true,
      latencyMs: Date.now() - started,
      error: null,
    };
  } catch (err) {
    return {
      id: node.id,
      name: node.name,
      label: node.label,
      online: false,
      latencyMs: null,
      error: err.code || err.message,
    };
  }
}

async function pingAll() {
  const checks = [];
  for (const node of config.nodes) {
    checks.push(ping(node));
  }
  return Promise.all(checks);
}

function readSections(nodeId) {
  const sql = `SELECT id, course_title, section, room, schedule, enlisted, capacity FROM \`${config.table}\``;
  return query(nodeId, sql);
}

function insertSection(nodeId, section) {
  const sql = `INSERT INTO \`${config.table}\` (id, course_title, section, room, schedule, enlisted, capacity) VALUES (?, ?, ?, ?, ?, ?, ?)`;
  const values = [
    section.id,
    section.course_title,
    section.section,
    section.room,
    section.schedule,
    section.enlisted,
    section.capacity,
  ];
  return query(nodeId, sql, values);
}

async function updateSection(nodeId, id, section) {
  const sql = `UPDATE \`${config.table}\` SET course_title = ?, section = ?, room = ?, schedule = ?, enlisted = ?, capacity = ? WHERE id = ?`;
  const values = [
    section.course_title,
    section.section,
    section.room,
    section.schedule,
    section.enlisted,
    section.capacity,
    id,
  ];
  const result = await query(nodeId, sql, values);
  return result.affectedRows;
}

async function deleteSection(nodeId, id) {
  const sql = `DELETE FROM \`${config.table}\` WHERE id = ?`;
  const result = await query(nodeId, sql, [id]);
  return result.affectedRows;
}

async function adjustEnlistment(id, change, isolationLevel) {
  if (!ISOLATION_LEVELS.includes(isolationLevel)) {
    throw new RangeError('Unsupported transaction isolation level');
  }

  const connection = await pools.get(1).getConnection();
  let started = false;
  let reusable = false;

  try {
    // This setting applies to the next transaction on this connection only.
    await connection.query(`SET TRANSACTION ISOLATION LEVEL ${isolationLevel}`);
    await connection.beginTransaction();
    started = true;

    const [[section]] = await connection.execute(
      `SELECT enlisted, capacity FROM \`${config.table}\` WHERE id = ? FOR UPDATE`,
      [id],
    );
    if (!section) {
      await connection.rollback();
      reusable = true;
      return { status: 'not_found' };
    }

    const { enlisted, capacity } = section;
    const nextCount = enlisted + change;
    if (nextCount < 0 || nextCount > capacity) {
      await connection.rollback();
      reusable = true;
      return { status: nextCount < 0 ? 'empty' : 'full', enlisted, capacity };
    }

    await connection.execute(
      `UPDATE \`${config.table}\` SET enlisted = ? WHERE id = ?`,
      [nextCount, id],
    );
    await connection.commit();
    reusable = true;
    return { status: change > 0 ? 'enlisted' : 'withdrawn', enlisted: nextCount, capacity };
  } catch (err) {
    if (started) {
      try {
        await connection.rollback();
        reusable = true;
      } catch {
        // An uncertain transaction must not be returned to the pool.
      }
    }
    throw err;
  } finally {
    if (reusable) connection.release();
    else connection.destroy();
  }
}

async function closeAll() {
  const closing = [];
  for (const pool of pools.values()) {
    closing.push(pool.end());
  }
  await Promise.allSettled(closing);
}

module.exports = {
  ISOLATION_LEVELS,
  pingAll,
  readSections,
  insertSection,
  updateSection,
  deleteSection,
  adjustEnlistment,
  closeAll,
};
