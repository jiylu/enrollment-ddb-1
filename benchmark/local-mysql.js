const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { mkdir, open, readFile, rm, writeFile } = require('node:fs/promises');
const { createRequire } = require('node:module');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const apiRequire = createRequire(path.join(__dirname, '../api/package.json'));
const { authPlugins } = apiRequire('mysql2');
const mysql = apiRequire('mysql2/promise');

const host = '127.0.0.1';
const user = 'enlistment_benchmark';
const database = 'enlistment';

async function unusedPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, host, resolve);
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

async function startNode(binary, runtime, number, schema, processes, { lockWaitSeconds, inspectLocks }) {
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
  await writeFile(initFile, [
    `ALTER USER 'root'@'localhost' IDENTIFIED BY '${randomBytes(24).toString('hex')}';`,
    `CREATE USER '${user}'@'${host}' IDENTIFIED BY '${password}';`,
    `GRANT ALL PRIVILEGES ON \`enlistment\`.* TO '${user}'@'${host}';`,
    `GRANT SHUTDOWN ON *.* TO '${user}'@'${host}';`,
    ...(inspectLocks ? [`GRANT SELECT ON performance_schema.* TO '${user}'@'${host}';`] : []),
    '',
  ].join('\n'), { flag: 'wx' });

  const server = await launch(binary, [
    ...baseArgs, '--console', `--port=${port}`, `--bind-address=${host}`, '--mysqlx=OFF',
    '--skip-log-bin', `--init-file=${initFile}`,
    ...(lockWaitSeconds ? [`--innodb-lock-wait-timeout=${lockWaitSeconds}`] : []),
  ], log);
  const options = { host, port, user, password, connectTimeout: 1_000 };
  const node = { ...server, options, conn: null };
  processes.push(node);

  const deadline = Date.now() + 45_000;
  let lastError;
  try {
    // Seed MySQL's fast-auth cache for the unmodified API using this instance's
    // own public key from disk.
    const serverPublicKey = await readFile(path.join(datadir, 'public_key.pem'), 'utf8');
    const authentication = { caching_sha2_password: authPlugins.caching_sha2_password({ serverPublicKey }) };
    while (Date.now() < deadline && server.child.exitCode === null) {
      try {
        node.conn = await mysql.createConnection({ ...options, multipleStatements: true, authPlugins: authentication });
        break;
      } catch (error) {
        lastError = error;
        if (!['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(error.code)) break;
        await delay(250);
      }
    }
  } finally {
    await rm(initFile);
  }
  if (!node.conn) {
    throw new Error(`MySQL Node ${number} did not start. See ${log}`, { cause: lastError });
  }
  await node.conn.query(schema);
  return node;
}

async function startCluster(binary, runtime, processes, options = {}) {
  const schema = await readFile(path.join(__dirname, '../db/schema.sql'), 'utf8');
  const nodes = [];
  for (let number = 1; number <= 3; number++) {
    nodes.push(await startNode(binary, runtime, number, schema, processes, options));
  }
  return nodes;
}

function apiEnvironment(nodes) {
  const env = {
    ...process.env,
    DB_TABLE: 'course_sections',
    NODE_TIMEOUT_MS: '3000',
    REPLICATION_SYNC_INTERVAL_MS: '3000',
  };
  for (const [index, { options }] of nodes.entries()) {
    const prefix = `NODE${index + 1}_`;
    Object.assign(env, {
      [prefix + 'HOST']: options.host,
      [prefix + 'PORT']: String(options.port),
      [prefix + 'USER']: options.user,
      [prefix + 'PASSWORD']: options.password,
      [prefix + 'DATABASE']: database,
    });
  }
  return env;
}

async function stopCluster(processes) {
  await Promise.all(processes.map(async ({ child, conn, exited }) => {
    if (conn) {
      const shutdown = conn.query('SHUTDOWN').catch(() => {});
      await Promise.race([shutdown, delay(5_000, undefined, { ref: false })]);
      conn.destroy();
    } else {
      child.kill();
    }
    const stopped = await Promise.race([exited, delay(10_000, null, { ref: false })]);
    if (!stopped) {
      child.kill();
      await exited;
    }
  }));
}

module.exports = { apiEnvironment, startCluster, stopCluster };
