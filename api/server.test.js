const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./server');
const config = require('./config');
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
  let outbox = [];
  let nextSeq = 1;

  function reset() {
    for (const table of tables.values()) {
      table.clear();
    }
    online.set(1, true);
    online.set(2, true);
    online.set(3, true);
    outbox = [];
    nextSeq = 1;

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

  function enqueue(sectionId, targetNode, op, row = null) {
    outbox.push({
      seq: nextSeq++,
      section_id: sectionId,
      target_node: targetNode,
      op,
      row: row ? { ...row } : null,
    });
  }

  async function flushSection(sectionId) {
    const defaultTarget = config.fragmentIdFor(sectionId);
    const matching = outbox.filter((entry) => entry.section_id === sectionId);
    if (matching.length === 0) {
      return { targetNode: defaultTarget, status: 'synced', error: null };
    }

    const latest = matching[matching.length - 1];
    if (!online.get(latest.target_node)) {
      return { targetNode: latest.target_node, status: 'pending', error: 'ECONNREFUSED' };
    }

    const fragTable = tables.get(latest.target_node);
    if (latest.op === 'delete') {
      fragTable.delete(sectionId);
    } else {
      fragTable.set(sectionId, { id: sectionId, ...latest.row });
    }

    outbox = outbox.filter((entry) => !(entry.section_id === sectionId && entry.seq <= latest.seq));
    return { targetNode: latest.target_node, status: 'synced', error: null };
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
    async createSection(section) {
      if (!online.get(1)) throw new Error('ECONNREFUSED');
      const central = tables.get(1);
      if (central.has(section.id)) {
        return { status: 'duplicate' };
      }
      central.set(section.id, { ...section });
      const targetNode = config.fragmentIdFor(section.id);
      enqueue(section.id, targetNode, 'upsert', section);
      const replication = await flushSection(section.id);
      return { status: 'created', section: { ...section }, replication };
    },
    async updateSection(id, fields) {
      if (!online.get(1)) throw new Error('ECONNREFUSED');
      const central = tables.get(1);
      const existing = central.get(id);
      if (!existing) {
        return { status: 'not_found' };
      }
      if (fields.capacity < existing.enlisted) {
        return {
          status: 'capacity_below_enlisted',
          enlisted: existing.enlisted,
          capacity: fields.capacity,
        };
      }
      const updated = {
        id,
        course_title: fields.course_title,
        section: fields.section,
        room: fields.room,
        schedule: fields.schedule,
        enlisted: existing.enlisted,
        capacity: fields.capacity,
      };
      central.set(id, updated);
      const targetNode = config.fragmentIdFor(id);
      enqueue(id, targetNode, 'upsert', updated);
      const replication = await flushSection(id);
      return { status: 'updated', section: { ...updated }, replication };
    },
    async deleteSection(id) {
      if (!online.get(1)) throw new Error('ECONNREFUSED');
      const central = tables.get(1);
      if (!central.has(id)) {
        return { status: 'not_found' };
      }
      central.delete(id);
      const targetNode = config.fragmentIdFor(id);
      enqueue(id, targetNode, 'delete');
      const replication = await flushSection(id);
      return { status: 'deleted', replication };
    },
    async adjustEnlistment(id, change, isolationLevel) {
      if (!nodes.ISOLATION_LEVELS.includes(isolationLevel)) {
        throw new RangeError('Unsupported transaction isolation level');
      }
      if (!online.get(1)) throw new Error('ECONNREFUSED');
      const central = tables.get(1);
      const existing = central.get(id);
      if (!existing) {
        return { status: 'not_found' };
      }
      const nextCount = existing.enlisted + change;
      if (nextCount < 0 || nextCount > existing.capacity) {
        return {
          status: nextCount < 0 ? 'empty' : 'full',
          enlisted: existing.enlisted,
          capacity: existing.capacity,
        };
      }
      const updated = { ...existing, enlisted: nextCount };
      central.set(id, updated);
      const targetNode = config.fragmentIdFor(id);
      enqueue(id, targetNode, 'upsert', updated);
      const replication = await flushSection(id);
      return {
        status: change > 0 ? 'enlisted' : 'withdrawn',
        enlisted: nextCount,
        capacity: existing.capacity,
        replication,
      };
    },
    async flushPendingReplication(targetNode = null) {
      if (!online.get(1)) return [];
      const ids = new Set();
      for (const entry of outbox) {
        if (targetNode === null || entry.target_node === targetNode) {
          ids.add(entry.section_id);
        }
      }
      const results = [];
      for (const id of ids) {
        results.push(await flushSection(id));
      }
      return results;
    },
    async getPendingSyncCounts() {
      if (!online.get(1)) return null;
      const byNode = { 2: new Set(), 3: new Set() };
      for (const entry of outbox) {
        byNode[entry.target_node].add(entry.section_id);
      }
      return { 2: byNode[2].size, 3: byNode[3].size };
    },
  };

  return { db, tables, online, getOutbox: () => outbox, reset };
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

  it('GET /healthz returns 200 even when all nodes are down', async () => {
    cluster.online.set(1, false);
    cluster.online.set(2, false);
    cluster.online.set(3, false);
    const res = await fetch(`${base}/healthz`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'ok');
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

  it('PUT /sections/:id updates metadata only without overwriting enlisted and enforces capacity >= enlisted', async () => {
    const updateBody = {
      course_title: 'STADVDB Advanced',
      section: 'S11',
      room: 'G401',
      schedule: 'MW 11:00-12:30',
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
    assert.equal(cluster.tables.get(1).get(101).enlisted, 12);
    assert.equal(cluster.tables.get(2).get(101).enlisted, 12);

    // Rejects attempts to overwrite enlisted via PUT.
    const withEnlisted = await fetch(`${base}/sections/101`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...updateBody, enlisted: 5 }),
    });
    assert.equal(withEnlisted.status, 400);
    assert.match(await withEnlisted.text(), /enlisted cannot be modified/);
    assert.equal(cluster.tables.get(1).get(101).enlisted, 12);

    // Rejects lowering capacity below current enlisted count (12).
    const tooSmall = await fetch(`${base}/sections/101`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...updateBody, capacity: 10 }),
    });
    assert.equal(tooSmall.status, 409);
    assert.match(await tooSmall.text(), /cannot be less than current enlisted count \(12\)/);
    assert.equal(cluster.tables.get(1).get(101).capacity, 40);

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

  it('POST /sections/:id/enlist and /withdraw replicate to fragment when online and queue when offline', async () => {
    // Online fragment: commits on Node 1 and syncs immediately to Node 2.
    const enlistRes = await fetch(`${base}/sections/101/enlist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isolationLevel: 'REPEATABLE READ' }),
    });
    assert.equal(enlistRes.status, 200);
    const enlisted = await enlistRes.json();
    assert.equal(enlisted.status, 'enlisted');
    assert.equal(enlisted.enlisted, 13);
    assert.deepEqual(enlisted.replication, { targetNode: 2, status: 'synced', error: null });
    assert.equal(cluster.tables.get(1).get(101).enlisted, 13);
    assert.equal(cluster.tables.get(2).get(101).enlisted, 13);

    // Offline fragment: still returns 200 OK with replication.status = 'pending' and queues in outbox.
    cluster.online.set(2, false);
    const offlineRes = await fetch(`${base}/sections/101/enlist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isolationLevel: 'SERIALIZABLE' }),
    });
    assert.equal(offlineRes.status, 200);
    const offlineBody = await offlineRes.json();
    assert.equal(offlineBody.status, 'enlisted');
    assert.equal(offlineBody.enlisted, 14);
    assert.deepEqual(offlineBody.replication, {
      targetNode: 2,
      status: 'pending',
      error: 'ECONNREFUSED',
    });
    assert.equal(cluster.tables.get(1).get(101).enlisted, 14);
    assert.equal(cluster.tables.get(2).get(101).enlisted, 13);

    const repWhileDown = await (await fetch(`${base}/replication`)).json();
    assert.equal(repWhileDown.pairs[0].status, 'unavailable');
    assert.equal(repWhileDown.pairs[0].pendingCount, 1);

    // Fragment recovers: pending outbox flushes automatically on refresh and returns to synced.
    cluster.online.set(2, true);
    const repAfterRecovery = await (await fetch(`${base}/replication`)).json();
    assert.equal(repAfterRecovery.status, 'synced');
    assert.equal(repAfterRecovery.pairs[0].status, 'synced');
    assert.equal(repAfterRecovery.pairs[0].pendingCount, 0);
    assert.equal(cluster.tables.get(2).get(101).enlisted, 14);

    // Withdraw also propagates cleanly.
    const withdrawRes = await fetch(`${base}/sections/101/withdraw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isolationLevel: 'READ COMMITTED' }),
    });
    assert.equal(withdrawRes.status, 200);
    const withdrawn = await withdrawRes.json();
    assert.equal(withdrawn.status, 'withdrawn');
    assert.equal(withdrawn.enlisted, 13);
    assert.equal(cluster.tables.get(2).get(101).enlisted, 13);

    // Concurrent enlistments + metadata PUT preserve both seat counts and metadata edits.
    const [e1, e2, edit] = await Promise.all([
      fetch(`${base}/sections/101/enlist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isolationLevel: 'REPEATABLE READ' }),
      }),
      fetch(`${base}/sections/101/enlist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isolationLevel: 'REPEATABLE READ' }),
      }),
      fetch(`${base}/sections/101`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          course_title: 'STADVDB',
          section: 'S11',
          room: 'G410',
          schedule: 'MW 09:15-10:45',
          capacity: 40,
        }),
      }),
    ]);
    assert.equal(e1.status, 200);
    assert.equal(e2.status, 200);
    assert.equal(edit.status, 200);
    assert.equal(cluster.tables.get(1).get(101).enlisted, 15);
    assert.equal(cluster.tables.get(2).get(101).enlisted, 15);
    assert.equal(cluster.tables.get(1).get(101).room, 'G410');
    assert.equal(cluster.tables.get(2).get(101).room, 'G410');
  });

  it('CRUD writes while fragment is offline commit on Node 1, report sync pending, and recover when fragment returns', async () => {
    cluster.online.set(3, false);

    const createRes = await fetch(`${base}/sections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 1200,
        course_title: 'CSINTSY',
        section: 'S18',
        room: 'G405',
        schedule: 'MW 16:00-17:30',
        capacity: 30,
      }),
    });
    assert.equal(createRes.status, 201);
    assert.equal(await createRes.text(), 'Inserted on Node 1; Node 3 offline (sync pending)\n');
    assert.equal(cluster.tables.get(1).has(1200), true);
    assert.equal(cluster.tables.get(3).has(1200), false);

    const updateRes = await fetch(`${base}/sections/1200`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        course_title: 'CSINTSY',
        section: 'S18',
        room: 'G406',
        schedule: 'MW 16:00-17:30',
        capacity: 32,
      }),
    });
    assert.equal(updateRes.status, 200);
    assert.equal(await updateRes.text(), 'Updated on Node 1; Node 3 offline (sync pending)\n');

    // Bring Node 3 back online and verify pending create + update converge.
    cluster.online.set(3, true);
    const rep = await (await fetch(`${base}/replication`)).json();
    assert.equal(rep.status, 'synced');
    assert.equal(cluster.tables.get(3).get(1200).room, 'G406');
    assert.equal(cluster.tables.get(3).get(1200).capacity, 32);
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
