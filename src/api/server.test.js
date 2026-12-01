const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./server');
const nodes = require('./nodes');

function startTestServer(db) {
  return new Promise((resolve) => {
    const server = createApp(db).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

describe('API server', () => {
  const inserted = [];
  let state;
  let server;
  let base;

  before(async () => {
    state = {
      nodes: [
        { id: 1, name: 'Node 1', online: true, error: null },
        { id: 2, name: 'Node 2', online: true, error: null },
        { id: 3, name: 'Node 3', online: true, error: null },
      ],
      sections: [
        {
          id: 101,
          course_title: 'STADVDB',
          section: 'S11',
          room: 'G301',
          schedule: 'MW 09:15-10:45',
          enlisted: 12,
          capacity: 40,
        },
      ],
      readError: null,
      insertErrorNode: null,
    };

    const fakeDb = {
      async pingAll() {
        return state.nodes;
      },
      async readSections(nodeId) {
        assert.equal(nodeId, 1);
        if (state.readError) throw state.readError;
        return state.sections;
      },
      async insertSection(nodeId, section) {
        if (state.insertErrorNode === nodeId) throw new Error('boom');
        inserted.push({ nodeId, section });
      },
    };

    ({ server, base } = await startTestServer(fakeDb));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await nodes.closeAll();
  });

  it('GET /health returns 200 when all nodes are online', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'healthy');
  });

  it('GET /health returns 503 when a node is down', async () => {
    state.nodes[1] = { id: 2, name: 'Node 2', online: false, error: 'ECONNREFUSED' };
    try {
      const res = await fetch(`${base}/health`);
      assert.equal(res.status, 503);
      assert.equal(await res.text(), 'unhealthy: node2 down: ECONNREFUSED');
    } finally {
      state.nodes[1] = { id: 2, name: 'Node 2', online: true, error: null };
    }
  });

  it('GET /sections returns sections from Node 1', async () => {
    const res = await fetch(`${base}/sections`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), state.sections);
  });

  it('POST /sections routes id < 1000 to Node 1 and Node 2 (even without Content-Type header)', async () => {
    inserted.length = 0;
    const body = {
      id: 500,
      course_title: 'CSARCH2',
      section: 'S12',
      room: 'G204',
      schedule: 'TH 11:00-12:30',
      enlisted: 5,
      capacity: 30,
    };
    const res = await fetch(`${base}/sections`, { method: 'POST', body: JSON.stringify(body) });
    assert.equal(res.status, 201);
    assert.equal(await res.text(), 'Inserted into Node 1 and Node 2\n');
    assert.deepEqual(inserted, [
      { nodeId: 1, section: body },
      { nodeId: 2, section: body },
    ]);
  });

  it('POST /sections routes id >= 1000 to Node 1 and Node 3', async () => {
    inserted.length = 0;
    const body = {
      id: 1000,
      course_title: 'CSSWENG',
      section: 'S15',
      room: 'G302',
      schedule: 'MW 14:30-16:00',
      capacity: 35,
    };
    const res = await fetch(`${base}/sections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 201);
    assert.equal(await res.text(), 'Inserted into Node 1 and Node 3\n');
    assert.deepEqual(inserted, [
      { nodeId: 1, section: { ...body, enlisted: 0 } },
      { nodeId: 3, section: { ...body, enlisted: 0 } },
    ]);
  });

  it('POST /sections rejects enlisted > capacity and malformed JSON with 400', async () => {
    const over = await fetch(`${base}/sections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 1,
        course_title: 'X',
        section: 'S1',
        room: 'R1',
        schedule: 'M',
        enlisted: 41,
        capacity: 40,
      }),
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

  it('DELETE /sections returns 405 method not allowed', async () => {
    const res = await fetch(`${base}/sections`, { method: 'DELETE' });
    assert.equal(res.status, 405);
    assert.equal(await res.text(), 'method not allowed');
  });
});
