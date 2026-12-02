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

let outboxReady = false;
let outboxInitPromise = null;
const inflightSyncs = new Map();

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

// Ensures the Node 1 outbox table exists before starting a transaction (DDL causes implicit commit).
async function ensureOutboxTable(connection) {
  if (outboxReady) return;
  if (!outboxInitPromise) {
    outboxInitPromise = (async () => {
      const ddl = `
        CREATE TABLE IF NOT EXISTS \`${config.outboxTable}\` (
          seq           BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
          section_id    INT UNSIGNED     NOT NULL,
          target_node   TINYINT UNSIGNED NOT NULL,
          op            ENUM('upsert', 'delete') NOT NULL,
          course_title  VARCHAR(150)     NULL,
          section       VARCHAR(10)      NULL,
          room          VARCHAR(30)      NULL,
          schedule      VARCHAR(50)      NULL,
          enlisted      INT UNSIGNED     NULL,
          capacity      INT UNSIGNED     NULL,
          created_at    TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_outbox_section (section_id, seq),
          INDEX idx_outbox_target (target_node, seq)
        ) ENGINE = InnoDB
      `;
      if (connection) {
        await connection.query(ddl);
      } else {
        await query(1, ddl);
      }
      outboxReady = true;
    })().finally(() => {
      outboxInitPromise = null;
    });
  }
  await outboxInitPromise;
}

async function enqueueOutbox(connection, { sectionId, targetNode, op, row = null }) {
  const sql = `
    INSERT INTO \`${config.outboxTable}\`
      (section_id, target_node, op, course_title, section, room, schedule, enlisted, capacity)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const values = row
    ? [
        sectionId,
        targetNode,
        op,
        row.course_title,
        row.section,
        row.room,
        row.schedule,
        row.enlisted,
        row.capacity,
      ]
    : [sectionId, targetNode, op, null, null, null, null, null, null];
  await connection.execute(sql, values);
}

async function withNode1Transaction(fn, { isolationLevel = null } = {}) {
  if (isolationLevel !== null && !ISOLATION_LEVELS.includes(isolationLevel)) {
    throw new RangeError('Unsupported transaction isolation level');
  }

  const connection = await withTimeout(
    pools.get(1).getConnection(),
    config.timeoutMs + 500,
    'Node 1 connection',
  );
  let started = false;
  let reusable = false;

  try {
    await ensureOutboxTable(connection);
    if (isolationLevel !== null) {
      // Applies to the next transaction on this connection only.
      await connection.query(`SET TRANSACTION ISOLATION LEVEL ${isolationLevel}`);
    }
    await connection.beginTransaction();
    started = true;

    const outcome = await fn(connection);
    if (outcome && outcome.commit === false) {
      await connection.rollback();
      reusable = true;
      return outcome.result;
    }

    await connection.commit();
    reusable = true;
    return outcome ? outcome.result : undefined;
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

async function applyOutboxEntry(entry) {
  if (entry.op === 'delete') {
    await query(entry.target_node, `DELETE FROM \`${config.table}\` WHERE id = ?`, [entry.section_id]);
    return;
  }

  const sql = `
    INSERT INTO \`${config.table}\`
      (id, course_title, section, room, schedule, enlisted, capacity)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      course_title = VALUES(course_title),
      section = VALUES(section),
      room = VALUES(room),
      schedule = VALUES(schedule),
      enlisted = VALUES(enlisted),
      capacity = VALUES(capacity)
  `;
  const values = [
    entry.section_id,
    entry.course_title,
    entry.section,
    entry.room,
    entry.schedule,
    Number(entry.enlisted),
    Number(entry.capacity),
  ];
  await query(entry.target_node, sql, values);
}

async function drainSectionOutbox(sectionId) {
  const defaultTarget = config.fragmentIdFor(sectionId);
  await ensureOutboxTable();

  for (;;) {
    const rows = await query(
      1,
      `SELECT seq, section_id, target_node, op, course_title, section, room, schedule, enlisted, capacity
       FROM \`${config.outboxTable}\`
       WHERE section_id = ?
       ORDER BY seq DESC
       LIMIT 1`,
      [sectionId],
    );

    if (rows.length === 0) {
      return { targetNode: defaultTarget, status: 'synced', error: null };
    }

    const latest = rows[0];
    try {
      await applyOutboxEntry(latest);
    } catch (err) {
      return {
        targetNode: Number(latest.target_node),
        status: 'pending',
        error: err.code || err.message,
      };
    }

    await query(
      1,
      `DELETE FROM \`${config.outboxTable}\` WHERE section_id = ? AND seq <= ?`,
      [sectionId, latest.seq],
    );
  }
}

// Serializes fragment flushes per section_id so concurrent commits never apply out of order.
function flushSection(sectionId) {
  const prev = inflightSyncs.get(sectionId) || Promise.resolve();
  const tail = prev
    .catch(() => {})
    .then(async () => {
      try {
        return await drainSectionOutbox(sectionId);
      } finally {
        if (inflightSyncs.get(sectionId) === tail) {
          inflightSyncs.delete(sectionId);
        }
      }
    });
  inflightSyncs.set(sectionId, tail);
  return tail;
}

async function flushPendingReplication(targetNode = null) {
  try {
    await ensureOutboxTable();
    const sql =
      targetNode === null
        ? `SELECT DISTINCT section_id FROM \`${config.outboxTable}\``
        : `SELECT DISTINCT section_id FROM \`${config.outboxTable}\` WHERE target_node = ?`;
    const rows = await query(1, sql, targetNode === null ? [] : [targetNode]);
    const results = [];
    for (const row of rows) {
      results.push(await flushSection(Number(row.section_id)));
    }
    return results;
  } catch {
    return [];
  }
}

async function getPendingSyncCounts() {
  try {
    await ensureOutboxTable();
    const rows = await query(
      1,
      `SELECT target_node, COUNT(DISTINCT section_id) AS pending
       FROM \`${config.outboxTable}\`
       GROUP BY target_node`,
    );
    const counts = { 2: 0, 3: 0 };
    for (const row of rows) {
      counts[Number(row.target_node)] = Number(row.pending);
    }
    return counts;
  } catch {
    return null;
  }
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

async function createSection(section) {
  const targetNode = config.fragmentIdFor(section.id);
  const outcome = await withNode1Transaction(async (connection) => {
    try {
      await connection.execute(
        `INSERT INTO \`${config.table}\` (id, course_title, section, room, schedule, enlisted, capacity)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          section.id,
          section.course_title,
          section.section,
          section.room,
          section.schedule,
          section.enlisted,
          section.capacity,
        ],
      );
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        return { commit: false, result: { status: 'duplicate' } };
      }
      throw err;
    }

    await enqueueOutbox(connection, {
      sectionId: section.id,
      targetNode,
      op: 'upsert',
      row: section,
    });
    return { commit: true, result: { status: 'created', section } };
  });

  if (outcome.status !== 'created') {
    return outcome;
  }

  const replication = await flushSection(section.id);
  return { ...outcome, replication };
}

async function updateSection(id, fields) {
  const targetNode = config.fragmentIdFor(id);
  const outcome = await withNode1Transaction(async (connection) => {
    const [[existing]] = await connection.execute(
      `SELECT enlisted FROM \`${config.table}\` WHERE id = ? FOR UPDATE`,
      [id],
    );
    if (!existing) {
      return { commit: false, result: { status: 'not_found' } };
    }

    const currentEnlisted = Number(existing.enlisted);
    if (fields.capacity < currentEnlisted) {
      return {
        commit: false,
        result: {
          status: 'capacity_below_enlisted',
          enlisted: currentEnlisted,
          capacity: fields.capacity,
        },
      };
    }

    await connection.execute(
      `UPDATE \`${config.table}\`
       SET course_title = ?, section = ?, room = ?, schedule = ?, capacity = ?
       WHERE id = ?`,
      [fields.course_title, fields.section, fields.room, fields.schedule, fields.capacity, id],
    );

    const updatedRow = {
      course_title: fields.course_title,
      section: fields.section,
      room: fields.room,
      schedule: fields.schedule,
      enlisted: currentEnlisted,
      capacity: fields.capacity,
    };
    await enqueueOutbox(connection, {
      sectionId: id,
      targetNode,
      op: 'upsert',
      row: updatedRow,
    });
    return { commit: true, result: { status: 'updated', section: { id, ...updatedRow } } };
  });

  if (outcome.status !== 'updated') {
    return outcome;
  }

  const replication = await flushSection(id);
  return { ...outcome, replication };
}

async function deleteSection(id) {
  const targetNode = config.fragmentIdFor(id);
  const outcome = await withNode1Transaction(async (connection) => {
    const [[existing]] = await connection.execute(
      `SELECT id FROM \`${config.table}\` WHERE id = ? FOR UPDATE`,
      [id],
    );
    if (!existing) {
      return { commit: false, result: { status: 'not_found' } };
    }

    await connection.execute(`DELETE FROM \`${config.table}\` WHERE id = ?`, [id]);
    await enqueueOutbox(connection, { sectionId: id, targetNode, op: 'delete' });
    return { commit: true, result: { status: 'deleted' } };
  });

  if (outcome.status !== 'deleted') {
    return outcome;
  }

  const replication = await flushSection(id);
  return { ...outcome, replication };
}

async function adjustEnlistment(id, change, isolationLevel) {
  const targetNode = config.fragmentIdFor(id);
  const outcome = await withNode1Transaction(
    async (connection) => {
      const [[section]] = await connection.execute(
        `SELECT course_title, section, room, schedule, enlisted, capacity
         FROM \`${config.table}\`
         WHERE id = ?
         FOR UPDATE`,
        [id],
      );
      if (!section) {
        return { commit: false, result: { status: 'not_found' } };
      }

      const enlisted = Number(section.enlisted);
      const capacity = Number(section.capacity);
      const nextCount = enlisted + change;
      if (nextCount < 0 || nextCount > capacity) {
        return {
          commit: false,
          result: { status: nextCount < 0 ? 'empty' : 'full', enlisted, capacity },
        };
      }

      await connection.execute(
        `UPDATE \`${config.table}\` SET enlisted = ? WHERE id = ?`,
        [nextCount, id],
      );

      await enqueueOutbox(connection, {
        sectionId: id,
        targetNode,
        op: 'upsert',
        row: {
          course_title: section.course_title,
          section: section.section,
          room: section.room,
          schedule: section.schedule,
          enlisted: nextCount,
          capacity,
        },
      });

      return {
        commit: true,
        result: {
          status: change > 0 ? 'enlisted' : 'withdrawn',
          enlisted: nextCount,
          capacity,
        },
      };
    },
    { isolationLevel },
  );

  if (outcome.status !== 'enlisted' && outcome.status !== 'withdrawn') {
    return outcome;
  }

  const replication = await flushSection(id);
  return { ...outcome, replication };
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
  createSection,
  updateSection,
  deleteSection,
  adjustEnlistment,
  flushSection,
  flushPendingReplication,
  getPendingSyncCounts,
  closeAll,
};
