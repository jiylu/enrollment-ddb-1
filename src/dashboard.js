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
  return (
    a.courseTitle.localeCompare(b.courseTitle, undefined, { sensitivity: 'base' }) ||
    a.section.localeCompare(b.section, undefined, { numeric: true, sensitivity: 'base' }) ||
    a.id - b.id
  );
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
  const online = new Set(nodes.filter((n) => n.online).map((n) => n.id));
  const failed = new Map();

  if (online.has(CENTRAL)) {
    try {
      const rows = await readSections(CENTRAL);
      return { rows, sourceNodes: [CENTRAL], complete: true, failed };
    } catch (err) {
      failed.set(CENTRAL, err.code || err.message);
    }
  }

  const reads = await Promise.all(
    FRAGMENTS.filter((id) => online.has(id)).map(async (id) => {
      try {
        return { id, rows: await readSections(id) };
      } catch (err) {
        failed.set(id, err.code || err.message);
        return null;
      }
    }),
  );
  const ok = reads.filter(Boolean);
  return {
    rows: ok.flatMap((r) => r.rows),
    sourceNodes: ok.map((r) => r.id),
    complete: ok.length === FRAGMENTS.length,
    failed,
  };
}

function overallStatus(nodes, { sourceNodes, complete }) {
  if (sourceNodes.length === 0) return 'down';
  if (!complete) return 'partial';
  if (nodes.every((n) => n.online)) return 'healthy';
  return 'degraded';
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

  const sections = result.rows.map(normalize).sort(compareSections);
  const summary = {
    totalSections: sections.length,
    totalEnlisted: sections.reduce((sum, s) => sum + s.enlisted, 0),
    totalAvailable: sections.reduce((sum, s) => sum + Math.max(s.capacity - s.enlisted, 0), 0),
  };

  return {
    checkedAt: new Date().toISOString(),
    overall: overallStatus(nodes, result),
    nodes,
    source: { nodes: result.sourceNodes, complete: result.complete },
    summary,
    sections,
  };
}

module.exports = { getDashboard };
