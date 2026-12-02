const nodes = require('./nodes');
const dashboard = require('./dashboard');
const recovery = require('./recovery');

const REQUIRED_STRINGS = ['course_title', 'section', 'room', 'schedule'];

function isNonNegInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function parseId(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return { error: 'invalid section id' };
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) {
    return { error: 'invalid section id' };
  }
  return { value: id };
}

function parseNodeId(raw) {
  if (typeof raw !== 'string' || !/^[123]$/.test(raw)) {
    return { error: 'invalid node id (must be 1, 2, or 3)' };
  }
  return { value: Number(raw) };
}

function parseOriginNode(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === 'auto') {
    return { value: null };
  }
  const n = Number(raw);
  if (n === 1 || n === 2 || n === 3) {
    return { value: n };
  }
  return { error: 'originNode must be 1, 2, 3, or "auto"' };
}

function parseSectionFields(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'invalid JSON' };
  }

  let enlisted = body.enlisted;
  if (enlisted === undefined || enlisted === null) {
    enlisted = 0;
  }

  if (!isNonNegInt(enlisted) || !isNonNegInt(body.capacity)) {
    return { error: 'enlisted and capacity must be non-negative integers' };
  }

  if (enlisted > body.capacity) {
    return { error: 'enlisted cannot exceed capacity' };
  }

  for (const field of REQUIRED_STRINGS) {
    if (typeof body[field] !== 'string' || body[field].trim().length === 0) {
      return { error: `${field} must be a non-empty string` };
    }
  }

  return {
    value: {
      course_title: body.course_title.trim(),
      section: body.section.trim(),
      room: body.room.trim(),
      schedule: body.schedule.trim(),
      enlisted,
      capacity: body.capacity,
    },
  };
}

function parseSectionUpdate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'invalid JSON' };
  }

  if (body.enlisted !== undefined) {
    return { error: 'enlisted cannot be modified via PUT /sections/:id; use enlist or withdraw' };
  }

  if (!isNonNegInt(body.capacity)) {
    return { error: 'capacity must be a non-negative integer' };
  }

  for (const field of REQUIRED_STRINGS) {
    if (typeof body[field] !== 'string' || body[field].trim().length === 0) {
      return { error: `${field} must be a non-empty string` };
    }
  }

  return {
    value: {
      course_title: body.course_title.trim(),
      section: body.section.trim(),
      room: body.room.trim(),
      schedule: body.schedule.trim(),
      capacity: body.capacity,
    },
  };
}

function parseSection(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'invalid JSON' };
  }

  if (!isNonNegInt(body.id)) {
    return { error: 'id, enlisted, and capacity must be non-negative integers' };
  }

  const parsed = parseSectionFields(body);
  if (parsed.error) return parsed;

  return { value: { id: body.id, ...parsed.value } };
}

function fragmentForId(id) {
  const fragId = dashboard.fragmentIdFor(id);
  return { id: fragId, name: `Node ${fragId}` };
}

function getDb(req) {
  return req.app?.locals?.db || nodes;
}

function formatWriteMessage(verb, sourceNode, targetNode, replication) {
  const src = sourceNode || 1;
  const prep = verb === 'Inserted' ? 'into' : verb === 'Deleted' ? 'from' : 'on';
  if (replication && replication.status === 'pending') {
    const reason =
      replication.error === 'SIMULATED_REPLICATION_FAILURE'
        ? `replication to Node ${targetNode} failed (sync pending)`
        : `Node ${targetNode} offline (sync pending)`;
    return `${verb} on Node ${src}; ${reason}\n`;
  }
  return `${verb} ${prep} Node ${src} and Node ${targetNode}\n`;
}

function sendWriteResult(res, statusCode, verb, sectionId, result) {
  const sourceNode = result.sourceNode || 1;
  const targetNode = result.replication
    ? result.replication.targetNode
    : sourceNode === 1
      ? fragmentForId(sectionId).id
      : 1;
  res.status(statusCode).type('text/plain').send(formatWriteMessage(verb, sourceNode, targetNode, result.replication));
}

function handleWriteError(err, res, next, label) {
  if (err.statusCode === 400) {
    res.status(400).type('text/plain').send(err.message);
    return;
  }
  if (err.code === 'SIMULATED_CRASH_BEFORE_COMMIT') {
    res.status(503).type('text/plain').send(err.message);
    return;
  }
  next(new Error(`${label}: ${err.message}`));
}

async function getHealth(req, res, next) {
  try {
    const statuses = await getDb(req).pingAll();
    const offline = statuses.find((node) => !node.online);
    if (offline) {
      res.status(503).type('text/plain').send(`unhealthy: node${offline.id} down: ${offline.error}`);
      return;
    }
    res.status(200).type('text/plain').send('healthy');
  } catch (err) {
    next(err);
  }
}

async function getReplication(req, res, next) {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await dashboard.getReplication(getDb(req)));
  } catch (err) {
    next(err);
  }
}

async function getDashboard(req, res, next) {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await dashboard.getDashboard(getDb(req)));
  } catch (err) {
    next(err);
  }
}

async function getSections(req, res, next) {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await dashboard.getSectionsWithNodes(getDb(req)));
  } catch (err) {
    next(err);
  }
}

async function createSection(req, res, next) {
  const parsed = parseSection(req.body);
  if (parsed.error) return res.status(400).type('text/plain').send(parsed.error);

  const origin = parseOriginNode(req.body.originNode);
  if (origin.error) return res.status(400).type('text/plain').send(origin.error);

  try {
    const db = getDb(req);
    const section = parsed.value;
    const result =
      origin.value !== null
        ? await db.createSection(section, { originNode: origin.value })
        : await db.createSection(section);

    if (result.status === 'duplicate') {
      return res.status(409).type('text/plain').send(`section id ${section.id} already exists`);
    }
    return sendWriteResult(res, 201, 'Inserted', section.id, result);
  } catch (err) {
    return handleWriteError(err, res, next, 'node1 insert failed');
  }
}

async function updateSection(req, res, next) {
  const idResult = parseId(req.params.id);
  if (idResult.error) return res.status(400).type('text/plain').send(idResult.error);

  const parsed = parseSectionUpdate(req.body);
  if (parsed.error) return res.status(400).type('text/plain').send(parsed.error);

  const origin = parseOriginNode(req.body.originNode);
  if (origin.error) return res.status(400).type('text/plain').send(origin.error);

  try {
    const db = getDb(req);
    const id = idResult.value;
    const result =
      origin.value !== null
        ? await db.updateSection(id, parsed.value, { originNode: origin.value })
        : await db.updateSection(id, parsed.value);

    if (result.status === 'not_found') {
      return res.status(404).type('text/plain').send(`section ${id} not found`);
    }
    if (result.status === 'capacity_below_enlisted') {
      return res
        .status(409)
        .type('text/plain')
        .send(`capacity (${result.capacity}) cannot be less than current enlisted count (${result.enlisted})`);
    }
    return sendWriteResult(res, 200, 'Updated', id, result);
  } catch (err) {
    return handleWriteError(err, res, next, 'node1 update failed');
  }
}

async function deleteSection(req, res, next) {
  const idResult = parseId(req.params.id);
  if (idResult.error) return res.status(400).type('text/plain').send(idResult.error);

  const origin = parseOriginNode(req.query.originNode || req.body?.originNode);
  if (origin.error) return res.status(400).type('text/plain').send(origin.error);

  try {
    const db = getDb(req);
    const id = idResult.value;
    const result =
      origin.value !== null
        ? await db.deleteSection(id, { originNode: origin.value })
        : await db.deleteSection(id);

    if (result.status === 'not_found') {
      return res.status(404).type('text/plain').send(`section ${id} not found`);
    }
    return sendWriteResult(res, 200, 'Deleted', id, result);
  } catch (err) {
    return handleWriteError(err, res, next, 'node1 delete failed');
  }
}

function adjustEnlistment(change) {
  return async (req, res) => {
    const id = parseId(req.params.id);
    if (id.error || id.value > 0xffffffff) {
      return res.status(400).json({ error: 'invalid section id' });
    }

    const body = req.body ?? {};
    const { isolationLevel = 'REPEATABLE READ', originNode } = body;
    if (Array.isArray(body) || !nodes.ISOLATION_LEVELS.includes(isolationLevel)) {
      return res.status(400).json({
        error: 'invalid isolation level',
        supportedLevels: nodes.ISOLATION_LEVELS,
      });
    }

    const origin = parseOriginNode(originNode);
    if (origin.error) return res.status(400).json({ error: origin.error });

    try {
      const db = getDb(req);
      const result =
        origin.value !== null
          ? await db.adjustEnlistment(id.value, change, isolationLevel, { originNode: origin.value })
          : await db.adjustEnlistment(id.value, change, isolationLevel);
      const response = { ...result, id: id.value, nodeId: result.sourceNode || 1, isolationLevel };
      if (result.status === 'not_found') {
        return res.status(404).json({ ...response, error: 'section not found' });
      }
      if (result.status === 'full' || result.status === 'empty') {
        const error = result.status === 'full' ? 'section is full' : 'no students to withdraw';
        return res.status(409).json({ ...response, error });
      }
      return res.status(200).json(response);
    } catch (err) {
      if (err.statusCode === 400) return res.status(400).json({ error: err.message });
      if (err.code === 'SIMULATED_CRASH_BEFORE_COMMIT') {
        return res.status(503).json({ error: err.message, code: err.code });
      }
      if (err.code === 'ER_LOCK_DEADLOCK' || err.code === 'ER_LOCK_WAIT_TIMEOUT') {
        return res.status(503).json({ error: 'section is busy, try again' });
      }
      console.error(err);
      return res
        .status(500)
        .json({ error: 'could not confirm the seat change, check the section count before retrying' });
    }
  };
}

async function getRecoveryState(req, res, next) {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await recovery.getRecoveryState(getDb(req)));
  } catch (err) {
    next(err);
  }
}

async function getRecoveryLogs(req, res, next) {
  try {
    res.set('Cache-Control', 'no-store');
    const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
    const targetNode = req.query.targetNode ? Number(req.query.targetNode) : null;
    const limit = req.query.limit ? Number(req.query.limit) : 200;
    res.json(await recovery.listRecoveryLogs(getDb(req), { filter, targetNode, limit }));
  } catch (err) {
    next(err);
  }
}

async function failNode(req, res, next) {
  const nodeResult = parseNodeId(req.params.id);
  if (nodeResult.error) return res.status(400).json({ error: nodeResult.error });

  const db = getDb(req);
  if (typeof db.setNodeDown !== 'function') {
    return res.status(501).json({ error: 'node failure simulation not supported by current db driver' });
  }

  try {
    const simulation = db.setNodeDown(nodeResult.value, true);
    return res.json({ nodeId: nodeResult.value, status: 'simulated_down', simulation });
  } catch (err) {
    return next(err);
  }
}

async function recoverNodeHandler(req, res, next) {
  const nodeResult = parseNodeId(req.params.id);
  if (nodeResult.error) return res.status(400).json({ error: nodeResult.error });

  try {
    const report = await recovery.recoverNode(getDb(req), nodeResult.value);
    return res.status(report.ok ? 200 : report.statusCode || 503).json(report);
  } catch (err) {
    return next(err);
  }
}

async function setReplicationFailureHandler(req, res, next) {
  const body = req.body ?? {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'invalid JSON' });
  }

  const db = getDb(req);
  if (typeof db.setReplicationFailure !== 'function') {
    return res.status(501).json({ error: 'replication failure simulation not supported by current db driver' });
  }

  try {
    const simulation = db.setReplicationFailure({
      toCentral: body.toCentral,
      toFragment: body.toFragment,
      crashBeforeCommit: body.crashBeforeCommit,
      pauseAutoSync: body.pauseAutoSync,
    });
    return res.json({ simulation });
  } catch (err) {
    return next(err);
  }
}

async function createCheckpointHandler(req, res, next) {
  try {
    res.status(201).json(await recovery.createCheckpoint(getDb(req)));
  } catch (err) {
    next(err);
  }
}

function methodNotAllowed(req, res) {
  res.status(405).type('text/plain').send('method not allowed');
}

// eslint-disable-next-line no-unused-vars
function handleError(err, req, res, next) {
  if (err.type === 'entity.parse.failed') {
    res.status(400).type('text/plain').send('invalid JSON');
    return;
  }
  console.error(err);
  res.status(500).type('text/plain').send(err.message);
}

module.exports = {
  parseId,
  parseNodeId,
  parseOriginNode,
  parseSection,
  parseSectionFields,
  parseSectionUpdate,
  fragmentForId,
  getHealth,
  getReplication,
  getDashboard,
  getSections,
  createSection,
  updateSection,
  deleteSection,
  adjustEnlistment,
  getRecoveryState,
  getRecoveryLogs,
  failNode,
  recoverNodeHandler,
  setReplicationFailureHandler,
  createCheckpointHandler,
  methodNotAllowed,
  handleError,
};
