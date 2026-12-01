const nodes = require('./nodes');
const dashboard = require('./dashboard');

const REQUIRED_STRINGS = ['course_title', 'section', 'room', 'schedule'];

function isNonNegInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function parseSection(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'invalid JSON' };
  }

  let enlisted = body.enlisted;
  if (enlisted === undefined || enlisted === null) {
    enlisted = 0;
  }

  if (!isNonNegInt(body.id) || !isNonNegInt(enlisted) || !isNonNegInt(body.capacity)) {
    return { error: 'id, enlisted, and capacity must be non-negative integers' };
  }

  if (enlisted > body.capacity) {
    return { error: 'enlisted cannot exceed capacity' };
  }

  for (const field of REQUIRED_STRINGS) {
    if (typeof body[field] !== 'string' || body[field].length === 0) {
      return { error: `${field} must be a non-empty string` };
    }
  }

  return {
    value: {
      id: body.id,
      course_title: body.course_title,
      section: body.section,
      room: body.room,
      schedule: body.schedule,
      enlisted,
      capacity: body.capacity,
    },
  };
}

function fragmentFor(section) {
  if (section.id < 1000) {
    return { id: 2, name: 'Node 2' };
  }
  return { id: 3, name: 'Node 3' };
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

async function getSections(req, res, next) {
  try {
    const db = getDb(req);
    const rows = await db.readSections(1);
    res.json(rows);
  } catch (err) {
    next(err);
  }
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

    try {
      await db.insertSection(1, section);
    } catch (err) {
      throw new Error(`node1 insert failed: ${err.message}`);
    }

    const fragment = fragmentFor(section);
    // shortcut: no rollback on Node 1 if the fragment write fails; add a compensating delete or 2PC when strict atomicity is needed
    try {
      await db.insertSection(fragment.id, section);
    } catch (err) {
      throw new Error(`${fragment.name} insert failed: ${err.message}`);
    }

    res.status(201).type('text/plain').send(`Inserted into Node 1 and ${fragment.name}\n`);
  } catch (err) {
    next(err);
  }
}

function methodNotAllowed(req, res) {
  res.status(405).type('text/plain').send('method not allowed');
}

async function getDashboard(req, res, next) {
  try {
    res.set('Cache-Control', 'no-store');
    const data = await dashboard.getDashboard();
    res.json(data);
  } catch (err) {
    next(err);
  }
}

// eslint-disable-next-line no-unused-vars
function handleApiError(err, req, res, next) {
  if (err.type === 'entity.parse.failed') {
    res.status(400).type('text/plain').send('invalid JSON');
    return;
  }
  console.error(err);
  res.status(500).type('text/plain').send(err.message);
}

// eslint-disable-next-line no-unused-vars
function handleDashboardError(err, req, res, next) {
  console.error(err);
  res.status(500).json({ error: 'The dashboard could not be built. Check the server log.' });
}

module.exports = {
  parseSection,
  fragmentFor,
  getHealth,
  getSections,
  createSection,
  methodNotAllowed,
  getDashboard,
  handleApiError,
  handleDashboardError,
};
