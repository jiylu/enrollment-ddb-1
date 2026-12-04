// Run from the repository root: node appendix/step3-concurrency.js <mysqld path> <new results file>
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { appendFile, mkdtemp, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const mysql = require('mysql2/promise');
const { apiEnvironment, startCluster, stopCluster } = require('../benchmark/local-mysql');

const STARTING_COUNT = 3;
const CAPACITY = 10;
const LOCK_WAIT_SECONDS = 3;
const READ = 'SELECT enlisted FROM course_sections WHERE id = ?';
const INCREMENT = 'UPDATE course_sections SET enlisted = enlisted + 1 WHERE id = ?';
const LOCKS = `
  SELECT requester.PROCESSLIST_ID AS waiting_session,
         blocker.PROCESSLIST_ID AS blocking_session,
         held.INDEX_NAME AS locked_index, held.LOCK_MODE AS held_mode
  FROM performance_schema.data_lock_waits AS waiting
  JOIN performance_schema.data_locks AS held
    ON held.ENGINE = waiting.ENGINE
   AND held.ENGINE_LOCK_ID = waiting.BLOCKING_ENGINE_LOCK_ID
  JOIN performance_schema.threads AS requester ON requester.THREAD_ID = waiting.REQUESTING_THREAD_ID
  JOIN performance_schema.threads AS blocker ON blocker.THREAD_ID = waiting.BLOCKING_THREAD_ID
  WHERE held.OBJECT_SCHEMA = 'enlistment' AND held.OBJECT_NAME = 'course_sections'
    AND blocker.PROCESSLIST_ID = ?`;

async function count(conn, id) {
  const [[row]] = await conn.execute(READ, [id]);
  return row.enlisted;
}

async function begin(conn, isolation) {
  await conn.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
  await conn.beginTransaction();
}

async function seed({ node1, node2 }, id) {
  const sql = `INSERT INTO course_sections (id, course_title, section, room, schedule, enlisted, capacity)
               VALUES (?, 'Concurrency fixture', 'TEST', 'Lab', 'Test', ?, ?)`;
  await node1.execute(sql, [id, STARTING_COUNT, CAPACITY]);
  await node2.execute(sql, [id, STARTING_COUNT, CAPACITY]);
}

async function snapshot({ node1, node2 }, id) {
  const sql = 'SELECT seq, target_node, op, enlisted FROM replication_outbox WHERE section_id = ? ORDER BY seq';
  const [[outbox1], [outbox2]] = await Promise.all([node1.execute(sql, [id]), node2.execute(sql, [id])]);
  return { node1: await count(node1, id), node2: await count(node2, id), outbox1, outbox2 };
}

async function findWait(observer, blockingSession) {
  const deadline = performance.now() + 2000;
  do {
    const [rows] = await observer.execute(LOCKS, [blockingSession]);
    if (rows.length) return rows[0];
    await delay(25);
  } while (performance.now() < deadline);
  return null;
}

async function readOverlap({ node1, peer }, id) {
  await begin(node1, 'REPEATABLE READ');
  await begin(peer, 'REPEATABLE READ');
  const start = performance.now();
  async function timedRead(conn) {
    const startedMs = Math.round(performance.now() - start);
    const [[row]] = await conn.execute(
      'SELECT enlisted, SLEEP(1) AS test_pause FROM course_sections WHERE id = ?', [id],
    );
    return { enlisted: row.enlisted, startedMs, endedMs: Math.round(performance.now() - start) };
  }
  try {
    const reads = await Promise.all([timedRead(node1), timedRead(peer)]);
    const overlapMs = Math.min(...reads.map((read) => read.endedMs))
      - Math.max(...reads.map((read) => read.startedMs));
    const totalMs = Math.max(...reads.map((read) => read.endedMs));
    return { passed: reads.every((read) => read.enlisted === STARTING_COUNT) && totalMs < 1900,
      evidence: { reads, overlapMs, totalMs } };
  } finally {
    await Promise.all([node1.rollback(), peer.rollback()]);
  }
}

async function readVisibility({ node1, peer }, id) {
  const expected = {
    'READ UNCOMMITTED': [3, 4, 4, 4],
    'READ COMMITTED': [3, 3, 4, 4],
    'REPEATABLE READ': [3, 3, 3, 4],
  };
  const observations = {};
  for (const isolation of Object.keys(expected)) {
    await node1.execute('UPDATE course_sections SET enlisted = ? WHERE id = ?', [STARTING_COUNT, id]);
    await begin(peer, isolation);
    try {
      const initial = await count(peer, id);
      await node1.beginTransaction();
      await node1.execute(INCREMENT, [id]);
      const beforeCommit = await count(peer, id);
      await node1.commit();
      const afterCommitSameTransaction = await count(peer, id);
      await peer.commit();
      observations[isolation] = [initial, beforeCommit, afterCommitSameTransaction, await count(peer, id)];
    } finally {
      await Promise.all([node1.rollback(), peer.rollback()]);
    }
  }
  return { passed: Object.keys(expected).every((level) =>
    expected[level].every((value, index) => observations[level][index] === value)), evidence: observations };
}

async function serializableRead({ node1, peer, observer, blockingSession }, id) {
  await node1.beginTransaction();
  await begin(peer, 'SERIALIZABLE');
  try {
    await node1.execute(INCREMENT, [id]);
    const pendingRead = count(peer, id).then((value) => ({ value }), (error) => ({ error: error.code }));
    const lock = await findWait(observer, blockingSession);
    await node1.commit();
    const result = await pendingRead;
    return { passed: Boolean(lock) && result.value === STARTING_COUNT + 1, evidence: { lock, ...result } };
  } finally {
    await Promise.all([node1.rollback(), peer.rollback()]);
  }
}

async function lockTimeout(context, id) {
  const { node1, observer, blockingSession, base } = context;
  const before = await snapshot(context, id);
  await node1.beginTransaction();
  let lock;
  let response;
  try {
    await node1.execute(`${READ} FOR UPDATE`, [id]);
    const requestedAt = performance.now();
    const pending = fetch(`${base}/sections/${id}/enlist`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isolationLevel: 'REPEATABLE READ', originNode: 1 }),
      signal: AbortSignal.timeout(10_000),
    }).then(async (res) => ({ status: res.status, body: await res.text(), elapsedMs: Math.round(performance.now() - requestedAt) }),
      (error) => ({ error: error.message }));
    lock = await findWait(observer, blockingSession);
    response = await pending;
  } finally {
    await node1.rollback();
  }
  const after = await snapshot(context, id);
  return {
    passed: Boolean(lock) && response.status === 503 && response.body === '{"error":"section is busy, try again"}'
      && JSON.stringify(before) === JSON.stringify(after),
    evidence: { lock, response, before, after },
  };
}

async function directNode2Update(context, id) {
  const { node2 } = context;
  const before = await snapshot(context, id);
  await node2.beginTransaction();
  try {
    await node2.execute(INCREMENT, [id]);
    await node2.commit();
  } finally {
    await node2.rollback();
  }
  const after = await snapshot(context, id);
  return { passed: before.node2 === STARTING_COUNT && after.node2 === STARTING_COUNT + 1
      && before.node1 === after.node1 && after.outbox1.length === 0 && after.outbox2.length === 0,
    evidence: { before, after } };
}

async function main() {
  const [binary, results] = process.argv.slice(2);
  assert(binary && results, 'Supply the mysqld executable path and a new results file.');
  await writeFile(results, '', { flag: 'wx' });
  const runtime = await mkdtemp(path.join(__dirname, '.step3-mysql-'));
  const processes = [];
  const connections = [];
  let api;
  let apiExit;
  let finished = false;
  try {
    const nodes = await startCluster(path.resolve(binary), runtime, processes, {
      lockWaitSeconds: LOCK_WAIT_SECONDS, inspectLocks: true,
    });
    const [central, fragment] = nodes;
    for (let index = 0; index < 2; index++) {
      connections.push(await mysql.createConnection({ ...central.options, database: 'enlistment' }));
    }
    const [peer, observer] = connections;
    const [[session]] = await central.conn.query('SELECT CONNECTION_ID() AS id, VERSION() AS mysql_version');
    api = fork(path.join(__dirname, '../benchmark/local-api.js'), {
      env: apiEnvironment(nodes), windowsHide: true,
    });
    apiExit = once(api, 'exit');
    const port = await Promise.race([once(api, 'message').then(([value]) => value),
      apiExit.then(([code]) => { throw new Error(`Test API exited before startup (${code}).`); })]);
    const context = { node1: central.conn, node2: fragment.conn, peer, observer,
      blockingSession: session.id, base: `http://127.0.0.1:${port}` };
    const cases = { readOverlap, readVisibility, serializableRead, lockTimeout, directNode2Update };
    await appendFile(results, JSON.stringify({ recordedAt: new Date().toISOString(), mysql: session.mysql_version,
      node: process.version, trialsPerCase: 3, startingCount: STARTING_COUNT, capacity: CAPACITY,
      lockWaitSeconds: LOCK_WAIT_SECONDS }) + '\n');
    let id = 800;
    for (const [name, run] of Object.entries(cases)) {
      for (let trial = 1; trial <= 3; trial++) {
        id += 1;
        let result;
        try {
          await seed(context, id);
          result = await run(context, id);
        } catch (error) {
          result = { passed: false, evidence: { error: error.message } };
        }
        await appendFile(results, JSON.stringify({ case: name, trial, sectionId: id, ...result }) + '\n');
        console.log(`${name} trial ${trial} (section ${id}): ${result.passed ? 'PASS' : 'FAIL'}`);
        if (!result.passed) process.exitCode = 1;
      }
    }
    finished = true;
  } finally {
    if (api?.connected) api.disconnect();
    if (apiExit) await apiExit;
    await Promise.allSettled(connections.map((connection) => connection.end()));
    await stopCluster(processes);
    if (finished && path.dirname(path.resolve(runtime)) === __dirname) {
      await rm(runtime, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
