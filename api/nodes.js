const crypto = require('crypto');
const mysql = require('mysql2/promise');
const config = require('./config');
const sim = require('./simulation');

const ISOLATION_LEVELS = Object.freeze([
  'READ UNCOMMITTED',
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE',
]);

const pools = new Map();
for (const node of config.nodes) {
  pools.set(
    node.id,
    mysql.createPool({
      host: node.connection.host,
      port: node.connection.port,
      user: node.connection.user,
      password: node.connection.password,
      database: node.connection.database,
      connectionLimit: 5,
      waitForConnections: true,
      queueLimit: 0,
      connectTimeout: config.timeoutMs,
    }),
  );
}

const initializedNodes = new Set();
const initLocks = new Map();
const inflightSyncs = new Map();
const activeTxIds = new Set();

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function requireNodeOnline(nodeId) {
  if (sim.isNodeDown(nodeId)) {
    throw sim.simError('SIMULATED_NODE_DOWN', `Node ${nodeId} is simulated offline`);
  }
}

async function query(nodeId, sql, values) {
  requireNodeOnline(nodeId);
  const [rows] = await withTimeout(
    pools.get(nodeId).query({ sql, values, timeout: config.timeoutMs }),
    config.timeoutMs + 500,
    `Node ${nodeId} query`,
  );
  return rows;
}

function parseJson(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function snapshotRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    course_title: row.course_title,
    section: row.section,
    room: row.room,
    schedule: row.schedule,
    enlisted: Number(row.enlisted),
    capacity: Number(row.capacity),
  };
}

function truncateError(msg) {
  return msg ? String(msg).slice(0, 255) : null;
}

// Create outbox and recovery_log tables outside transactions (DDL implicitly commits).
async function ensureTables(nodeId, connection = null) {
  if (initializedNodes.has(nodeId)) return;
  if (!initLocks.has(nodeId)) {
    const task = (async () => {
      const statements = [
        `CREATE TABLE IF NOT EXISTS \`${config.outboxTable}\` (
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
        ) ENGINE = InnoDB`,
        `CREATE TABLE IF NOT EXISTS \`${config.recoveryLogTable}\` (
          log_id              BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
          tx_id               VARCHAR(36)      NULL,
          record_type         ENUM('START', 'WRITE', 'COMMIT', 'ABORT', 'CHECKPOINT') NOT NULL,
          source_node         TINYINT UNSIGNED NOT NULL,
          target_node         TINYINT UNSIGNED NULL,
          operation           ENUM('INSERT', 'UPDATE', 'DELETE') NULL,
          section_id          INT UNSIGNED     NULL,
          old_payload         JSON             NULL,
          new_payload         JSON             NULL,
          active_txs          JSON             NULL,
          replication_status  ENUM('N/A', 'PENDING', 'FAILED', 'APPLIED') NOT NULL DEFAULT 'N/A',
          attempts            INT UNSIGNED     NOT NULL DEFAULT 0,
          error_message       VARCHAR(255)     NULL,
          created_at          TIMESTAMP        NOT NULL DEFAULT CURRENT_TIMESTAMP,
          applied_at          TIMESTAMP        NULL,
          INDEX idx_recovery_target_status (target_node, replication_status, log_id),
          INDEX idx_recovery_type_log (record_type, log_id),
          INDEX idx_recovery_tx (tx_id, log_id)
        ) ENGINE = InnoDB`,
      ];
      for (const ddl of statements) {
        if (connection) await connection.query(ddl);
        else await query(nodeId, ddl);
      }
      initializedNodes.add(nodeId);
    })().finally(() => initLocks.delete(nodeId));
    initLocks.set(nodeId, task);
  }
  await initLocks.get(nodeId);
}

async function enqueueOutbox(connection, { sectionId, targetNode, op, row = null }) {
  const sql = `
    INSERT INTO \`${config.outboxTable}\`
      (section_id, target_node, op, course_title, section, room, schedule, enlisted, capacity)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const values = row
    ? [sectionId, targetNode, op, row.course_title, row.section, row.room, row.schedule, row.enlisted, row.capacity]
    : [sectionId, targetNode, op, null, null, null, null, null, null];
  await connection.execute(sql, values);
}

async function appendRecoveryLog(nodeId, entry, connection = null) {
  if (!connection) await ensureTables(nodeId);
  const sql = `
    INSERT INTO \`${config.recoveryLogTable}\`
      (tx_id, record_type, source_node, target_node, operation, section_id,
       old_payload, new_payload, active_txs, replication_status, error_message)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const values = [
    entry.txId ?? null,
    entry.recordType,
    entry.sourceNode ?? nodeId,
    entry.targetNode ?? null,
    entry.operation ?? null,
    entry.sectionId ?? null,
    entry.oldPayload !== undefined && entry.oldPayload !== null ? JSON.stringify(entry.oldPayload) : null,
    entry.newPayload !== undefined && entry.newPayload !== null ? JSON.stringify(entry.newPayload) : null,
    entry.activeTxs !== undefined && entry.activeTxs !== null ? JSON.stringify(entry.activeTxs) : null,
    entry.replicationStatus ?? 'N/A',
    truncateError(entry.errorMessage),
  ];
  if (connection) {
    const [res] = await connection.execute(sql, values);
    return Number(res.insertId);
  }
  const res = await query(nodeId, sql, values);
  return Number(res.insertId);
}

async function readRecoveryLogs(nodeId, { limit = 200 } = {}) {
  await ensureTables(nodeId);
  const capped = Math.max(1, Math.min(1000, Number(limit) || 200));
  const rows = await query(
    nodeId,
    `SELECT log_id, tx_id, record_type, source_node, target_node, operation, section_id,
            old_payload, new_payload, active_txs, replication_status, attempts,
            error_message, created_at, applied_at
     FROM \`${config.recoveryLogTable}\`
     ORDER BY log_id DESC
     LIMIT ?`,
    [capped],
  );
  return rows.map((row) => ({
    logId: Number(row.log_id),
    nodeId,
    txId: row.tx_id,
    recordType: row.record_type,
    sourceNode: Number(row.source_node),
    targetNode: row.target_node === null ? null : Number(row.target_node),
    operation: row.operation,
    sectionId: row.section_id === null ? null : Number(row.section_id),
    oldPayload: parseJson(row.old_payload),
    newPayload: parseJson(row.new_payload),
    activeTxs: parseJson(row.active_txs),
    replicationStatus: row.replication_status,
    attempts: Number(row.attempts),
    errorMessage: row.error_message,
    createdAt: row.created_at,
    appliedAt: row.applied_at,
  }));
}

function logUpdateClause({ incrementAttempts = false, applied = false }) {
  const fields = [];
  if (applied) fields.push('applied_at = CURRENT_TIMESTAMP');
  if (incrementAttempts) fields.push('attempts = attempts + 1');
  fields.push('replication_status = ?', 'error_message = ?');
  return fields.join(', ');
}

async function updateRecoveryLogStatus(nodeId, logId, opts) {
  await ensureTables(nodeId);
  await query(
    nodeId,
    `UPDATE \`${config.recoveryLogTable}\` SET ${logUpdateClause(opts)} WHERE log_id = ?`,
    [opts.replicationStatus, truncateError(opts.errorMessage), logId],
  );
}

async function markSectionLogs(sourceNode, targetNode, sectionId, opts) {
  await ensureTables(sourceNode);
  await query(
    sourceNode,
    `UPDATE \`${config.recoveryLogTable}\`
     SET ${logUpdateClause(opts)}
     WHERE record_type = 'WRITE'
       AND source_node = ?
       AND target_node = ?
       AND section_id = ?
       AND replication_status IN ('PENDING', 'FAILED')`,
    [opts.replicationStatus, truncateError(opts.errorMessage), sourceNode, targetNode, sectionId],
  );
}

async function runTransactionOnce(nodeId, fn, isolationLevel) {
  requireNodeOnline(nodeId);

  const conn = await withTimeout(
    pools.get(nodeId).getConnection(),
    config.timeoutMs + 500,
    `Node ${nodeId} connection`,
  );
  let started = false;
  let reusable = false;

  try {
    await ensureTables(nodeId, conn);
    if (isolationLevel !== null) {
      await conn.query(`SET TRANSACTION ISOLATION LEVEL ${isolationLevel}`);
    }
    await conn.beginTransaction();
    started = true;

    const outcome = await fn(conn);
    if (outcome && outcome.commit === false) {
      await conn.rollback();
      reusable = true;
      return outcome.result;
    }

    await conn.commit();
    reusable = true;
    return outcome ? outcome.result : undefined;
  } catch (err) {
    if (started) {
      try {
        await conn.rollback();
        reusable = true;
      } catch {
        // Drop uncertain connections instead of returning them to the pool.
      }
    }
    throw err;
  } finally {
    if (reusable) conn.release();
    else conn.destroy();
  }
}

const MAX_DEADLOCK_RETRIES = 2;

async function withTransaction(nodeId, fn, { isolationLevel = null } = {}) {
  if (isolationLevel !== null && !ISOLATION_LEVELS.includes(isolationLevel)) {
    throw new RangeError('Unsupported transaction isolation level');
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runTransactionOnce(nodeId, fn, isolationLevel);
    } catch (err) {
      if (err.code === 'ER_LOCK_DEADLOCK' && attempt < MAX_DEADLOCK_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

async function applySectionIdempotent(targetNode, { op, sectionId, row = null }) {
  return withTransaction(targetNode, async (conn) => {
    await conn.execute(`SELECT id FROM \`${config.table}\` WHERE id = ? FOR UPDATE`, [sectionId]);

    if (op === 'delete' || op === 'DELETE') {
      await conn.execute(`DELETE FROM \`${config.table}\` WHERE id = ?`, [sectionId]);
      return { commit: true };
    }

    await conn.execute(
      `INSERT INTO \`${config.table}\`
         (id, course_title, section, room, schedule, enlisted, capacity)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         course_title = VALUES(course_title),
         section = VALUES(section),
         room = VALUES(room),
         schedule = VALUES(schedule),
         enlisted = VALUES(enlisted),
         capacity = VALUES(capacity)`,
      [
        sectionId,
        row.course_title,
        row.section,
        row.room,
        row.schedule,
        Number(row.enlisted),
        Number(row.capacity),
      ],
    );
    return { commit: true };
  });
}

async function applyOutboxEntry(sourceNode, entry) {
  const targetNode = Number(entry.target_node);
  if (sim.isReplicationBlocked(sourceNode, targetNode)) {
    throw sim.simError(
      'SIMULATED_REPLICATION_FAILURE',
      `Simulated replication failure from Node ${sourceNode} to Node ${targetNode}`,
    );
  }
  await applySectionIdempotent(targetNode, {
    op: entry.op,
    sectionId: Number(entry.section_id),
    row: entry.op === 'delete' ? null : snapshotRow({ id: entry.section_id, ...entry }),
  });
}

async function drainSectionOutbox(sourceNode, sectionId) {
  const defaultTarget = sourceNode === 1 ? config.fragmentIdFor(sectionId) : 1;
  await ensureTables(sourceNode);

  for (;;) {
    const rows = await query(
      sourceNode,
      `SELECT seq, section_id, target_node, op, course_title, section, room, schedule, enlisted, capacity
       FROM \`${config.outboxTable}\`
       WHERE section_id = ?
       ORDER BY seq DESC
       LIMIT 1`,
      [sectionId],
    );
    if (rows.length === 0) {
      return { sourceNode, targetNode: defaultTarget, status: 'synced', error: null };
    }

    const latest = rows[0];
    const targetNode = Number(latest.target_node);
    try {
      await applyOutboxEntry(sourceNode, latest);
    } catch (err) {
      const code = err.code || err.message;
      const status = code === 'SIMULATED_REPLICATION_FAILURE' ? 'FAILED' : 'PENDING';
      await markSectionLogs(sourceNode, targetNode, sectionId, {
        replicationStatus: status,
        errorMessage: code,
        incrementAttempts: true,
      }).catch(() => {});
      return { sourceNode, targetNode, status: 'pending', error: code };
    }

    await query(
      sourceNode,
      `DELETE FROM \`${config.outboxTable}\` WHERE section_id = ? AND seq <= ?`,
      [sectionId, latest.seq],
    );
    await markSectionLogs(sourceNode, targetNode, sectionId, {
      replicationStatus: 'APPLIED',
      errorMessage: null,
      applied: true,
    }).catch(() => {});
  }
}

// Serialize replication flushes and recovery replays per sectionId so updates stay in order.
function withSectionLock(sectionId, fn) {
  const key = Number(sectionId);
  const prev = inflightSyncs.get(key) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      try {
        return await fn();
      } finally {
        if (inflightSyncs.get(key) === next) inflightSyncs.delete(key);
      }
    });
  inflightSyncs.set(key, next);
  return next;
}

function flushSectionFromNode(sourceNode, sectionId) {
  return withSectionLock(sectionId, () => drainSectionOutbox(sourceNode, sectionId));
}

function flushSection(sectionId) {
  return flushSectionFromNode(1, sectionId);
}

async function isLogPending(nodeId, logId) {
  await ensureTables(nodeId);
  const rows = await query(
    nodeId,
    `SELECT replication_status FROM \`${config.recoveryLogTable}\` WHERE log_id = ?`,
    [logId],
  );
  return rows.length > 0 && (rows[0].replication_status === 'PENDING' || rows[0].replication_status === 'FAILED');
}

async function flushPendingReplication(targetNode = null, { force = false } = {}) {
  if (!force && sim.isAutoSyncPaused()) return [];
  const results = [];
  const sources = targetNode === 1 ? [2, 3] : targetNode === 2 || targetNode === 3 ? [1] : [1, 2, 3];

  for (const sourceNode of sources) {
    if (sim.isNodeDown(sourceNode)) continue;
    try {
      await ensureTables(sourceNode);
      const sql =
        targetNode === null
          ? `SELECT DISTINCT section_id FROM \`${config.outboxTable}\``
          : `SELECT DISTINCT section_id FROM \`${config.outboxTable}\` WHERE target_node = ?`;
      const rows = await query(sourceNode, sql, targetNode === null ? [] : [targetNode]);
      for (const row of rows) {
        results.push(await flushSectionFromNode(sourceNode, Number(row.section_id)));
      }
    } catch {
      // Skip unreachable peers and continue draining surviving ones.
    }
  }
  return results;
}

async function getPendingSyncCounts() {
  const pairSets = { 2: new Set(), 3: new Set() };
  const targetSets = { 1: new Set(), 2: new Set(), 3: new Set() };
  let readAny = false;

  for (const sourceNode of sim.VALID_NODE_IDS) {
    if (sim.isNodeDown(sourceNode)) continue;
    try {
      await ensureTables(sourceNode);
      const rows = await query(sourceNode, `SELECT section_id, target_node FROM \`${config.outboxTable}\``);
      readAny = true;
      for (const row of rows) {
        const secId = Number(row.section_id);
        const tgt = Number(row.target_node);
        if (targetSets[tgt]) targetSets[tgt].add(secId);
        const pairFrag = sourceNode === 1 ? tgt : sourceNode;
        if (pairSets[pairFrag]) pairSets[pairFrag].add(secId);
      }
    } catch {
      // Ignore unreachable nodes.
    }
  }

  if (!readAny) return null;
  return {
    1: targetSets[1].size,
    2: pairSets[2].size,
    3: pairSets[3].size,
    byTarget: { 1: targetSets[1].size, 2: targetSets[2].size, 3: targetSets[3].size },
  };
}

async function ping(node) {
  const started = Date.now();
  try {
    await query(node.id, 'SELECT 1');
    return {
      id: node.id,
      name: node.name,
      label: node.label,
      online: true,
      simulatedDown: false,
      latencyMs: Date.now() - started,
      error: null,
    };
  } catch (err) {
    return {
      id: node.id,
      name: node.name,
      label: node.label,
      online: false,
      simulatedDown: sim.isNodeDown(node.id),
      latencyMs: null,
      error: err.code || err.message,
    };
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

function resolveRoute(sectionId, originNode = null) {
  const fragId = config.fragmentIdFor(sectionId);
  if (originNode === null || originNode === undefined || originNode === 'auto') {
    return { primary: 1, fallback: fragId, fragId, explicit: false };
  }
  const chosen = Number(originNode);
  if (chosen === 1 || chosen === fragId) {
    return { primary: chosen, fallback: null, fragId, explicit: true };
  }
  const err = new RangeError(`Section ${sectionId} belongs to Node ${fragId}, not Node ${chosen}`);
  err.statusCode = 400;
  throw err;
}

async function runLoggedWrite({ sectionId, originNode = null, isolationLevel = null, work }) {
  const route = resolveRoute(sectionId, originNode);

  async function executeOn(sourceNode, targetNode) {
    const txId = crypto.randomUUID();
    activeTxIds.add(txId);
    let outcome;
    try {
      outcome = await withTransaction(
        sourceNode,
        async (conn) => {
          const step = await work(conn);
          if (!step || step.commit === false) {
            return { commit: false, result: { written: false, result: step ? step.result : undefined } };
          }

          const crashing = sim.shouldCrashBeforeCommit();
          await appendRecoveryLog(sourceNode, { txId, recordType: 'START', sourceNode, targetNode, sectionId }, conn);
          await appendRecoveryLog(
            sourceNode,
            {
              txId,
              recordType: 'WRITE',
              sourceNode,
              targetNode,
              operation: step.operation,
              sectionId,
              oldPayload: step.oldRow ?? null,
              newPayload: step.newRow ?? null,
              replicationStatus: crashing ? 'N/A' : 'PENDING',
            },
            conn,
          );

          try {
            await step.apply(conn);
          } catch (err) {
            if (err.code === 'ER_DUP_ENTRY' && step.operation === 'INSERT') {
              return { commit: false, result: { written: false, result: { status: 'duplicate' } } };
            }
            throw err;
          }

          if (crashing) {
            return { commit: true, result: { crashed: true, txId, sourceNode } };
          }

          await enqueueOutbox(conn, {
            sectionId,
            targetNode,
            op: step.outboxOp,
            row: step.outboxOp === 'delete' ? null : step.newRow,
          });
          await appendRecoveryLog(sourceNode, { txId, recordType: 'COMMIT', sourceNode, targetNode, sectionId }, conn);
          return { commit: true, result: { written: true, result: { ...step.result, sourceNode, txId } } };
        },
        { isolationLevel },
      );
    } finally {
      activeTxIds.delete(txId);
    }

    if (outcome.crashed) {
      throw sim.simError(
        'SIMULATED_CRASH_BEFORE_COMMIT',
        `Simulated crash before commit on Node ${sourceNode} (tx ${txId})`,
      );
    }
    if (!outcome.written) return outcome.result;

    const replication = await flushSectionFromNode(sourceNode, sectionId);
    return { ...outcome.result, replication };
  }

  const target = route.primary === 1 ? route.fragId : 1;
  try {
    return await executeOn(route.primary, target);
  } catch (err) {
    if (!route.explicit && route.fallback && sim.isUnavailableError(err)) {
      return executeOn(route.fallback, 1);
    }
    throw err;
  }
}

function createSection(section, { originNode = null } = {}) {
  return runLoggedWrite({
    sectionId: section.id,
    originNode,
    async work(conn) {
      const [[existing]] = await conn.execute(
        `SELECT id FROM \`${config.table}\` WHERE id = ? FOR UPDATE`,
        [section.id],
      );
      if (existing) return { commit: false, result: { status: 'duplicate' } };

      const newRow = snapshotRow(section);
      return {
        commit: true,
        operation: 'INSERT',
        oldRow: null,
        newRow,
        outboxOp: 'upsert',
        result: { status: 'created', section: newRow },
        async apply(c) {
          await c.execute(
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
        },
      };
    },
  });
}

function updateSection(id, fields, { originNode = null } = {}) {
  return runLoggedWrite({
    sectionId: id,
    originNode,
    async work(conn) {
      const [[existing]] = await conn.execute(
        `SELECT id, course_title, section, room, schedule, enlisted, capacity
         FROM \`${config.table}\` WHERE id = ? FOR UPDATE`,
        [id],
      );
      if (!existing) return { commit: false, result: { status: 'not_found' } };

      const currentEnlisted = Number(existing.enlisted);
      if (fields.capacity < currentEnlisted) {
        return {
          commit: false,
          result: { status: 'capacity_below_enlisted', enlisted: currentEnlisted, capacity: fields.capacity },
        };
      }

      const newRow = snapshotRow({ id, ...fields, enlisted: currentEnlisted });
      return {
        commit: true,
        operation: 'UPDATE',
        oldRow: snapshotRow(existing),
        newRow,
        outboxOp: 'upsert',
        result: { status: 'updated', section: newRow },
        async apply(c) {
          await c.execute(
            `UPDATE \`${config.table}\`
             SET course_title = ?, section = ?, room = ?, schedule = ?, capacity = ?
             WHERE id = ?`,
            [fields.course_title, fields.section, fields.room, fields.schedule, fields.capacity, id],
          );
        },
      };
    },
  });
}

function deleteSection(id, { originNode = null } = {}) {
  return runLoggedWrite({
    sectionId: id,
    originNode,
    async work(conn) {
      const [[existing]] = await conn.execute(
        `SELECT id, course_title, section, room, schedule, enlisted, capacity
         FROM \`${config.table}\` WHERE id = ? FOR UPDATE`,
        [id],
      );
      if (!existing) return { commit: false, result: { status: 'not_found' } };

      return {
        commit: true,
        operation: 'DELETE',
        oldRow: snapshotRow(existing),
        newRow: null,
        outboxOp: 'delete',
        result: { status: 'deleted' },
        async apply(c) {
          await c.execute(`DELETE FROM \`${config.table}\` WHERE id = ?`, [id]);
        },
      };
    },
  });
}

function adjustEnlistment(id, change, isolationLevel, { originNode = null } = {}) {
  return runLoggedWrite({
    sectionId: id,
    originNode,
    isolationLevel,
    async work(conn) {
      const [[section]] = await conn.execute(
        `SELECT id, course_title, section, room, schedule, enlisted, capacity
         FROM \`${config.table}\` WHERE id = ? FOR UPDATE`,
        [id],
      );
      if (!section) return { commit: false, result: { status: 'not_found' } };

      const enlisted = Number(section.enlisted);
      const capacity = Number(section.capacity);
      const nextCount = enlisted + change;
      if (nextCount < 0 || nextCount > capacity) {
        return {
          commit: false,
          result: { status: nextCount < 0 ? 'empty' : 'full', enlisted, capacity },
        };
      }

      const oldRow = snapshotRow(section);
      const newRow = { ...oldRow, enlisted: nextCount };
      return {
        commit: true,
        operation: 'UPDATE',
        oldRow,
        newRow,
        outboxOp: 'upsert',
        result: { status: change > 0 ? 'enlisted' : 'withdrawn', enlisted: nextCount, capacity },
        async apply(c) {
          await c.execute(`UPDATE \`${config.table}\` SET enlisted = ? WHERE id = ?`, [nextCount, id]);
        },
      };
    },
  });
}

async function closeAll() {
  await Promise.allSettled([...pools.values()].map((pool) => pool.end()));
}

module.exports = {
  ISOLATION_LEVELS,
  VALID_NODE_IDS: sim.VALID_NODE_IDS,
  pingAll,
  readSections,
  createSection,
  updateSection,
  deleteSection,
  adjustEnlistment,
  applySectionIdempotent,
  withSectionLock,
  isLogPending,
  flushSection,
  flushSectionFromNode,
  flushPendingReplication,
  getPendingSyncCounts,
  appendRecoveryLog,
  readRecoveryLogs,
  updateRecoveryLogStatus,
  setNodeDown: sim.setNodeDown,
  setReplicationFailure: sim.setFaults,
  resetSimulation: sim.reset,
  getSimulationState: () => ({ ...sim.getState(), activeTxs: [...activeTxIds] }),
  getActiveTransactions: () => [...activeTxIds],
  closeAll,
};
