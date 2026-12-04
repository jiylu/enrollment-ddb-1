// Usage: node appendix/step3-paper-cases.js <mysqld executable> <new JSONL file>
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { appendFile, mkdtemp, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const mysql = require('mysql2/promise');
const { apiEnvironment, startCluster, stopCluster } = require('../benchmark/local-mysql');

const READ = 'SELECT enlisted, capacity FROM course_sections WHERE id = ?';
const SOURCE_GATE = 'step3_before_node1_commit';
const FRAGMENT_GATE = 'step3_before_node2_commit';
const LOCK_WAIT_SECONDS = 3;

async function getRows(conn, sql, values = []) {
  const [rows] = await conn.query(sql, values);
  return rows;
}

async function count(conn, sectionId) {
  const [row] = await getRows(conn, READ, [sectionId]);
  assert.equal(row.capacity, 40);
  return row.enlisted;
}

async function counts(node1, node2, sectionId) {
  const [first, second] = await Promise.all([count(node1, sectionId), count(node2, sectionId)]);
  return { node1: first, node2: second };
}

async function poll(observe, description) {
  const deadline = performance.now() + 2000;
  do {
    const result = await observe();
    if (result) return result;
    await delay(20);
  } while (performance.now() < deadline);
  throw new Error(`Performance Schema did not show ${description}`);
}

async function startReader(conn) {
  // Keep each read-only transaction open across all checkpoints in CC-02.
  await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
  await conn.query('START TRANSACTION READ ONLY');
}

async function createCommitGate(conn, lockName, condition) {
  // The trigger holds the app at the update statement inside its real transaction.
  // The pause ends when the test session releases this advisory lock.
  await conn.query(`
    CREATE TRIGGER step3_pause_update BEFORE UPDATE ON course_sections FOR EACH ROW
    BEGIN
      IF ${condition} THEN
        IF COALESCE(GET_LOCK('${lockName}', 12), 0) <> 1 THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Step 3 test gate timed out';
        END IF;
        DO RELEASE_LOCK('${lockName}');
      END IF;
    END`);
}

async function holdGate(conn, name) {
  const [row] = await getRows(conn, 'SELECT GET_LOCK(?, 0) AS held', [name]);
  assert.equal(row.held, 1);
}

function releaseGate(conn, name) {
  return getRows(conn, 'SELECT RELEASE_LOCK(?)', [name]);
}

function waitingAtGate(conn, name) {
  return poll(async () => {
    const [row] = await getRows(conn, `
      SELECT t.PROCESSLIST_ID AS sessionId, m.OBJECT_NAME AS gate, m.LOCK_STATUS AS status
      FROM performance_schema.metadata_locks AS m
      JOIN performance_schema.threads AS t ON t.THREAD_ID = m.OWNER_THREAD_ID
      WHERE m.OBJECT_TYPE = 'USER LEVEL LOCK' AND m.OBJECT_NAME = ? AND m.LOCK_STATUS = 'PENDING'`, [name]);
    return row;
  }, `the application waiting at ${name}`);
}

function sectionLocks(conn, sectionId) {
  return getRows(conn, `
    SELECT t.PROCESSLIST_ID AS sessionId, d.LOCK_MODE AS mode, d.LOCK_STATUS AS status,
           d.INDEX_NAME AS indexName, d.LOCK_DATA AS recordKey
    FROM performance_schema.data_locks AS d
    JOIN performance_schema.threads AS t ON t.THREAD_ID = d.THREAD_ID
    WHERE d.OBJECT_SCHEMA = 'enlistment' AND d.OBJECT_NAME = 'course_sections'
      AND d.LOCK_TYPE = 'RECORD' AND d.LOCK_DATA = ?`, [String(sectionId)]);
}

function replicationWait(conn, blocker, sectionId) {
  return poll(async () => {
    const [row] = await getRows(conn, `
      SELECT b.PROCESSLIST_ID AS blockingSession, r.PROCESSLIST_ID AS waitingSession,
             held.LOCK_MODE AS heldMode, requested.LOCK_MODE AS requestedMode,
             held.INDEX_NAME AS indexName, held.LOCK_DATA AS recordKey
      FROM performance_schema.data_lock_waits AS w
      JOIN performance_schema.data_locks AS held
        ON held.ENGINE = w.ENGINE AND held.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID
      JOIN performance_schema.data_locks AS requested
        ON requested.ENGINE = w.ENGINE AND requested.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
      JOIN performance_schema.threads AS b ON b.THREAD_ID = w.BLOCKING_THREAD_ID
      JOIN performance_schema.threads AS r ON r.THREAD_ID = w.REQUESTING_THREAD_ID
      WHERE held.OBJECT_SCHEMA = 'enlistment' AND held.OBJECT_NAME = 'course_sections'
        AND b.PROCESSLIST_ID = ? AND held.LOCK_DATA = ?`, [blocker, String(sectionId)]);
    return row;
  }, 'the Node 2 replication write waiting for the direct writer');
}

function outbox(conn, sectionId) {
  return getRows(conn, `SELECT seq, section_id, target_node, op, enlisted, capacity
    FROM replication_outbox WHERE section_id = ? ORDER BY seq`, [sectionId]);
}

async function enlist(base, sectionId) {
  const started = performance.now();
  try {
    const res = await fetch(`${base}/sections/${sectionId}/enlist`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isolationLevel: 'REPEATABLE READ', originNode: 1 }),
      signal: AbortSignal.timeout(18_000),
    });
    return { httpStatus: res.status, elapsedMs: Math.round(performance.now() - started), body: await res.json() };
  } catch (error) {
    return { requestError: error.message };
  }
}

async function concurrentReads({ node1, node2, reader1, reader2 }, id, evidence) {
  await Promise.all([startReader(reader1), startReader(reader2)]);
  const sql = 'SELECT enlisted, capacity, SLEEP(1.5) AS test_pause FROM course_sections WHERE id = ?';
  let reads;
  try {
    reads = Promise.all([getRows(reader1, sql, [id]), getRows(reader2, sql, [id])]);
    reads.catch(() => {});
    const activeRead = (observer, connectionId) => getRows(observer, `
      SELECT PROCESSLIST_ID AS sessionId, PROCESSLIST_STATE AS state, PROCESSLIST_INFO AS statement
      FROM performance_schema.threads WHERE PROCESSLIST_ID = ? AND PROCESSLIST_INFO LIKE '%SLEEP(1.5)%'`, [connectionId]);
    evidence.simultaneousReads = await poll(async () => {
      const [[first], [second]] = await Promise.all([
        activeRead(node1, reader1.threadId), activeRead(node2, reader2.threadId),
      ]);
      return first && second && { node1: first, node2: second };
    }, 'both read statements active in the same poll');
    const [[first], [second]] = await reads;
    evidence.returned = { node1: first, node2: second };
    assert.deepEqual([first.enlisted, first.capacity, second.enlisted, second.capacity], [39, 40, 39, 40]);
  } finally {
    if (reads) await Promise.allSettled([reads]);
    await Promise.all([reader1.rollback(), reader2.rollback()]);
  }
}

async function writeOverlappingReads({ node1, node2, reader1, reader2, base }, id, evidence) {
  let request;
  try {
    await Promise.all([holdGate(node1, SOURCE_GATE), holdGate(node2, FRAGMENT_GATE),
      startReader(reader1), startReader(reader2)]);
    request = enlist(base, id);
    evidence.node1Pause = await waitingAtGate(node1, SOURCE_GATE);
    evidence.beforeNode1Commit = await counts(reader1, reader2, id);
    await releaseGate(node1, SOURCE_GATE);

    evidence.node2Pause = await waitingAtGate(node2, FRAGMENT_GATE);
    evidence.afterNode1BeforeFragmentCommit = await counts(reader1, reader2, id);
    await releaseGate(node2, FRAGMENT_GATE);

    evidence.enlistResponse = await request;
    evidence.afterFragmentCommit = await counts(reader1, reader2, id);
    assert.deepEqual(evidence.beforeNode1Commit, { node1: 39, node2: 39 });
    assert.deepEqual(evidence.afterNode1BeforeFragmentCommit, { node1: 40, node2: 39 });
    assert.deepEqual(evidence.afterFragmentCommit, { node1: 40, node2: 40 });
    assert.equal(evidence.enlistResponse.body.replication.status, 'synced');
  } finally {
    await Promise.allSettled([releaseGate(node1, SOURCE_GATE), releaseGate(node2, FRAGMENT_GATE),
      reader1.rollback(), reader2.rollback()]);
    if (request) await request;
  }
}

async function concurrentWrites({ node1, node2, reader2: writer2, appDb, base }, id, evidence) {
  let request;
  try {
    await holdGate(node1, SOURCE_GATE);
    await writer2.beginTransaction();
    await writer2.execute('UPDATE course_sections SET enlisted = 38 WHERE id = ?', [id]);
    request = enlist(base, id);
    const gate = await waitingAtGate(node1, SOURCE_GATE);
    const [sourceLocks, fragmentLocks] = await Promise.all([sectionLocks(node1, id), sectionLocks(node2, id)]);
    evidence.bothWritersHeldLocks = { node1: sourceLocks, node2: fragmentLocks };
    await releaseGate(node1, SOURCE_GATE);

    evidence.fragmentLockWait = await replicationWait(node2, writer2.threadId, id);
    evidence.node1CommittedWhileNode2Open = {
      ...await counts(node1, node2, id), node2WriterPrivateCount: await count(writer2, id),
    };
    evidence.enlistResponse = await request;
    await writer2.commit();
    evidence.beforeReplay = { ...await counts(node1, node2, id), node1Outbox: await outbox(node1, id) };
    evidence.replayResponse = await appDb.flushSectionFromNode(1, id);
    evidence.afterReplay = { ...await counts(node1, node2, id), node1Outbox: await outbox(node1, id) };

    assert(sourceLocks.some((lock) => lock.sessionId === gate.sessionId && lock.mode.startsWith('X')));
    assert(fragmentLocks.some((lock) => lock.sessionId === writer2.threadId && lock.mode.startsWith('X')));
    assert.deepEqual(evidence.node1CommittedWhileNode2Open, { node1: 40, node2: 39, node2WriterPrivateCount: 38 });
    assert.equal(evidence.enlistResponse.httpStatus, 200);
    assert.equal(evidence.enlistResponse.body.replication.status, 'pending');
    assert.equal(evidence.enlistResponse.body.replication.error, 'ER_LOCK_WAIT_TIMEOUT');
    assert.equal(evidence.beforeReplay.node1, 40);
    assert.equal(evidence.beforeReplay.node2, 38);
    assert.equal(evidence.beforeReplay.node1Outbox.length, 1);
    assert.equal(evidence.beforeReplay.node1Outbox[0].enlisted, 40);
    assert.equal(evidence.beforeReplay.node1Outbox[0].target_node, 2);
    assert.equal(evidence.replayResponse.status, 'synced');
    assert.deepEqual(evidence.afterReplay, { node1: 40, node2: 40, node1Outbox: [] });
  } finally {
    await Promise.allSettled([releaseGate(node1, SOURCE_GATE), writer2.rollback()]);
    if (request) await request;
  }
}

async function main() {
  const [binary, results] = process.argv.slice(2);
  assert(binary && results, 'Supply the mysqld executable path and a new output file.');
  await writeFile(results, '', { flag: 'wx' });
  const runtime = await mkdtemp(path.join(__dirname, '.step3-paper-mysql-'));
  const processes = [];
  const readers = [];
  let server;
  let appDb;
  let finished = false;
  try {
    const nodes = await startCluster(path.resolve(binary), runtime, processes,
      { lockWaitSeconds: LOCK_WAIT_SECONDS, inspectLocks: true });
    const [{ conn: node1 }, { conn: node2 }] = nodes;
    for (const node of nodes.slice(0, 2)) {
      readers.push(await mysql.createConnection({ ...node.options, database: 'enlistment' }));
    }
    const [reader1, reader2] = readers;
    await createCommitGate(node1, SOURCE_GATE, 'OLD.id IN (931, 932)');
    await createCommitGate(node2, FRAGMENT_GATE, 'OLD.id = 931');
    Object.assign(process.env, apiEnvironment(nodes));
    appDb = require('../api/nodes');
    const { createApp } = require('../api/server');
    // Run the normal HTTP routes in isolation. The periodic replay worker is
    // omitted so CC-03 can inspect the pending update before manual replay.
    server = createApp().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const [{ mysqlVersion }] = await getRows(node1, 'SELECT VERSION() AS mysqlVersion');
    const save = (value) => appendFile(results, `${JSON.stringify(value)}\n`);
    await save({ execution: 'Local reproduction of the three paper cases', startedAt: new Date().toISOString(),
      mysqlVersion, nodeVersion: process.version, trialsPerCase: 3, initialSeats: 39, capacity: 40,
      readerIsolation: 'READ COMMITTED', writerIsolation: 'REPEATABLE READ', lockWaitSeconds: LOCK_WAIT_SECONDS,
      testPauses: 'CC-01 SLEEP(1.5); CC-02/03 test-only SQL triggers with advisory locks', automaticReplay: false });
    const cases = [['CC-01', 931, concurrentReads], ['CC-02', 931, writeOverlappingReads],
      ['CC-03', 932, concurrentWrites]];
    for (const [caseId, sectionId, run] of cases) {
      for (let trial = 1; trial <= 3; trial++) {
        const evidence = {};
        let passed = false;
        let error;
        try {
          for (const conn of [node1, node2]) {
            await conn.execute('DELETE FROM replication_outbox WHERE section_id = ?', [sectionId]);
            await conn.execute('DELETE FROM course_sections WHERE id = ?', [sectionId]);
            await conn.execute(`INSERT INTO course_sections
              (id, course_title, section, room, schedule, enlisted, capacity)
              VALUES (?, 'Step 3 fixture', 'TEST', 'Lab', 'Test', 39, 40)`, [sectionId]);
          }
          await run({ node1, node2, reader1, reader2, appDb, base }, sectionId, evidence);
          passed = true;
        } catch (failure) {
          error = failure.message;
          process.exitCode = 1;
        }
        await save({ caseId, trial, sectionId, passed, evidence, error });
        console.log(`${caseId} trial ${trial} (section ${sectionId}): ${passed ? 'PASS' : `FAIL – ${error}`}`);
      }
    }
    finished = true;
  } finally {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    if (appDb) await appDb.closeAll();
    await Promise.allSettled(readers.map((conn) => conn.end()));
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
