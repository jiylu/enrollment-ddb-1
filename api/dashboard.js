const config = require('./config');
const defaultNodes = require('./nodes');

const CENTRAL = 1;
const FRAGMENT_A = 2;
const FRAGMENT_B = 3;
const FRAGMENTS = [FRAGMENT_A, FRAGMENT_B];
const FRAGMENT_BOUNDARY = config.fragmentBoundary;

function fragmentIdFor(id) {
  return config.fragmentIdFor(id);
}

function rowsEqual(a, b) {
  return (
    a.course_title === b.course_title &&
    a.section === b.section &&
    a.room === b.room &&
    a.schedule === b.schedule &&
    Number(a.enlisted) === Number(b.enlisted) &&
    Number(a.capacity) === Number(b.capacity)
  );
}

function normalize(row, storedOn, expectedNodes) {
  return {
    id: row.id,
    courseTitle: row.course_title,
    section: row.section,
    room: row.room,
    time: row.schedule,
    enlisted: Number(row.enlisted),
    capacity: Number(row.capacity),
    storedOn,
    expectedNodes,
  };
}

function compareSections(a, b) {
  const titleDiff = a.courseTitle.localeCompare(b.courseTitle, undefined, { sensitivity: 'base' });
  if (titleDiff !== 0) {
    return titleDiff;
  }

  const sectionDiff = a.section.localeCompare(b.section, undefined, { numeric: true, sensitivity: 'base' });
  if (sectionDiff !== 0) {
    return sectionDiff;
  }

  return a.id - b.id;
}

/*
 * Ping all nodes and read rows from every online node in parallel.
 * If a node passes ping but fails read, mark it offline.
 */
async function readAllOnlineNodes(db) {
  const nodes = await db.pingAll();
  const centralNode = nodes.find((n) => n.id === CENTRAL);
  const simState =
    typeof db.getSimulationState === 'function' ? db.getSimulationState() : null;
  const autoSyncPaused = Boolean(simState && simState.pauseAutoSync);
  const blockToFragment = Boolean(simState && simState.failReplication && simState.failReplication.toFragment);
  const blockToCentral = Boolean(simState && simState.failReplication && simState.failReplication.toCentral);

  let pendingCounts = null;
  const anyOnline = nodes.some((n) => n.online);

  if (anyOnline && typeof db.getPendingSyncCounts === 'function') {
    pendingCounts = await db.getPendingSyncCounts();
    if (pendingCounts && !autoSyncPaused && typeof db.flushPendingReplication === 'function') {
      let flushedAny = false;
      if (centralNode && centralNode.online && !blockToFragment) {
        for (const fragId of FRAGMENTS) {
          const fragNode = nodes.find((n) => n.id === fragId);
          const countForFrag =
            pendingCounts.byTarget ? pendingCounts.byTarget[fragId] || 0 : pendingCounts[fragId] || 0;
          if (fragNode && fragNode.online && countForFrag > 0) {
            await db.flushPendingReplication(fragId);
            flushedAny = true;
          }
        }
      }
      if (centralNode && centralNode.online && !blockToCentral) {
        const countForCentral =
          pendingCounts.byTarget ? pendingCounts.byTarget[CENTRAL] || 0 : pendingCounts[CENTRAL] || 0;
        if (countForCentral > 0) {
          await db.flushPendingReplication(CENTRAL);
          flushedAny = true;
        }
      }
      if (flushedAny) {
        pendingCounts = await db.getPendingSyncCounts();
      }
    }
  }

  const onlineNodes = [];
  const pendingReads = [];

  for (const node of nodes) {
    node.rowCount = null;
    if (node.online) {
      onlineNodes.push(node);
      pendingReads.push(db.readSections(node.id));
    }
  }

  const settled = await Promise.allSettled(pendingReads);
  const rowsByNode = new Map();
  const mapByNode = new Map();

  for (let i = 0; i < settled.length; i += 1) {
    const node = onlineNodes[i];
    const outcome = settled[i];

    if (outcome.status === 'fulfilled') {
      const rows = outcome.value;
      node.rowCount = rows.length;
      rowsByNode.set(node.id, rows);

      const byId = new Map();
      for (const row of rows) {
        byId.set(row.id, row);
      }
      mapByNode.set(node.id, byId);
    } else {
      const err = outcome.reason;
      node.online = false;
      node.latencyMs = null;
      node.rowCount = null;
      node.error = err.code || err.message;
    }
  }

  return { nodes, rowsByNode, mapByNode, pendingCounts };
}

function pickPrimaryRows(rowsByNode) {
  if (rowsByNode.has(CENTRAL)) {
    return {
      rows: rowsByNode.get(CENTRAL),
      sourceNodes: [CENTRAL],
      complete: true,
    };
  }

  const rows = [];
  const sourceNodes = [];
  for (const id of FRAGMENTS) {
    if (rowsByNode.has(id)) {
      sourceNodes.push(id);
      for (const row of rowsByNode.get(id)) {
        rows.push(row);
      }
    }
  }

  return {
    rows,
    sourceNodes,
    complete: sourceNodes.length === FRAGMENTS.length,
  };
}

function findStoredNodes(sectionId, mapByNode) {
  const storedOn = [];
  const nodeIds = [CENTRAL, FRAGMENT_A, FRAGMENT_B];
  for (const nodeId of nodeIds) {
    const table = mapByNode.get(nodeId);
    if (table && table.has(sectionId)) {
      storedOn.push(nodeId);
    }
  }
  return storedOn;
}

function checkFragmentReplication(fragmentId, ruleLabel, nodes, mapByNode, pendingCounts) {
  const centralMap = mapByNode.get(CENTRAL);
  const fragmentMap = mapByNode.get(fragmentId);

  const pair = {
    centralNode: CENTRAL,
    fragmentNode: fragmentId,
    label: `Node ${CENTRAL} ↔ Node ${fragmentId}`,
    rule: ruleLabel,
    status: 'unavailable',
    centralCount: 0,
    fragmentCount: 0,
    missingOnFragment: 0,
    missingOnCentral: 0,
    mismatched: 0,
    pendingCount: pendingCounts ? pendingCounts[fragmentId] || 0 : 0,
    reason: null,
  };

  if (!centralMap || !fragmentMap) {
    const offlineNames = [];
    for (const node of nodes) {
      if ((node.id === CENTRAL || node.id === fragmentId) && !node.online) {
        offlineNames.push(node.name);
      }
    }
    pair.reason = `${offlineNames.join(' and ')} offline`;
    return pair;
  }

  const expectedCentral = new Map();
  for (const row of centralMap.values()) {
    if (fragmentIdFor(row.id) === fragmentId) {
      expectedCentral.set(row.id, row);
    }
  }

  pair.centralCount = expectedCentral.size;
  pair.fragmentCount = fragmentMap.size;

  for (const [id, centralRow] of expectedCentral.entries()) {
    const fragmentRow = fragmentMap.get(id);
    if (!fragmentRow) {
      pair.missingOnFragment += 1;
    } else if (!rowsEqual(centralRow, fragmentRow)) {
      pair.mismatched += 1;
    }
  }

  for (const id of fragmentMap.keys()) {
    if (!expectedCentral.has(id)) {
      pair.missingOnCentral += 1;
    }
  }

  if (pair.missingOnFragment === 0 && pair.missingOnCentral === 0 && pair.mismatched === 0) {
    pair.status = 'synced';
  } else {
    pair.status = 'out_of_sync';
  }

  return pair;
}

function buildReplicationStatus(nodes, mapByNode, pendingCounts) {
  const pairs = [
    checkFragmentReplication(FRAGMENT_A, `id < ${FRAGMENT_BOUNDARY}`, nodes, mapByNode, pendingCounts),
    checkFragmentReplication(FRAGMENT_B, `id >= ${FRAGMENT_BOUNDARY}`, nodes, mapByNode, pendingCounts),
  ];

  let syncedCount = 0;
  let outOfSyncCount = 0;
  for (const pair of pairs) {
    if (pair.status === 'synced') syncedCount += 1;
    if (pair.status === 'out_of_sync') outOfSyncCount += 1;
  }

  let status = 'unavailable';
  if (outOfSyncCount > 0) {
    status = 'out_of_sync';
  } else if (syncedCount === pairs.length) {
    status = 'synced';
  } else if (syncedCount > 0) {
    status = 'partial';
  }

  return { status, pairs };
}

function overallStatus(nodes, result) {
  if (result.sourceNodes.length === 0) return 'down';
  if (!result.complete) return 'partial';

  for (const node of nodes) {
    if (!node.online) return 'degraded';
  }
  return 'healthy';
}

async function getDashboard(db) {
  const activeDb = db || defaultNodes;
  const { nodes, rowsByNode, mapByNode, pendingCounts } = await readAllOnlineNodes(activeDb);
  const result = pickPrimaryRows(rowsByNode);
  const replication = buildReplicationStatus(nodes, mapByNode, pendingCounts);

  const sections = [];
  let totalEnlisted = 0;
  let totalAvailable = 0;

  for (const row of result.rows) {
    const storedOn = findStoredNodes(row.id, mapByNode);
    const expectedNodes = [CENTRAL, fragmentIdFor(row.id)];
    const section = normalize(row, storedOn, expectedNodes);
    sections.push(section);

    totalEnlisted += section.enlisted;
    if (section.capacity > section.enlisted) {
      totalAvailable += section.capacity - section.enlisted;
    }
  }

  sections.sort(compareSections);

  return {
    checkedAt: new Date().toISOString(),
    overall: overallStatus(nodes, result),
    nodes,
    replication,
    source: { nodes: result.sourceNodes, complete: result.complete },
    summary: {
      totalSections: sections.length,
      totalEnlisted,
      totalAvailable,
    },
    sections,
  };
}

async function getReplication(db) {
  const activeDb = db || defaultNodes;
  const { nodes, mapByNode, pendingCounts } = await readAllOnlineNodes(activeDb);
  const replication = buildReplicationStatus(nodes, mapByNode, pendingCounts);

  return {
    checkedAt: new Date().toISOString(),
    status: replication.status,
    nodes,
    pairs: replication.pairs,
  };
}

async function getSectionsWithNodes(db) {
  const activeDb = db || defaultNodes;
  const { rowsByNode, mapByNode } = await readAllOnlineNodes(activeDb);
  const result = pickPrimaryRows(rowsByNode);

  if (result.sourceNodes.length === 0) {
    throw new Error('all nodes unavailable');
  }

  const list = [];
  for (const row of result.rows) {
    list.push({
      id: row.id,
      course_title: row.course_title,
      section: row.section,
      room: row.room,
      schedule: row.schedule,
      enlisted: Number(row.enlisted),
      capacity: Number(row.capacity),
      stored_on: findStoredNodes(row.id, mapByNode),
    });
  }
  return list;
}

module.exports = {
  FRAGMENT_BOUNDARY,
  fragmentIdFor,
  getDashboard,
  getReplication,
  getSectionsWithNodes,
};
