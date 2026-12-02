const nodes = require('./nodes');
const dashboard = require('./dashboard');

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
  if (parsed.error) {
    return parsed;
  }

  return {
    value: {
      id: body.id,
      ...parsed.value,
    },
  };
}

function fragmentForId(id) {
  const fragId = dashboard.fragmentIdFor(id);
  return { id: fragId, name: `Node ${fragId}` };
}

function getDb(req) {
  if (req.app && req.app.locals && req.app.locals.db) {
    return req.app.locals.db;
  }
  return nodes;
}

async function getHealth(req, res, next) {
  try {
    const db = getDb(req);
    const statuses = await db.pingAll();

    for (const node of statuses) {
      if (!node.online) {
        res.status(503).type('text/plain').send(`unhealthy: node${node.id} down: ${node.error}`);
        return;
      }
    }

    res.status(200).type('text/plain').send('healthy');
  } catch (err) {
    next(err);
  }
}

async function getReplication(req, res, next) {
  try {
    const db = getDb(req);
    res.set('Cache-Control', 'no-store');
    const report = await dashboard.getReplication(db);
    res.json(report);
  } catch (err) {
    next(err);
  }
}

async function getDashboard(req, res, next) {
  try {
    const db = getDb(req);
    res.set('Cache-Control', 'no-store');
    const data = await dashboard.getDashboard(db);
    res.json(data);
  } catch (err) {
    next(err);
  }
}

async function getSections(req, res, next) {
  try {
    const db = getDb(req);
    res.set('Cache-Control', 'no-store');
    const rows = await dashboard.getSectionsWithNodes(db);
    res.json(rows);
  } catch (err) {
    next(err);
  }
}

function formatWriteMessage(verb, targetNode, replication) {
  const prep = verb === 'Inserted' ? 'into' : verb === 'Deleted' ? 'from' : 'on';
  if (replication && replication.status === 'pending') {
    return `${verb} on Node 1; Node ${targetNode} offline (sync pending)\n`;
  }
  return `${verb} ${prep} Node 1 and Node ${targetNode}\n`;
}

async function createSection(req, res, next) {
  try {
    const parsed = parseSection(req.body);
    if (parsed.error) {
      res.status(400).type('text/plain').send(parsed.error);
      return;
    }

    const db = getDb(req);
    const section = parsed.value;
    let result;
    try {
      result = await db.createSection(section);
    } catch (err) {
      throw new Error(`node1 insert failed: ${err.message}`);
    }

    if (result.status === 'duplicate') {
      res.status(409).type('text/plain').send(`section id ${section.id} already exists`);
      return;
    }

    const targetNode = result.replication ? result.replication.targetNode : fragmentForId(section.id).id;
    res.status(201).type('text/plain').send(formatWriteMessage('Inserted', targetNode, result.replication));
  } catch (err) {
    next(err);
  }
}

async function updateSection(req, res, next) {
  try {
    const idResult = parseId(req.params.id);
    if (idResult.error) {
      res.status(400).type('text/plain').send(idResult.error);
      return;
    }

    const parsed = parseSectionUpdate(req.body);
    if (parsed.error) {
      res.status(400).type('text/plain').send(parsed.error);
      return;
    }

    const db = getDb(req);
    const id = idResult.value;
    const fields = parsed.value;
    let result;
    try {
      result = await db.updateSection(id, fields);
    } catch (err) {
      throw new Error(`node1 update failed: ${err.message}`);
    }

    if (result.status === 'not_found') {
      res.status(404).type('text/plain').send(`section ${id} not found`);
      return;
    }

    if (result.status === 'capacity_below_enlisted') {
      res
        .status(409)
        .type('text/plain')
        .send(`capacity (${result.capacity}) cannot be less than current enlisted count (${result.enlisted})`);
      return;
    }

    const targetNode = result.replication ? result.replication.targetNode : fragmentForId(id).id;
    res.status(200).type('text/plain').send(formatWriteMessage('Updated', targetNode, result.replication));
  } catch (err) {
    next(err);
  }
}

async function deleteSection(req, res, next) {
  try {
    const idResult = parseId(req.params.id);
    if (idResult.error) {
      res.status(400).type('text/plain').send(idResult.error);
      return;
    }

    const db = getDb(req);
    const id = idResult.value;
    let result;
    try {
      result = await db.deleteSection(id);
    } catch (err) {
      throw new Error(`node1 delete failed: ${err.message}`);
    }

    if (result.status === 'not_found') {
      res.status(404).type('text/plain').send(`section ${id} not found`);
      return;
    }

    const targetNode = result.replication ? result.replication.targetNode : fragmentForId(id).id;
    res.status(200).type('text/plain').send(formatWriteMessage('Deleted', targetNode, result.replication));
  } catch (err) {
    next(err);
  }
}

function adjustEnlistment(change) {
  return async (req, res) => {
    const id = parseId(req.params.id);
    if (id.error || id.value > 0xffffffff) {
      return res.status(400).json({ error: 'invalid section id' });
    }

    const body = req.body ?? {};
    const { isolationLevel = 'REPEATABLE READ' } = body;
    if (Array.isArray(body) || !nodes.ISOLATION_LEVELS.includes(isolationLevel)) {
      return res.status(400).json({
        error: 'invalid isolation level',
        supportedLevels: nodes.ISOLATION_LEVELS,
      });
    }

    try {
      const result = await getDb(req).adjustEnlistment(id.value, change, isolationLevel);
      const response = { ...result, id: id.value, nodeId: 1, isolationLevel };
      if (result.status === 'not_found') {
        return res.status(404).json({ ...response, error: 'section not found' });
      }
      if (result.status === 'full' || result.status === 'empty') {
        const error = result.status === 'full' ? 'section is full' : 'no students to withdraw';
        return res.status(409).json({ ...response, error });
      }
      return res.status(200).json(response);
    } catch (err) {
      if (err.code === 'ER_LOCK_DEADLOCK' || err.code === 'ER_LOCK_WAIT_TIMEOUT') {
        return res.status(503).json({ error: 'section is busy, try again' });
      }
      console.error(err);
      return res.status(500).json({ error: 'could not confirm the seat change, check the section count before retrying' });
    }
  };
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
  methodNotAllowed,
  handleError,
};
