const defaultNodes = require('./nodes');
const dashboard = require('./dashboard');

const VALID_NODES = [1, 2, 3];

function assertNodeId(nodeId) {
  if (!VALID_NODES.includes(nodeId)) {
    const err = new RangeError(`Invalid node id: ${nodeId}`);
    err.statusCode = 400;
    throw err;
  }
}

function logTime(entry) {
  const ms = entry.createdAt ? new Date(entry.createdAt).getTime() : 0;
  return Number.isFinite(ms) ? ms : 0;
}

function compareLogAsc(a, b) {
  return logTime(a) - logTime(b) || a.logId - b.logId || a.sourceNode - b.sourceNode;
}

async function readOnlineLogs(db, limit = 250) {
  const statuses = await db.pingAll();
  const onlineIds = statuses.filter((n) => n.online).map((n) => n.id);
  const settled = await Promise.allSettled(onlineIds.map((id) => db.readRecoveryLogs(id, { limit })));

  const byNode = new Map();
  const all = [];
  for (let i = 0; i < settled.length; i += 1) {
    if (settled[i].status !== 'fulfilled') continue;
    const rows = settled[i].value;
    byNode.set(onlineIds[i], rows);
    all.push(...rows);
  }
  return { statuses, byNode, all };
}

function findLatestCheckpoint(logsDesc) {
  const index = logsDesc.findIndex((e) => e.recordType === 'CHECKPOINT');
  if (index === -1) return { index: -1, record: null };
  const r = logsDesc[index];
  return {
    index,
    record: {
      logId: r.logId,
      nodeId: r.nodeId,
      activeTxs: Array.isArray(r.activeTxs) ? r.activeTxs : [],
      createdAt: r.createdAt,
    },
  };
}

function indexTransactions(logsDesc, checkpointIndex, activeAtCheckpoint) {
  const committed = new Set();
  const aborted = new Set();
  const started = new Set();
  const writesByTx = new Map();

  for (let i = 0; i < logsDesc.length; i += 1) {
    const entry = logsDesc[i];
    const afterCheckpoint = checkpointIndex === -1 || i < checkpointIndex;

    if (entry.recordType === 'COMMIT' && entry.txId) {
      committed.add(entry.txId);
    } else if (entry.recordType === 'ABORT' && entry.txId) {
      aborted.add(entry.txId);
    } else if (entry.recordType === 'START' && entry.txId) {
      if (afterCheckpoint || activeAtCheckpoint.has(entry.txId)) started.add(entry.txId);
    } else if (entry.recordType === 'WRITE' && entry.txId) {
      const list = writesByTx.get(entry.txId) || [];
      list.push(entry);
      writesByTx.set(entry.txId, list);
    }
  }

  return { committed, aborted, started, writesByTx };
}

// Finds uncommitted writes (newest first) to roll back during Undo.
function findUncommittedWrites(logsDesc) {
  const { index, record } = findLatestCheckpoint(logsDesc);
  const activeAtCheckpoint = new Set(record ? record.activeTxs : []);
  const { committed, aborted, started, writesByTx } = indexTransactions(logsDesc, index, activeAtCheckpoint);

  const txIds = [...new Set([...activeAtCheckpoint, ...started])].filter(
    (id) => !committed.has(id) && !aborted.has(id) && writesByTx.has(id),
  );

  const entries = txIds.flatMap((id) =>
    writesByTx.get(id).slice().sort((a, b) => b.logId - a.logId),
  );

  return { txIds, entries, checkpoint: record };
}

// Finds committed writes still pending/failed for targetNodeId (oldest first) for Redo.
function findPendingWrites(logsDesc, targetNodeId) {
  const committed = new Set(
    logsDesc.filter((e) => e.recordType === 'COMMIT' && e.txId).map((e) => e.txId),
  );
  return logsDesc
    .filter(
      (e) =>
        e.recordType === 'WRITE' &&
        e.targetNode === targetNodeId &&
        (e.replicationStatus === 'PENDING' || e.replicationStatus === 'FAILED') &&
        (!e.txId || committed.has(e.txId)),
    )
    .sort(compareLogAsc);
}

function summarize(byNode) {
  const latestCheckpoints = {};
  const counts = { pending: 0, failed: 0, applied: 0, checkpoints: 0, uncommitted: 0, total: 0 };

  for (const [nodeId, logs] of byNode.entries()) {
    const { txIds, checkpoint } = findUncommittedWrites(logs);
    latestCheckpoints[nodeId] = checkpoint;
    counts.uncommitted += txIds.length;
    counts.total += logs.length;

    for (const entry of logs) {
      if (entry.recordType === 'CHECKPOINT') counts.checkpoints += 1;
      if (entry.recordType !== 'WRITE') continue;
      if (entry.replicationStatus === 'PENDING') counts.pending += 1;
      else if (entry.replicationStatus === 'FAILED') counts.failed += 1;
      else if (entry.replicationStatus === 'APPLIED') counts.applied += 1;
    }
  }

  return { latestCheckpoints, summary: counts };
}

async function createCheckpoint(db = defaultNodes) {
  const { statuses, byNode } = await readOnlineLogs(db, 250);
  const onlineIds = statuses.filter((n) => n.online).map((n) => n.id);
  const inFlight = db.getActiveTransactions();
  const records = [];

  for (const nodeId of onlineIds) {
    const uncommitted = byNode.has(nodeId) ? findUncommittedWrites(byNode.get(nodeId)).txIds : [];
    const activeTxs = [...new Set([...inFlight, ...uncommitted])];
    try {
      const logId = await db.appendRecoveryLog(nodeId, {
        recordType: 'CHECKPOINT',
        sourceNode: nodeId,
        activeTxs,
      });
      records.push({ nodeId, logId, activeTxs });
    } catch {
      // Skip nodes that dropped mid-checkpoint.
    }
  }

  return {
    createdAt: new Date().toISOString(),
    activeTxs: [...new Set(records.flatMap((r) => r.activeTxs))],
    checkpointedNodes: records.map((r) => r.nodeId),
    records,
  };
}

async function listRecoveryLogs(db = defaultNodes, { filter = 'all', targetNode = null, limit = 200 } = {}) {
  const { byNode, all } = await readOnlineLogs(db, limit);
  const { summary } = summarize(byNode);

  let entries = all.slice().sort((a, b) => compareLogAsc(b, a));
  if (targetNode !== null && targetNode !== undefined) {
    entries = entries.filter((e) => e.targetNode === Number(targetNode));
  }
  if (filter === 'pending') {
    entries = entries.filter(
      (e) =>
        e.recordType === 'WRITE' &&
        (e.replicationStatus === 'PENDING' || e.replicationStatus === 'FAILED'),
    );
  } else if (filter === 'failed') {
    entries = entries.filter((e) => e.recordType === 'WRITE' && e.replicationStatus === 'FAILED');
  } else if (filter === 'checkpoints') {
    entries = entries.filter((e) => e.recordType === 'CHECKPOINT');
  }

  return {
    checkedAt: new Date().toISOString(),
    summary,
    entries: entries.slice(0, limit),
  };
}

async function getRecoveryState(db = defaultNodes) {
  const { statuses, byNode } = await readOnlineLogs(db, 200);
  const { latestCheckpoints, summary } = summarize(byNode);

  return {
    checkedAt: new Date().toISOString(),
    simulation: db.getSimulationState(),
    nodes: statuses,
    latestCheckpoints,
    summary,
  };
}

async function runUndoPass(db, entries) {
  const undone = [];
  const abortedTxs = new Set();

  for (const entry of entries) {
    try {
      await db.applySectionIdempotent(entry.sourceNode, {
        op: entry.oldPayload === null ? 'delete' : 'upsert',
        sectionId: entry.sectionId,
        row: entry.oldPayload,
      });
      await db.updateRecoveryLogStatus(entry.sourceNode, entry.logId, {
        replicationStatus: 'N/A',
        errorMessage: 'Rolled back during recovery',
      });
      if (entry.txId && !abortedTxs.has(entry.txId)) {
        abortedTxs.add(entry.txId);
        await db.appendRecoveryLog(entry.sourceNode, {
          txId: entry.txId,
          recordType: 'ABORT',
          sourceNode: entry.sourceNode,
          targetNode: entry.targetNode,
          sectionId: entry.sectionId,
        });
      }
      undone.push({ logId: entry.logId, nodeId: entry.sourceNode, sectionId: entry.sectionId });
    } catch (err) {
      await db.updateRecoveryLogStatus(entry.sourceNode, entry.logId, {
        replicationStatus: 'FAILED',
        errorMessage: `Undo failed: ${err.code || err.message}`,
        incrementAttempts: true,
      });
    }
  }

  return undone;
}

async function runRedoPass(db, nodeId, entries) {
  const replayed = [];
  const failed = [];

  for (const entry of entries) {
    let halted = false;
    await db.withSectionLock(entry.sectionId, async () => {
      // Skip if a concurrent flush already applied this log while waiting for the lock.
      if (!(await db.isLogPending(entry.sourceNode, entry.logId))) {
        return;
      }

      try {
        await db.applySectionIdempotent(nodeId, {
          op: entry.operation === 'DELETE' ? 'delete' : 'upsert',
          sectionId: entry.sectionId,
          row: entry.newPayload,
        });
        await db.updateRecoveryLogStatus(entry.sourceNode, entry.logId, {
          replicationStatus: 'APPLIED',
          errorMessage: null,
          applied: true,
        });
        replayed.push({
          logId: entry.logId,
          sourceNode: entry.sourceNode,
          targetNode: nodeId,
          sectionId: entry.sectionId,
          operation: entry.operation,
        });
      } catch (err) {
        const error = err.code || err.message;
        await db.updateRecoveryLogStatus(entry.sourceNode, entry.logId, {
          replicationStatus: 'FAILED',
          errorMessage: error,
          incrementAttempts: true,
        });
        failed.push({ logId: entry.logId, sectionId: entry.sectionId, error });
        halted = true;
      }
    });

    if (halted) break;
  }

  return { replayed, failed };
}

async function recoverNode(db = defaultNodes, nodeId) {
  assertNodeId(nodeId);

  db.setNodeDown(nodeId, false);
  db.setReplicationFailure(
    nodeId === 1
      ? { toCentral: false, crashBeforeCommit: false }
      : { toFragment: false, crashBeforeCommit: false },
  );

  const statuses = await db.pingAll();
  const target = statuses.find((n) => n.id === nodeId);
  if (!target || !target.online) {
    return {
      ok: false,
      statusCode: 503,
      recoveredNode: nodeId,
      error: `Node ${nodeId} is still unreachable (${target ? target.error : 'offline'}).`,
    };
  }

  const { byNode } = await readOnlineLogs(db, 500);
  const undoEntries = [];
  const redoEntries = [];

  for (const logs of byNode.values()) {
    undoEntries.push(...findUncommittedWrites(logs).entries);
    redoEntries.push(...findPendingWrites(logs, nodeId));
  }
  redoEntries.sort(compareLogAsc);

  const undone = await runUndoPass(db, undoEntries);
  const { replayed, failed } = await runRedoPass(db, nodeId, redoEntries);

  if (failed.length === 0) {
    await db.flushPendingReplication(nodeId, { force: true });
  }

  const replication = await dashboard.getReplication(db);
  const synced = replication.status === 'synced' && failed.length === 0;
  const checkpoint = synced ? await createCheckpoint(db) : null;

  return {
    ok: true,
    recoveredNode: nodeId,
    recoveredAt: new Date().toISOString(),
    undone,
    replayed,
    failed,
    checkpoint,
    replication,
    synced,
  };
}

module.exports = {
  getRecoveryState,
  listRecoveryLogs,
  createCheckpoint,
  recoverNode,
};
