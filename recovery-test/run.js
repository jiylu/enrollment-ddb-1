const assert = require('node:assert/strict');
const { fork, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { existsSync, readdirSync } = require('node:fs');
const { mkdir, mkdtemp, open, readFile, rm, writeFile } = require('node:fs/promises');
const { createRequire } = require('node:module');
const net = require('node:net');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { parseArgs } = require('node:util');

const apiRequire = createRequire(path.join(__dirname, '../api/package.json'));
const { authPlugins } = apiRequire('mysql2');
const mysql = apiRequire('mysql2/promise');

const HOST = '127.0.0.1';
const USER = 'enlistment_recovery_test';
const DATABASE = 'enlistment';

const BASELINE_SECTIONS = [
  { id: 201, course_title: 'STADVDB', section: 'S11', room: 'G301', schedule: 'MW 09:15-10:45', enlisted: 15, capacity: 40 },
  { id: 202, course_title: 'CCPROG3', section: 'S12', room: 'G302', schedule: 'TH 11:00-12:30', enlisted: 10, capacity: 30 },
  { id: 1201, course_title: 'CSSWENG', section: 'S15', room: 'G401', schedule: 'MW 14:30-16:00', enlisted: 20, capacity: 35 },
  { id: 1202, course_title: 'CSNETWK', section: 'S16', room: 'G402', schedule: 'TH 14:30-16:00', enlisted: 5, capacity: 30 },
];

const CASES = [
  { id: 'FR-01', name: 'Fragment -> Central write failure' },
  { id: 'FR-02', name: 'Central node (Node 1) failure and recovery' },
  { id: 'FR-03', name: 'Central -> Fragment write failure' },
  { id: 'FR-04', name: 'Fragment node (Node 2) failure with concurrent enlistments' },
  { id: 'FR-05', name: 'Mid-transaction crash before commit (Undo & checkpoint)' },
  { id: 'FR-06', name: 'Real MySQL process shutdown and restart (Node 3)' },
];

function mysqlBinary(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.platform === 'win32' && process.env.ProgramFiles) {
    const parent = path.join(process.env.ProgramFiles, 'MySQL');
    if (existsSync(parent)) {
      const dirs = readdirSync(parent);
      const preferred = dirs.filter((d) => /^MySQL Server (8\.|9\.)/i.test(d)).sort().reverse();
      const rest = dirs.filter((d) => !preferred.includes(d)).sort().reverse();
      for (const name of [...preferred, ...rest]) {
        const candidate = path.join(parent, name, 'bin', 'mysqld.exe');
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  throw new Error('Specify the absolute path to the installed MySQL server binary with --mysqld.');
}

async function unusedPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, HOST, resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function launch(binary, args, logFile) {
  const log = await open(logFile, 'a');
  let child;
  try {
    child = spawn(binary, args, {
      stdio: ['ignore', log.fd, log.fd],
      windowsHide: true,
    });
  } finally {
    await log.close();
  }
  const exited = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }));
    child.once('exit', (code) => resolve({ code }));
  });
  return { child, exited };
}

async function connectNode(datadir, options, server) {
  const deadline = Date.now() + 45_000;
  let lastError;
  const serverPublicKey = await readFile(path.join(datadir, 'public_key.pem'), 'utf8');
  const authentication = { caching_sha2_password: authPlugins.caching_sha2_password({ serverPublicKey }) };
  while (Date.now() < deadline && server.child.exitCode === null) {
    try {
      return await mysql.createConnection({
        ...options,
        multipleStatements: true,
        authPlugins: authentication,
      });
    } catch (error) {
      lastError = error;
      if (!['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(error.code)) break;
      await delay(250);
    }
  }
  throw new Error(`MySQL on port ${options.port} did not become ready`, { cause: lastError });
}

async function startNode(binary, runtime, number, schema, nodes) {
  const directory = path.join(runtime, `node-${number}`);
  const datadir = path.join(directory, 'data');
  await mkdir(datadir, { recursive: true });
  const log = path.join(directory, 'mysqld.log');
  const baseArgs = ['--no-defaults', `--basedir=${path.dirname(path.dirname(binary))}`, `--datadir=${datadir}`];
  if (process.platform === 'win32') baseArgs.push('--no-monitor');

  const init = await launch(binary, [...baseArgs, '--initialize-insecure', '--console'], log);
  const initialized = await init.exited;
  if (initialized.code !== 0) {
    throw new Error(`MySQL Node ${number} initialization failed. See ${log}`, { cause: initialized.error });
  }

  const port = await unusedPort();
  const password = randomBytes(24).toString('hex');
  const initFile = path.join(directory, 'accounts.sql');
  await writeFile(
    initFile,
    [
      `ALTER USER 'root'@'localhost' IDENTIFIED BY '${randomBytes(24).toString('hex')}';`,
      `CREATE USER '${USER}'@'${HOST}' IDENTIFIED BY '${password}';`,
      `GRANT ALL PRIVILEGES ON \`${DATABASE}\`.* TO '${USER}'@'${HOST}';`,
      `GRANT SHUTDOWN ON *.* TO '${USER}'@'${HOST}';`,
      '',
    ].join('\n'),
    { flag: 'wx' },
  );

  const startArgs = [
    ...baseArgs,
    '--console',
    `--port=${port}`,
    `--bind-address=${HOST}`,
    '--mysqlx=OFF',
    '--skip-log-bin',
  ];
  const server = await launch(binary, [...startArgs, `--init-file=${initFile}`], log);
  const options = { host: HOST, port, user: USER, password, connectTimeout: 1_500 };
  const node = { number, datadir, log, startArgs, options, server, conn: null };
  nodes.push(node);

  try {
    node.conn = await connectNode(datadir, options, server);
  } finally {
    await rm(initFile, { force: true });
  }
  await node.conn.query(schema);
  await node.conn.query(`USE \`${DATABASE}\``);
  return node;
}

async function stopNode(node) {
  if (node.conn) {
    const shutdown = node.conn.query('SHUTDOWN').catch(() => {});
    await Promise.race([shutdown, delay(5_000, undefined, { ref: false })]);
    node.conn.destroy();
    node.conn = null;
  } else if (node.server && node.server.child.exitCode === null) {
    node.server.child.kill();
  }
  if (node.server) {
    const stopped = await Promise.race([node.server.exited, delay(10_000, null, { ref: false })]);
    if (!stopped && node.server.child.exitCode === null) {
      node.server.child.kill();
      await node.server.exited;
    }
  }
}

async function restartNode(binary, node) {
  node.server = await launch(binary, node.startArgs, node.log);
  node.conn = await connectNode(node.datadir, node.options, node.server);
  await node.conn.query(`USE \`${DATABASE}\``);
}

function apiEnvironment(nodes) {
  const env = {
    ...process.env,
    DB_TABLE: 'course_sections',
    NODE_TIMEOUT_MS: '2000',
    REPLICATION_SYNC_INTERVAL_MS: '3000',
  };
  for (const node of nodes) {
    const p = `NODE${node.number}_`;
    env[`${p}HOST`] = node.options.host;
    env[`${p}PORT`] = String(node.options.port);
    env[`${p}USER`] = node.options.user;
    env[`${p}PASSWORD`] = node.options.password;
    env[`${p}DATABASE`] = DATABASE;
  }
  return env;
}

async function startApi(nodes) {
  const child = fork(path.join(__dirname, '../benchmark/local-api.js'), {
    env: apiEnvironment(nodes),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const port = await new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('error', reject);
    exited.then(({ code, signal }) => reject(new Error(`API exited (${code ?? signal}): ${stderr}`)));
  });
  return {
    baseUrl: `http://${HOST}:${port}`,
    async stop() {
      if (child.connected) child.disconnect();
      const stopped = await Promise.race([exited, delay(5_000, null, { ref: false })]);
      if (!stopped && child.exitCode === null) {
        child.kill();
        await exited;
      }
    },
  };
}

async function request(baseUrl, method, urlPath, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, opts);
  const text = (await res.text()).trim();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, json };
}

async function getSection(node, id) {
  const [rows] = await node.conn.query(
    'SELECT id, course_title, section, room, schedule, enlisted, capacity FROM course_sections WHERE id = ?',
    [id],
  );
  return rows[0] || null;
}

async function getOutboxCount(node) {
  const [[row]] = await node.conn.query('SELECT COUNT(*) AS cnt FROM replication_outbox');
  return Number(row.cnt);
}

async function getPendingWalCount(node) {
  const [[row]] = await node.conn.query(
    "SELECT COUNT(*) AS cnt FROM recovery_log WHERE record_type = 'WRITE' AND replication_status IN ('PENDING', 'FAILED')",
  );
  return Number(row.cnt);
}

async function resetBaseline(nodes, baseUrl) {
  await request(baseUrl, 'POST', '/recovery/replication/fail', {
    toCentral: false,
    toFragment: false,
    crashBeforeCommit: false,
    pauseAutoSync: true,
  });
  for (const node of nodes) {
    await node.conn.query('TRUNCATE TABLE replication_outbox');
    await node.conn.query('TRUNCATE TABLE recovery_log');
    await node.conn.query('TRUNCATE TABLE course_sections');
  }
  for (const section of BASELINE_SECTIONS) {
    const res = await request(baseUrl, 'POST', '/sections', section);
    assert.equal(res.status, 201, `Baseline seed #${section.id} failed`);
  }
  const cp = await request(baseUrl, 'POST', '/recovery/checkpoint');
  assert.equal(cp.status, 201);
  const rep = await request(baseUrl, 'GET', '/replication');
  assert.equal(rep.json.status, 'synced');
}

async function runCase(caseId, trial, nodes, baseUrl, binary) {
  await resetBaseline(nodes, baseUrl);
  const start = performance.now();

  if (caseId === 'FR-01') {
    await request(baseUrl, 'POST', '/recovery/replication/fail', { toCentral: true, pauseAutoSync: true });
    const enlist = await request(baseUrl, 'POST', '/sections/201/enlist', {
      isolationLevel: 'READ COMMITTED',
      originNode: 2,
    });
    const room = `G305-T${trial}`;
    const upd = await request(baseUrl, 'PUT', '/sections/201', {
      course_title: 'STADVDB', section: 'S11', room, schedule: 'MW 09:15-10:45', capacity: 40, originNode: 2,
    });
    const repBefore = (await request(baseUrl, 'GET', '/replication')).json;
    const n1Before = await getSection(nodes[0], 201);
    const n2Before = await getSection(nodes[1], 201);
    const outboxBefore = await getOutboxCount(nodes[1]);
    const walBefore = await getPendingWalCount(nodes[1]);

    const rec = await request(baseUrl, 'POST', '/recovery/nodes/1/recover');
    const repAfter = (await request(baseUrl, 'GET', '/replication')).json;
    const n1After = await getSection(nodes[0], 201);
    const outboxAfter = await getOutboxCount(nodes[1]);
    const durationMs = performance.now() - start;

    assert.equal(enlist.status, 200);
    assert.equal(enlist.json.replication.error, 'SIMULATED_REPLICATION_FAILURE');
    assert.equal(upd.status, 200);
    assert.equal(repBefore.status, 'out_of_sync');
    assert.equal(n1Before.enlisted, 15);
    assert.equal(n2Before.enlisted, 16);
    assert.equal(outboxBefore, 2);
    assert.equal(walBefore, 2);
    assert.equal(rec.status, 200);
    assert.equal(rec.json.replayed.length, 2);
    assert.equal(rec.json.undone.length, 0);
    assert.equal(rec.json.synced, true);
    assert.equal(repAfter.status, 'synced');
    assert.equal(n1After.enlisted, 16);
    assert.equal(n1After.room, room);
    assert.equal(outboxAfter, 0);

    return {
      case_id: caseId, trial, test_id: `${caseId}-T${trial}`, duration_ms: Number(durationMs.toFixed(2)),
      pre_status: `out_of_sync (N1 ${n1Before.enlisted}/40 ${n1Before.room}, N2 ${n2Before.enlisted}/40 ${room})`,
      outbox_before: outboxBefore, wal_pending_before: walBefore,
      replayed: rec.json.replayed.length, undone: rec.json.undone.length,
      outbox_after: outboxAfter, final_status: repAfter.status, result: 'PASS',
    };
  }

  if (caseId === 'FR-02') {
    await request(baseUrl, 'POST', '/recovery/nodes/1/fail');
    const health = await request(baseUrl, 'GET', '/health');
    const dash = (await request(baseUrl, 'GET', '/dashboard')).json;
    const w1 = await request(baseUrl, 'POST', '/sections/202/enlist', { isolationLevel: 'READ COMMITTED' });
    const newId = 250 + trial;
    const w2 = await request(baseUrl, 'POST', '/sections', {
      id: newId, course_title: 'CSARCH2', section: `S1${trial}`, room: 'G205',
      schedule: 'MW 11:00-12:30', enlisted: 0, capacity: 35,
    });
    const room = `G402-T${trial}`;
    const w3 = await request(baseUrl, 'PUT', '/sections/1202', {
      course_title: 'CSNETWK', section: 'S16', room, schedule: 'TH 14:30-16:00', capacity: 30,
    });
    const outboxBefore = (await getOutboxCount(nodes[1])) + (await getOutboxCount(nodes[2]));
    const walBefore = (await getPendingWalCount(nodes[1])) + (await getPendingWalCount(nodes[2]));

    const rec = await request(baseUrl, 'POST', '/recovery/nodes/1/recover');
    const repAfter = (await request(baseUrl, 'GET', '/replication')).json;
    const n1Sec202 = await getSection(nodes[0], 202);
    const n1New = await getSection(nodes[0], newId);
    const n1Sec1202 = await getSection(nodes[0], 1202);
    const outboxAfter = (await getOutboxCount(nodes[1])) + (await getOutboxCount(nodes[2]));
    const durationMs = performance.now() - start;

    assert.equal(health.status, 503);
    assert.equal(dash.overall, 'degraded');
    assert.deepEqual(dash.source.nodes, [2, 3]);
    assert.equal(w1.status, 200);
    assert.equal(w2.status, 201);
    assert.equal(w3.status, 200);
    assert.equal(outboxBefore, 3);
    assert.equal(rec.status, 200);
    assert.equal(rec.json.replayed.length, 3);
    assert.equal(rec.json.undone.length, 0);
    assert.equal(repAfter.status, 'synced');
    assert.equal(n1Sec202.enlisted, 11);
    assert.equal(n1New.id, newId);
    assert.equal(n1Sec1202.room, room);
    assert.equal(outboxAfter, 0);

    return {
      case_id: caseId, trial, test_id: `${caseId}-T${trial}`, duration_ms: Number(durationMs.toFixed(2)),
      pre_status: `health 503, degraded [2,3], #${newId} & ${room} queued`,
      outbox_before: outboxBefore, wal_pending_before: walBefore,
      replayed: rec.json.replayed.length, undone: rec.json.undone.length,
      outbox_after: outboxAfter, final_status: repAfter.status, result: 'PASS',
    };
  }

  if (caseId === 'FR-03') {
    await request(baseUrl, 'POST', '/recovery/replication/fail', { toFragment: true, pauseAutoSync: true });
    const enlist = await request(baseUrl, 'POST', '/sections/1201/enlist', {
      isolationLevel: 'READ COMMITTED',
      originNode: 1,
    });
    const room = `G410-T${trial}`;
    const upd = await request(baseUrl, 'PUT', '/sections/1201', {
      course_title: 'CSSWENG', section: 'S15', room, schedule: 'MW 14:30-16:00', capacity: 35, originNode: 1,
    });
    const repBefore = (await request(baseUrl, 'GET', '/replication')).json;
    const outboxBefore = await getOutboxCount(nodes[0]);
    const walBefore = await getPendingWalCount(nodes[0]);

    const rec = await request(baseUrl, 'POST', '/recovery/nodes/3/recover');
    const repAfter = (await request(baseUrl, 'GET', '/replication')).json;
    const n3After = await getSection(nodes[2], 1201);
    const outboxAfter = await getOutboxCount(nodes[0]);
    const durationMs = performance.now() - start;

    assert.equal(enlist.status, 200);
    assert.equal(upd.status, 200);
    assert.equal(repBefore.pairs[0].status, 'synced');
    assert.equal(repBefore.pairs[1].status, 'out_of_sync');
    assert.equal(rec.status, 200);
    assert.equal(rec.json.replayed.length, 2);
    assert.equal(rec.json.undone.length, 0);
    assert.equal(repAfter.status, 'synced');
    assert.equal(n3After.enlisted, 21);
    assert.equal(n3After.room, room);
    assert.equal(outboxAfter, 0);

    return {
      case_id: caseId, trial, test_id: `${caseId}-T${trial}`, duration_ms: Number(durationMs.toFixed(2)),
      pre_status: `1-2 synced, 1-3 out_of_sync (N1 21/35 ${room}, N3 20/35 G401)`,
      outbox_before: outboxBefore, wal_pending_before: walBefore,
      replayed: rec.json.replayed.length, undone: rec.json.undone.length,
      outbox_after: outboxAfter, final_status: repAfter.status, result: 'PASS',
    };
  }

  if (caseId === 'FR-04') {
    await request(baseUrl, 'POST', '/recovery/nodes/2/fail');
    const health = await request(baseUrl, 'GET', '/health');
    const repDown = (await request(baseUrl, 'GET', '/replication')).json;
    const [e1, e2] = await Promise.all([
      request(baseUrl, 'POST', '/sections/201/enlist', { isolationLevel: 'READ COMMITTED' }),
      request(baseUrl, 'POST', '/sections/201/enlist', { isolationLevel: 'READ COMMITTED' }),
    ]);
    const room = `G309-T${trial}`;
    const upd = await request(baseUrl, 'PUT', '/sections/202', {
      course_title: 'CCPROG3', section: 'S12', room, schedule: 'TH 11:00-12:30', capacity: 35,
    });
    const outboxBefore = await getOutboxCount(nodes[0]);
    const walBefore = await getPendingWalCount(nodes[0]);

    const rec = await request(baseUrl, 'POST', '/recovery/nodes/2/recover');
    const repAfter = (await request(baseUrl, 'GET', '/replication')).json;
    const n2Sec201 = await getSection(nodes[1], 201);
    const n2Sec202 = await getSection(nodes[1], 202);
    const outboxAfter = await getOutboxCount(nodes[0]);
    const durationMs = performance.now() - start;

    assert.equal(health.status, 503);
    assert.equal(repDown.status, 'partial');
    assert.equal(e1.status, 200);
    assert.equal(e2.status, 200);
    assert.equal(upd.status, 200);
    assert.equal(rec.status, 200);
    assert.equal(rec.json.replayed.length, 3);
    assert.equal(rec.json.undone.length, 0);
    assert.equal(repAfter.status, 'synced');
    assert.equal(n2Sec201.enlisted, 17);
    assert.equal(n2Sec202.room, room);
    assert.equal(n2Sec202.capacity, 35);
    assert.equal(outboxAfter, 0);

    return {
      case_id: caseId, trial, test_id: `${caseId}-T${trial}`, duration_ms: Number(durationMs.toFixed(2)),
      pre_status: `health 503, partial (N1 #201=17/40, N2 15/40)`,
      outbox_before: outboxBefore, wal_pending_before: walBefore,
      replayed: rec.json.replayed.length, undone: rec.json.undone.length,
      outbox_after: outboxAfter, final_status: repAfter.status, result: 'PASS',
    };
  }

  if (caseId === 'FR-05') {
    await request(baseUrl, 'POST', '/recovery/replication/fail', { crashBeforeCommit: true, pauseAutoSync: true });
    const c1 = await request(baseUrl, 'POST', '/sections/201/enlist', { isolationLevel: 'READ COMMITTED' });
    const crashId = 290 + trial;
    const c2 = await request(baseUrl, 'POST', '/sections', {
      id: crashId, course_title: 'CSADPRG', section: 'S20', room: 'G500',
      schedule: 'TH 09:15-10:45', enlisted: 0, capacity: 30,
    });
    const midCp = await request(baseUrl, 'POST', '/recovery/checkpoint');
    const repBefore = (await request(baseUrl, 'GET', '/replication')).json;

    const rec = await request(baseUrl, 'POST', '/recovery/nodes/1/recover');
    const repAfter = (await request(baseUrl, 'GET', '/replication')).json;
    const n1Clean201 = await getSection(nodes[0], 201);
    const n1CleanNew = await getSection(nodes[0], crashId);
    const durationMs = performance.now() - start;

    assert.equal(c1.status, 503);
    assert.equal(c2.status, 503);
    assert.equal(midCp.json.activeTxs.length, 2);
    assert.equal(repBefore.status, 'out_of_sync');
    assert.equal(rec.status, 200);
    assert.equal(rec.json.undone.length, 2);
    assert.equal(rec.json.replayed.length, 0);
    assert.equal(repAfter.status, 'synced');
    assert.equal(n1Clean201.enlisted, 15);
    assert.equal(n1CleanNew, null);
    assert.equal(rec.json.checkpoint.activeTxs.length, 0);

    return {
      case_id: caseId, trial, test_id: `${caseId}-T${trial}`, duration_ms: Number(durationMs.toFixed(2)),
      pre_status: `503/503, mid-cp 2 active (#201=16, #${crashId} dirty)`,
      outbox_before: 0, wal_pending_before: 0,
      replayed: rec.json.replayed.length, undone: rec.json.undone.length,
      outbox_after: 0, final_status: repAfter.status, result: 'PASS',
    };
  }

  if (caseId === 'FR-06') {
    await stopNode(nodes[2]);
    const healthDead = await request(baseUrl, 'GET', '/health');
    const enlist = await request(baseUrl, 'POST', '/sections/1201/enlist', { isolationLevel: 'READ COMMITTED' });
    const earlyRec = await request(baseUrl, 'POST', '/recovery/nodes/3/recover');
    const outboxBefore = await getOutboxCount(nodes[0]);
    const walBefore = await getPendingWalCount(nodes[0]);

    await restartNode(binary, nodes[2]);
    const n3Stale = await getSection(nodes[2], 1201);
    const rec = await request(baseUrl, 'POST', '/recovery/nodes/3/recover');
    const repAfter = (await request(baseUrl, 'GET', '/replication')).json;
    const n3After = await getSection(nodes[2], 1201);
    const outboxAfter = await getOutboxCount(nodes[0]);
    const durationMs = performance.now() - start;

    assert.equal(healthDead.status, 503);
    assert.match(healthDead.text, /ECONNREFUSED/);
    assert.equal(enlist.status, 200);
    assert.equal(enlist.json.replication.error, 'ECONNREFUSED');
    assert.equal(earlyRec.status, 503);
    assert.equal(n3Stale.enlisted, 20);
    assert.equal(rec.status, 200);
    assert.equal(rec.json.replayed.length, 1);
    assert.equal(rec.json.undone.length, 0);
    assert.equal(repAfter.status, 'synced');
    assert.equal(n3After.enlisted, 21);
    assert.equal(outboxAfter, 0);

    return {
      case_id: caseId, trial, test_id: `${caseId}-T${trial}`, duration_ms: Number(durationMs.toFixed(2)),
      pre_status: `503 ECONNREFUSED, early recover 503, N3 stale 20/35`,
      outbox_before: outboxBefore, wal_pending_before: walBefore,
      replayed: rec.json.replayed.length, undone: rec.json.undone.length,
      outbox_after: outboxAfter, final_status: repAfter.status, result: 'PASS',
    };
  }

  throw new Error(`Unknown case: ${caseId}`);
}

function csvCell(value) {
  const s = String(value ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(fields, rows) {
  const header = fields.join(',');
  const lines = rows.map((row) => fields.map((f) => csvCell(row[f])).join(','));
  return `${[header, ...lines].join('\n')}\n`;
}

function buildSummary(rows) {
  return CASES.map((c) => {
    const subset = rows.filter((r) => r.case_id === c.id);
    const meanMs = subset.reduce((acc, r) => acc + r.duration_ms, 0) / subset.length;
    const passed = subset.filter((r) => r.result === 'PASS').length;
    return {
      case_id: c.id,
      scenario: c.name,
      runs: subset.length,
      passed,
      mean_duration_ms: Number(meanMs.toFixed(2)),
      replayed_per_run: subset[0].replayed,
      undone_per_run: subset[0].undone,
      final_outbox: subset[0].outbox_after,
      final_status: subset[0].final_status,
    };
  });
}

function buildMarkdown(summary, rows) {
  const lines = [
    '# Global Failure and Recovery Test Results',
    '',
    '## Summary',
    '',
    '| Case ID | Scenario | Runs | Passed | Mean ms | Replayed | Undone | Final Outbox | Final Status |',
    '|---|---|---:|---:|---:|---:|---:|---:|---|',
    ...summary.map(
      (s) =>
        `| ${s.case_id} | ${s.scenario} | ${s.runs} | ${s.passed}/${s.runs} | ${s.mean_duration_ms.toFixed(2)} | ${s.replayed_per_run} | ${s.undone_per_run} | ${s.final_outbox} | ${s.final_status} |`,
    ),
    '',
    '## Per-Run Measurements',
    '',
    '| Test ID | Duration ms | Pre-Recovery State | Outbox Before | Replayed | Undone | Outbox After | Final Status | Result |',
    '|---|---:|---|---:|---:|---:|---:|---|---|',
    ...rows.map(
      (r) =>
        `| ${r.test_id} | ${r.duration_ms.toFixed(2)} | ${r.pre_status} | ${r.outbox_before} | ${r.replayed} | ${r.undone} | ${r.outbox_after} | ${r.final_status} | ${r.result} |`,
    ),
    '',
  ];
  return lines.join('\n');
}

async function main() {
  const { values } = parseArgs({
    options: {
      mysqld: { type: 'string' },
      output: { type: 'string', default: path.join(__dirname, 'results') },
      runs: { type: 'string', default: '3' },
    },
  });

  const runs = Number.parseInt(values.runs, 10);
  if (!Number.isInteger(runs) || runs < 1) {
    throw new RangeError('--runs must be a positive integer');
  }
  const binary = mysqlBinary(values.mysqld);
  const outputDir = path.resolve(values.output);
  await mkdir(outputDir, { recursive: true });

  const runtime = await mkdtemp(path.join(__dirname, '.mysql-'));
  const schema = await readFile(path.join(__dirname, '../db/schema.sql'), 'utf8');
  const nodes = [];
  let api = null;
  let failed = false;

  try {
    console.log(`Starting 3 independent MySQL servers using ${binary}...`);
    for (let n = 1; n <= 3; n += 1) {
      const node = await startNode(binary, runtime, n, schema, nodes);
      console.log(`  Node ${n} ready on ${HOST}:${node.options.port}`);
    }
    api = await startApi(nodes);
    console.log(`API ready on ${api.baseUrl}`);

    const rows = [];
    for (let trial = 1; trial <= runs; trial += 1) {
      console.log(`\n=== Round ${trial}/${runs} ===`);
      for (const c of CASES) {
        const result = await runCase(c.id, trial, nodes, api.baseUrl, binary);
        rows.push(result);
        console.log(`  [${result.result}] ${result.test_id} (${result.duration_ms.toFixed(2)} ms)`);
      }
    }

    const summary = buildSummary(rows);
    const detailFields = [
      'case_id', 'trial', 'test_id', 'duration_ms', 'pre_status',
      'outbox_before', 'wal_pending_before', 'replayed', 'undone',
      'outbox_after', 'final_status', 'result',
    ];
    const summaryFields = [
      'case_id', 'scenario', 'runs', 'passed', 'mean_duration_ms',
      'replayed_per_run', 'undone_per_run', 'final_outbox', 'final_status',
    ];

    await writeFile(path.join(outputDir, 'measurements.csv'), toCsv(detailFields, rows), 'utf8');
    await writeFile(path.join(outputDir, 'summary.csv'), toCsv(summaryFields, summary), 'utf8');
    await writeFile(path.join(outputDir, 'summary.md'), buildMarkdown(summary, rows), 'utf8');
    console.log(`\nAll ${rows.length}/${rows.length} runs passed. Results saved to ${outputDir}`);
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    if (api) await api.stop().catch(() => {});
    await Promise.all(nodes.map((n) => stopNode(n).catch(() => {})));
    if (!failed) {
      await rm(runtime, { recursive: true, force: true }).catch(() => {});
    } else {
      console.error(`Retained temporary directory for diagnosis: ${runtime}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
