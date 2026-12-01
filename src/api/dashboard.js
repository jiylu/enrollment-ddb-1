const { pingAll, readSections } = require('./nodes');

const CENTRAL = 1;
const FRAGMENTS = [2, 3];

function normalize(row) {
  return {
    id: row.id,
    courseTitle: row.course_title,
    section: row.section,
    room: row.room,
    time: row.schedule,
    enlisted: Number(row.enlisted),
    capacity: Number(row.capacity),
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
 * Read path:
 *   1. Node 1 holds every row, so read it when it is up.
 *   2. Otherwise Node 2 + Node 3 together equal Node 1 (non-overlapping
 *      fragments), so read both and combine them.
 *   3. If only one fragment answers, return it but flag the data as incomplete.
 * A node that passes the health check but fails the read is treated as offline.
 */
async function loadSections(nodes) {
  const online = new Set();
  for (const node of nodes) {
    if (node.online) {
      online.add(node.id);
    }
  }

  const failed = new Map();

  if (online.has(CENTRAL)) {
    try {
      const rows = await readSections(CENTRAL);
      return { rows, sourceNodes: [CENTRAL], complete: true, failed };
    } catch (err) {
      failed.set(CENTRAL, err.code || err.message);
    }
  }

  const fragmentIds = [];
  const pendingReads = [];
  for (const id of FRAGMENTS) {
    if (online.has(id)) {
      fragmentIds.push(id);
      pendingReads.push(readSections(id));
    }
  }

  const settled = await Promise.allSettled(pendingReads);
  const rows = [];
  const sourceNodes = [];

  for (let i = 0; i < settled.length; i += 1) {
    const id = fragmentIds[i];
    const outcome = settled[i];

    if (outcome.status === 'fulfilled') {
      sourceNodes.push(id);
      for (const row of outcome.value) {
        rows.push(row);
      }
    } else {
      const err = outcome.reason;
      failed.set(id, err.code || err.message);
    }
  }

  return {
    rows,
    sourceNodes,
    complete: sourceNodes.length === FRAGMENTS.length,
    failed,
  };
}

function overallStatus(nodes, result) {
  if (result.sourceNodes.length === 0) return 'down';
  if (!result.complete) return 'partial';

  for (const node of nodes) {
    if (!node.online) return 'degraded';
  }
  return 'healthy';
}

async function getDashboard() {
  const nodes = await pingAll();
  const result = await loadSections(nodes);

  // A node that failed during the read is reported as offline.
  for (const node of nodes) {
    if (result.failed.has(node.id)) {
      node.online = false;
      node.latencyMs = null;
      node.error = result.failed.get(node.id);
    }
  }

  const sections = [];
  let totalEnlisted = 0;
  let totalAvailable = 0;

  for (const row of result.rows) {
    const section = normalize(row);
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
    source: { nodes: result.sourceNodes, complete: result.complete },
    summary: {
      totalSections: sections.length,
      totalEnlisted,
      totalAvailable,
    },
    sections,
  };
}

module.exports = { getDashboard };
