# Enlistment DDB

Three-node distributed course-enlistment database with an Express API (`api/`) and a React + Tailwind dashboard (`web/`).

- **Node 1 (Central):** stores every course section.
- **Node 2 (Fragment A):** stores sections with `id < 1000`.
- **Node 3 (Fragment B):** stores sections with `id >= 1000`.

## Project structure

```text
api/   Express backend (MySQL pools, CRUD, failover reads, replication check)
web/   React + Vite + Tailwind CSS dashboard
db/    MySQL schema (schema.sql)
```

## Prerequisites

- Node.js 18+
- Three MySQL instances (Node 1, Node 2, Node 3)

## Setup

1. **Initialize the database** by running [db/schema.sql](db/schema.sql) on all three MySQL nodes.

2. **Configure environment variables:**
   ```bash
   cp .env.example .env
   ```
   Edit `.env` with the host, port, user, password, and database for Nodes 1–3 (`WEB_PORT` defaults to `3000`, `API_PORT` defaults to `3001`).

3. **Install dependencies:**
   ```bash
   npm install
   npm --prefix web install
   ```

## Run

Start the backend and frontend in two separate terminals from the project root:

```bash
# Terminal 1 — Express API (http://localhost:3001)
npm run api
```

```bash
# Terminal 2 — React + Tailwind UI (http://localhost:3000)
npm run web
```

Open `http://localhost:3000` in your browser.

### Other scripts

```bash
npm run api:dev      # API with auto-reload on file changes
npm run web:build    # Production frontend build (outputs to web/dist/)
npm run web:preview  # Preview the production frontend build
npm test             # Run API unit tests (mocked cluster, no DB required)
```

## API endpoints

Base URL: `http://localhost:3001` (or `API_PORT` from `.env`)

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Pings all three nodes (`200 healthy` or `503 unhealthy`) |
| `GET` | `/dashboard` | Node health, replication status, totals, and all sections with storage nodes |
| `GET` | `/replication` | Cross-node replication status (`Node 1 ↔ Node 2`, `Node 1 ↔ Node 3`) |
| `GET` | `/sections` | All sections with `stored_on` node IDs (falls back to Node 2 + 3 if Node 1 is down) |
| `POST` | `/sections` | Commits a new section on Node 1 and syncs to its target fragment (queues via outbox if offline) |
| `PUT` | `/sections/:id` | Updates course metadata (`course_title`, `section`, `room`, `schedule`, `capacity`) on Node 1 without overwriting `enlisted`, and syncs to its target fragment |
| `DELETE` | `/sections/:id` | Deletes a section on Node 1 and syncs deletion to its target fragment |
| `POST` | `/sections/:id/enlist` | Atomically increments `enlisted` on Node 1 (`SELECT ... FOR UPDATE`), hands off to the target fragment via outbox, and reports `replication.status` (`synced` or `pending`) |
| `POST` | `/sections/:id/withdraw` | Atomically decrements `enlisted` on Node 1 (`SELECT ... FOR UPDATE`), hands off to the target fragment via outbox, and reports `replication.status` (`synced` or `pending`) |
