# Member 3 enlistment benchmark

This harness compares the four transaction isolation levels through the HTTP endpoint used by the web app. It starts three independent MySQL servers and a benchmark-only API on loopback. The API loads the application's existing Express routes, database layer, and replication worker. The benchmark sends the same seat-change operation as the Enlist button, with no browser or dashboard traffic during measurement.

## Run locally

From the repository root, use Node.js with the API's dependencies installed (`cd api && npm ci` if needed) and a locally installed MySQL server binary. The harness can find a standard Windows installation or take the full executable path. It was exercised with Node.js 25.4.0 and MySQL 9.3.0 on Windows.

```powershell
node benchmark/run.js
```

Use `--mysqld` for a nonstandard installation or `--output` to choose a fresh results directory.

```powershell
node benchmark/run.js --mysqld 'C:\Program Files\MySQL\MySQL Server 9.3\bin\mysqld.exe' --output benchmark/results-rerun
node benchmark/run.js --attempts 1000 --output benchmark/results-1000-rerun
node benchmark/run.js --smoke --output benchmark/smoke-results
```

The smoke run defaults to 50 attempts, 10 virtual users, both workloads, and one repetition per isolation level. The full matrix defaults to 5,000 attempts per run. Set `--attempts` to a multiple of 50 to distribute a different fixed request count evenly at every concurrency setting. The included comparison uses 1,000 attempts per run. Use a fresh output directory for each invocation. The script reserves `measurements.csv` on startup and refuses to overwrite it.

## Database and workload

- The harness starts MySQL with `--no-defaults`, fresh data directories under `benchmark/.mysql-*`, generated credentials, loopback listeners on temporary ports, and MySQL's binary logging disabled. The application still performs its own outbox replication. The harness applies the existing `db/schema.sql` verbatim, uses only the instances it starts, and supplies explicit benchmark database settings to the API. It never resets the regular application databases.
- Before each measured run, with the previous benchmark API stopped, the harness clears the disposable sections, outbox, and recovery log on all three nodes. It inserts 50 empty sections and one warm-up section on Nodes 1 and 3, verifies the fixture and outbox state, starts a fresh API, checks all nodes' health, and performs 20 untimed enlistments on the warm-up section at `REPEATABLE READ`. After the measured run it checks the source counts, replica counts, and outboxes before the next reset.
- Each virtual user keeps one request in flight and sends an equal share of the attempts. All clients use `POST /sections/:id/enlist` with an explicit `isolationLevel` and `originNode: 1`. Same-section clients all use section 1000. Multiple-section clients each use their own section, all in Node 3's fragment. Both workloads therefore exercise the same source and replication target while varying row contention.
- The full matrix is two workloads × 10, 25, and 50 virtual users × four isolation levels × three repetitions. Isolation order rotates across repetitions. All nodes stay online and fault simulation stays off. Use a quiet machine for the run. Five database connections per node and per-section replication serialization are part of the application behavior and contribute to measured latency.
- Normal completion stops the benchmark processes and removes their temporary data. On an error, the harness stops its processes and retains the temporary directory for diagnosis. An interrupted run may leave its temporary directory behind. It contains only this run's disposable data.

## Outputs

- **`measurements.csv`** contains one row per run with verified source counts, appended as each finishes. It records whether replicas matched and how many outbox entries remained at verification. A replica that takes longer than the 15-second verification window is recorded as unconverged.
- **`summary.csv`** compares all ten metrics across isolation levels for each workload and concurrency. It reports the arithmetic mean of the per-run metrics.
- **`summary.md`** gives a readable comparison of throughput, latency, error rate, and pending outcomes. Its p95 and median columns average the run-level percentiles.

A completed request has a fully received HTTP response. Latency starts immediately before sending and ends after the response body arrives, including HTTP errors. The p95 uses the nearest-rank method. Throughput uses measured wall time, including the final in-flight requests. Successful and failed transaction counts use the confirmed increment on Node 1 and the difference between attempts and that increment. Pending counts are successful API responses that reported pending replication at response time, even if the replica caught up afterward. Error rate is the percentage of attempts without a valid enlistment acknowledgment. Timeouts, lost or malformed responses, and ambiguous HTTP errors are tracked as unknown outcomes and checked against database state. An API error during replication can occur after the source transaction commits. The harness sends no client retries.
