const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./server');
const nodes = require('./nodes');

function createFakeCluster() {
  const tables = new Map([
    [1, new Map()],
    [2, new Map()],
    [3, new Map()],
  ]);
  const online = new Map([
    [1, true],
    [2, true],
    [3, true],
  ]);

  function reset() {
    for (const table of tables.values()) {
      table.clear();
    }
    online.set(1, true);
    online.set(2, true);
    online.set(3, true);

    const rowA = {
      id: 101,
      course_title: 'STADVDB',
      section: 'S11',
      room: 'G301',
      schedule: 'MW 09:15-10:45',
      enlisted: 12,
      capacity: 40,
    };
    const rowB = {
      id: 1050,
      course_title: 'CSSWENG',
      section: 'S15',
      room: 'G302',
      schedule: 'TH 14:30-16:00',
      enlisted: 20,
      capacity: 35,
    };

    tables.get(1).set(rowA.id, { ...rowA });
    tables.get(2).set(rowA.id, { ...rowA });
    tables.get(1).set(rowB.id, { ...rowB });
    tables.get(3).set(rowB.id, { ...rowB });
  }

  reset();

  const db = {
    async pingAll() {
      const list = [];
      for (const id of [1, 2, 3]) {
        const up = online.get(id);
        list.push({
          id,
          name: `Node ${id}`,
          label: id === 1 ? 'Central' : `Fragment ${id}`,
          online: up,
          latencyMs: up ? 5 : null,
          error: up ? null : 'ECONNREFUSED',
        });
      }
      return list;
    },
    async readSections(nodeId) {
      if (!online.get(nodeId)) throw new Error('ECONNREFUSED');
      const rows = [];
      for (const row of tables.get(nodeId).values()) {
        rows.push({ ...row });
      }
      return rows;
    },
    async insertSection(nodeId, section) {
      if (!online.get(nodeId)) throw new Error('ECONNREFUSED');
      const table = tables.get(nodeId);
      if (table.has(section.id)) {
        const err = new Error('Duplicate entry');
        err.code = 'ER_DUP_ENTRY';
        throw err;
      }
      table.set(section.id, { ...section });
    },
    async updateSection(nodeId, id, fields) {
      if (!online.get(nodeId)) throw new Error('ECONNREFUSED');
      const table = tables.get(nodeId);
      if (!table.has(id)) return 0;
      table.set(id, { id, ...fields });
      return 1;
    },
    async deleteSection(nodeId, id) {
      if (!online.get(nodeId)) throw new Error('ECONNREFUSED');
      const table = tables.get(nodeId);
      if (!table.has(id)) return 0;
      table.delete(id);
      return 1;
    },
  };

  return { db, tables, online, reset };
}

function startTestServer(db) {
  return new Promise((resolve) => {
    const server = createApp(db).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

describe('Enrollment DDB API', () => {
  const cluster = createFakeCluster();
  let server;
  let base;

  before(async () => {
    ({ server, base } = await startTestServer(cluster.db));
  });

  beforeEach(() => {
    cluster.reset();
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await nodes.closeAll();
  });

  it('GET /health returns 200 when healthy and 503 when a node is down', async () => {
    const ok = await fetch(`${base}/health`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'healthy');
    assert.equal(ok.headers.get('access-control-allow-origin'), '*');

    cluster.online.set(2, false);
    const fail = await fetch(`${base}/health`);
    assert.equal(fail.status, 503);
    assert.equal(await fail.text(), 'unhealthy: node2 down: ECONNREFUSED');
  });

  it('GET /sections returns all sections with stored_on nodes and fails over when Node 1 is down', async () => {
    const res = await fetch(`${base}/sections`);
    assert.equal(res.status, 200);
    const list = await res.json();
    assert.equal(list.length, 2);
    assert.deepEqual(list[0].stored_on, [1, 2]);
    assert.deepEqual(list[1].stored_on, [1, 3]);

    cluster.online.set(1, false);
    const failover = await fetch(`${base}/sections`);
    assert.equal(failover.status, 200);
    const fromFragments = await failover.json();
    assert.equal(fromFragments.length, 2);
    assert.deepEqual(fromFragments[0].stored_on, [2]);
    assert.deepEqual(fromFragments[1].stored_on, [3]);
  });

  it('POST /sections adds sections to Node 1 + target fragment and enforces validation', async () => {
    const bodyA = {
      id: 500,
      course_title: 'CSARCH2',
      section: 'S12',
      room: 'G204',
      schedule: 'TH 11:00-12:30',
      enlisted: 5,
      capacity: 30,
    };
    const resA = await fetch(`${base}/sections`, { method: 'POST', body: JSON.stringify(bodyA) });
    assert.equal(resA.status, 201);
    assert.equal(await resA.text(), 'Inserted into Node 1 and Node 2\n');
    assert.equal(cluster.tables.get(1).has(500), true);
    assert.equal(cluster.tables.get(2).has(500), true);
    assert.equal(cluster.tables.get(3).has(500), false);

    const dup = await fetch(`${base}/sections`, { method: 'POST', body: JSON.stringify(bodyA) });
    assert.equal(dup.status, 409);

    const bodyB = {
      id: 1000,
      course_title: 'CSNETWK',
      section: 'S14',
      room: 'G303',
      schedule: 'MW 13:00-14:30',
      capacity: 35,
    };
    const resB = await fetch(`${base}/sections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyB),
    });
    assert.equal(resB.status, 201);
    assert.equal(await resB.text(), 'Inserted into Node 1 and Node 3\n');
    assert.equal(cluster.tables.get(1).get(1000).enlisted, 0);
    assert.equal(cluster.tables.get(3).has(1000), true);

    const over = await fetch(`${base}/sections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...bodyA, id: 777, enlisted: 41, capacity: 40 }),
    });
    assert.equal(over.status, 400);
    assert.equal(await over.text(), 'enlisted cannot exceed capacity');

    const badJson = await fetch(`${base}/sections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    assert.equal(badJson.status, 400);
    assert.equal(await badJson.text(), 'invalid JSON');
  });

  it('PUT /sections/:id updates Node 1 + target fragment and handles 404/400', async () => {
    const updateBody = {
      course_title: 'STADVDB Advanced',
      section: 'S11',
      room: 'G401',
      schedule: 'MW 11:00-12:30',
      enlisted: 18,
      capacity: 40,
    };

    const ok = await fetch(`${base}/sections/101`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updateBody),
    });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'Updated on Node 1 and Node 2\n');
    assert.equal(cluster.tables.get(1).get(101).room, 'G401');
    assert.equal(cluster.tables.get(2).get(101).room, 'G401');

    const missing = await fetch(`${base}/sections/9999`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updateBody),
    });
    assert.equal(missing.status, 404);

    const badId = await fetch(`${base}/sections/abc`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updateBody),
    });
    assert.equal(badId.status, 400);
  });

  it('DELETE /sections/:id removes from Node 1 + target fragment and handles 404/405', async () => {
    const ok = await fetch(`${base}/sections/1050`, { method: 'DELETE' });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'Deleted from Node 1 and Node 3\n');
    assert.equal(cluster.tables.get(1).has(1050), false);
    assert.equal(cluster.tables.get(3).has(1050), false);

    const missing = await fetch(`${base}/sections/1050`, { method: 'DELETE' });
    assert.equal(missing.status, 404);

    const notAllowed = await fetch(`${base}/sections`, { method: 'DELETE' });
    assert.equal(notAllowed.status, 405);
  });

  it('GET /replication and GET /dashboard report synced, out_of_sync, and partial replication', async () => {
    const syncedRes = await fetch(`${base}/replication`);
    assert.equal(syncedRes.status, 200);
    const synced = await syncedRes.json();
    assert.equal(synced.status, 'synced');
    assert.equal(synced.pairs[0].status, 'synced');
    assert.equal(synced.pairs[1].status, 'synced');

    // Introduce drift: modify room on Node 2 and delete row 1050 from Node 3 only.
    cluster.tables.get(2).get(101).room = 'DRIFT';
    cluster.tables.get(3).delete(1050);

    const driftRes = await fetch(`${base}/dashboard`);
    assert.equal(driftRes.status, 200);
    const drift = await driftRes.json();
    assert.equal(drift.replication.status, 'out_of_sync');
    assert.equal(drift.replication.pairs[0].mismatched, 1);
    assert.equal(drift.replication.pairs[1].missingOnFragment, 1);

    let sec1050 = null;
    for (const s of drift.sections) {
      if (s.id === 1050) sec1050 = s;
    }
    assert.deepEqual(sec1050.storedOn, [1]);
    assert.deepEqual(sec1050.expectedNodes, [1, 3]);

    // Node 3 offline while Node 1 & Node 2 are synced -> partial replication.
    cluster.reset();
    cluster.online.set(3, false);
    const partialRes = await fetch(`${base}/replication`);
    const partial = await partialRes.json();
    assert.equal(partial.status, 'partial');
    assert.equal(partial.pairs[0].status, 'synced');
    assert.equal(partial.pairs[1].status, 'unavailable');
  });
});
