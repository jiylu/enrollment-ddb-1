const { fork } = require('node:child_process');
const { existsSync, readdirSync } = require('node:fs');
const { appendFile, mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { parseArgs } = require('node:util');
const { apiEnvironment, startCluster, stopCluster } = require('./local-mysql');

const levels = ['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'];
const workloads = ['same-section', 'multiple-section'];
const sectionIds = Array.from({ length: 50 }, (_, i) => 1000 + i);
const warmupId = 1050;
const metrics = [
  'completed_requests', 'successful_transactions', 'failed_transactions', 'pending_replication',
  'requests_per_second', 'successful_transactions_per_second', 'average_response_ms',
  'median_response_ms', 'p95_response_ms', 'error_rate_pct',
];
const detailFields = [
  'workload', 'virtual_users', 'isolation_level', 'repetition', 'attempts', 'duration_seconds',
  ...metrics, 'http_successes', 'http_errors', 'unknown_responses',
  'replica_converged', 'outbox_entries_at_verification',
];

function mysqlBinary(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.platform === 'win32' && process.env.ProgramFiles) {
    const parent = path.join(process.env.ProgramFiles, 'MySQL');
    if (existsSync(parent)) {
      const candidates = readdirSync(parent).map((name) => path.join(parent, name, 'bin', 'mysqld.exe'));
      const installed = candidates.reverse().find(existsSync);
      if (installed) return installed;
    }
  }
  throw new Error('Specify the absolute path to the installed MySQL server binary with --mysqld.');
}

async function seed(nodes, capacity) {
  for (const [index, { conn }] of nodes.entries()) {
    await conn.query('TRUNCATE TABLE replication_outbox');
    await conn.query('TRUNCATE TABLE recovery_log');
    await conn.query('TRUNCATE TABLE course_sections');
    if (index === 1) continue;
    const rows = [...sectionIds, warmupId].map((id) => [id, 'Benchmark course', 'BENCH', 'BENCH', 'BENCH', 0, capacity]);
    await conn.query(
      'INSERT INTO course_sections (id, course_title, section, room, schedule, enlisted, capacity) VALUES ?',
      [rows],
    );
  }
}

async function snapshot(nodes) {
  return Promise.all(nodes.map(async ({ conn }) => {
    const [[rows], [[{ pending }]]] = await Promise.all([
      conn.query('SELECT id, enlisted, capacity FROM course_sections ORDER BY id'),
      conn.query('SELECT COUNT(*) AS pending FROM replication_outbox'),
    ]);
    return { rows, pending: Number(pending) };
  }));
}

function matchingReplicas([central, fragmentA, fragmentB], capacity) {
  const expected = [...sectionIds, warmupId];
  return central.rows.length === expected.length && fragmentA.rows.length === 0
    && fragmentB.rows.length === expected.length
    && central.rows.every((row, index) => {
      const replica = fragmentB.rows[index];
      return row.id === expected[index] && row.id === replica.id
        && row.enlisted === replica.enlisted && row.capacity === capacity && replica.capacity === capacity;
    });
}

function launchApi(env) {
  const child = fork(path.join(__dirname, 'local-api.js'), { env, windowsHide: true });
  const exited = new Promise((resolve) => {
    child.once('error', resolve);
    child.once('exit', resolve);
  });
  const ready = Promise.race([
    new Promise((resolve) => child.once('message', (port) => resolve(`http://127.0.0.1:${port}`))),
    exited.then(() => { throw new Error('Benchmark API exited before listening'); }),
    delay(10_000, undefined, { ref: false }).then(() => { throw new Error('Benchmark API did not start'); }),
  ]);
  return { child, exited, ready };
}

async function stopApi({ child, exited }) {
  if (child.connected) child.disconnect();
  const closed = await Promise.race([exited.then(() => true), delay(5_000, false, { ref: false })]);
  if (!closed) {
    child.kill();
    await exited;
  }
}

async function enlist(base, id, isolationLevel) {
  const started = performance.now();
  let response;
  let body;
  let elapsed;
  try {
    response = await fetch(`${base}/sections/${id}/enlist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isolationLevel, originNode: 1 }),
      signal: AbortSignal.timeout(90_000),
    });
    const text = await response.text();
    elapsed = performance.now() - started;
    body = JSON.parse(text);
  } catch {
    return { id, elapsed, success: false, pending: false, unknown: true };
  }
  const success = response.status === 200 && body?.status === 'enlisted'
    && body.id === id && body.nodeId === 1 && body.isolationLevel === isolationLevel;
  // The endpoint executes replication after the source commit, so even a
  // lock-related 503 can leave a committed enlistment.
  const knownRejection = [400, 404, 409].includes(response.status);
  return {
    id,
    elapsed,
    success,
    pending: success && body.replication?.status === 'pending',
    unknown: !success && !knownRejection,
  };
}

async function measure(base, workload, users, level, attempts) {
  const started = performance.now();
  const batches = await Promise.all(Array.from({ length: users }, async (_, index) => {
    const id = sectionIds[workload === 'same-section' ? 0 : index];
    const samples = [];
    for (let i = 0; i < attempts / users; i++) {
      samples.push(await enlist(base, id, level));
    }
    return samples;
  }));
  return { samples: batches.flat(), seconds: (performance.now() - started) / 1_000 };
}

async function reconcile(nodes, samples, capacity) {
  const expected = new Map(sectionIds.map((id) => [id, { successes: 0, unknown: 0 }]));
  for (const sample of samples) {
    const count = expected.get(sample.id);
    count.successes += Number(sample.success);
    count.unknown += Number(sample.unknown);
  }
  const unknown = samples.some((sample) => sample.unknown);
  let previous;
  let verification;
  const deadline = Date.now() + 15_000;
  do {
    const state = await snapshot(nodes);
    const [central] = state;
    const outboxEntries = state.reduce((total, node) => total + node.pending, 0);
    const sourceValid = central.rows.length === sectionIds.length + 1
      && central.rows.every(({ id, enlisted }) => {
        if (id === warmupId) return enlisted === 20;
        const count = expected.get(id);
        return count && enlisted >= count.successes && enlisted <= count.successes + count.unknown;
      });
    if (sourceValid) {
      const counts = central.rows.slice(0, -1).map((row) => row.enlisted);
      const key = counts.join(',');
      const converged = outboxEntries === 0 && matchingReplicas(state, capacity);
      if (!unknown || previous === key) {
        verification = {
          commits: counts.reduce((total, count) => total + count, 0),
          replica_converged: converged,
          outbox_entries_at_verification: outboxEntries,
        };
        if (converged) return verification;
      } else {
        verification = undefined;
      }
      previous = key;
    } else {
      verification = undefined;
      previous = undefined;
    }
    if (Date.now() >= deadline) break;
    await delay(3_000);
  } while (true);
  if (verification) return verification;
  const [[{ observed }]] = await nodes[0].conn.query(
    'SELECT SUM(enlisted) AS observed FROM course_sections WHERE id <> ?', [warmupId],
  );
  const acknowledged = samples.filter((sample) => sample.success).length;
  const uncertain = samples.filter((sample) => sample.unknown).length;
  throw new Error(`Source validation failed: ${observed} enrollments, ${acknowledged} acknowledgments, ${uncertain} unknown responses.`);
}

function summarize(samples, seconds, commits) {
  const times = samples.map((row) => row.elapsed).filter(Number.isFinite).sort((a, b) => a - b);
  const n = times.length;
  const midpoint = Math.floor(n / 2);
  const median = n % 2 ? times[midpoint] : (times[midpoint - 1] + times[midpoint]) / 2;
  const successes = samples.filter((row) => row.success).length;
  return {
    attempts: samples.length,
    duration_seconds: seconds,
    completed_requests: n,
    successful_transactions: commits,
    failed_transactions: samples.length - commits,
    pending_replication: samples.filter((row) => row.pending).length,
    requests_per_second: n / seconds,
    successful_transactions_per_second: commits / seconds,
    average_response_ms: times.reduce((total, ms) => total + ms, 0) / n,
    median_response_ms: median,
    p95_response_ms: times[Math.ceil(n * 0.95) - 1],
    error_rate_pct: 100 * (samples.length - successes) / samples.length,
    http_successes: successes,
    http_errors: n - successes,
    unknown_responses: samples.filter((row) => row.unknown).length,
  };
}

function csvRow(fields, row) {
  return fields.map((field) => {
    const value = row[field];
    if (typeof value !== 'number') return value ?? '';
    if (!Number.isFinite(value)) return '';
    return Number.isInteger(value) ? String(value) : value.toFixed(4);
  }).join(',') + '\n';
}

function comparison(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.workload}/${row.virtual_users}/${row.isolation_level}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.values()].map((runs) => {
    const [{ workload, virtual_users, isolation_level }] = runs;
    const result = { workload, virtual_users, isolation_level, runs: runs.length };
    for (const metric of metrics) {
      const values = runs.map((row) => row[metric]).filter(Number.isFinite);
      result[metric] = values.reduce((sum, value) => sum + value, 0) / values.length;
    }
    return result;
  }).sort((a, b) => workloads.indexOf(a.workload) - workloads.indexOf(b.workload)
    || a.virtual_users - b.virtual_users || levels.indexOf(a.isolation_level) - levels.indexOf(b.isolation_level));
}

async function writeComparison(output, rows) {
  const groups = comparison(rows);
  const fields = ['workload', 'virtual_users', 'isolation_level', 'runs', ...metrics];
  await writeFile(path.join(output, 'summary.csv'), fields.join(',') + '\n' + groups.map((row) => csvRow(fields, row)).join(''));
  const table = [
    '| Workload | VUs | Isolation level | Runs | Requests/s | Commits/s | Median ms | p95 ms | Error % | Pending |',
    '|---|---:|---|---:|---:|---:|---:|---:|---:|---:|',
    ...groups.map((row) => {
      const metricCells = ['requests_per_second', 'successful_transactions_per_second', 'median_response_ms',
        'p95_response_ms', 'error_rate_pct', 'pending_replication']
        .map((key) => Number.isFinite(row[key]) ? row[key].toFixed(2) : '—');
      return `| ${[row.workload, row.virtual_users, row.isolation_level, row.runs, ...metricCells].join(' | ')} |`;
    }),
  ];
  await writeFile(path.join(output, 'summary.md'), '# Isolation-level comparison\n\nEach metric is the mean of its per-run values.\n\n' + table.join('\n') + '\n');
}

async function main() {
  const { values } = parseArgs({ options: {
    mysqld: { type: 'string' },
    smoke: { type: 'boolean' },
    output: { type: 'string' },
    attempts: { type: 'string' },
  } });
  const binary = mysqlBinary(values.mysqld);
  const attempts = values.attempts === undefined ? (values.smoke ? 50 : 5_000) : Number(values.attempts);
  if (!Number.isSafeInteger(attempts) || attempts < 50 || attempts > 0xffffffff - 20 || attempts % 50 !== 0) {
    throw new Error('--attempts must be a positive multiple of 50 within the section capacity range.');
  }
  const users = values.smoke ? [10] : [10, 25, 50];
  const repetitions = values.smoke ? 1 : 3;
  const capacity = attempts + 20;
  const output = path.resolve(values.output || path.join(__dirname, 'results'));
  const measurements = path.join(output, 'measurements.csv');
  await mkdir(output, { recursive: true });
  await writeFile(measurements, detailFields.join(',') + '\n', { flag: 'wx' });
  const runtime = await mkdtemp(path.join(__dirname, '.mysql-'));
  const processes = [];
  const rows = [];
  let completed = false;
  try {
    const nodes = await startCluster(binary, runtime, processes);
    const env = apiEnvironment(nodes);
    for (let rep = 0; rep < repetitions; rep++) {
      for (const workload of workloads) {
        for (const concurrency of users) {
          for (let offset = 0; offset < levels.length; offset++) {
            const level = levels[(offset + rep) % levels.length];
            await seed(nodes, capacity);
            const baseline = await snapshot(nodes);
            if (!matchingReplicas(baseline, capacity)
              || baseline.some((node) => node.pending || node.rows.some((row) => row.enlisted !== 0))) {
              throw new Error('Benchmark baseline failed validation.');
            }
            const api = launchApi(env);
            try {
              const base = await api.ready;
              const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(10_000) });
              await health.text();
              if (!health.ok) throw new Error('Benchmark API reported an unhealthy cluster.');
              for (let i = 0; i < 20; i++) {
                const warmup = await enlist(base, warmupId, 'REPEATABLE READ');
                if (!warmup.success || warmup.pending) throw new Error('Warm-up did not commit and replicate.');
              }
              const { samples, seconds } = await measure(base, workload, concurrency, level, attempts);
              const { commits, ...verification } = await reconcile(nodes, samples, capacity);
              const row = { workload, virtual_users: concurrency, isolation_level: level,
                repetition: rep + 1, ...summarize(samples, seconds, commits), ...verification };
              rows.push(row);
              await appendFile(measurements, csvRow(detailFields, row));
              if (!verification.replica_converged) console.warn('Replica did not converge within the verification window.');
              console.log(`[${rows.length}/${workloads.length * users.length * levels.length * repetitions}] ${workload}, ${concurrency} VUs, ${level}, repetition ${rep + 1}: ${row.requests_per_second.toFixed(1)} req/s`);
            } finally {
              await stopApi(api);
            }
          }
        }
      }
    }
    await writeComparison(output, rows);
    completed = true;
    console.log(`Results written to ${output}`);
  } finally {
    await stopCluster(processes);
    if (completed && path.dirname(runtime) === __dirname && path.basename(runtime).startsWith('.mysql-')) {
      await rm(runtime, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } else {
      console.error(`MySQL data and diagnostics retained at ${runtime}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
