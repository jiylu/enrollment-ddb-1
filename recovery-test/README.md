# Global Failure and Recovery Test Suite

Automated 3x evaluation harness for Step 4 (Global Failure and Recovery), modeled on `benchmark/run.js`. It launches three independent temporary MySQL servers using `db/schema.sql` verbatim and forks `benchmark/local-api.js` (which runs the unmodified Express API routes, database layer, and background outbox worker) on loopback. It never touches the regular application or cloud databases.

## Run locally

From the repository root (requires Node.js 18+, `cd api && npm ci`, and a local MySQL server binary):

```powershell
node recovery-test/run.js
```

Options:
- `--runs <n>` — repetitions per test case (default: `3`)
- `--mysqld <path>` — explicit path to `mysqld.exe` (auto-detected under `C:\Program Files\MySQL` by default)
- `--output <dir>` — output directory for `measurements.csv`, `summary.csv`, and `summary.md` (default: `recovery-test/results`)

```powershell
node recovery-test/run.js --runs 3 --output recovery-test/results-rerun
```

## Covered Test Cases

- **FR-01:** Fragment → Central replication failure (`toCentral = true`) and Node 1 recovery
- **FR-02:** Central node (Node 1) failure, automatic read/write failover across both fragments, and Node 1 recovery
- **FR-03:** Central → Fragment replication failure (`toFragment = true`) and Node 3 recovery
- **FR-04:** Fragment node (Node 2) failure with concurrent `READ COMMITTED` enlistments and Node 2 recovery
- **FR-05 (Supplemental):** Mid-transaction crash before commit (`crashBeforeCommit = true`), mid-crash checkpoint retention, and reverse-order Undo rollback
- **FR-06 (Supplemental):** Physical MySQL process `SHUTDOWN` and restart on Node 3 (`ECONNREFUSED`, premature recovery liveness guard, and durable replay)
