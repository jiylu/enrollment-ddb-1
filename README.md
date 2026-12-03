# Enlistment DDB

Three-node distributed course-enlistment database with an Express API (`api/`) and a React + Tailwind dashboard (`web/`). Each app is an independent Node project with its own dependencies and build.

- **Node 1 (Central):** stores every course section.
- **Node 2 (Fragment A):** stores sections with `id < 1000`.
- **Node 3 (Fragment B):** stores sections with `id >= 1000`.

## Project structure

```text
api/   Express backend (Render-ready; own package.json & .env.example)
web/   React + Vite + Tailwind CSS dashboard (Vercel-ready; own package.json & .env.example)
db/    MySQL schema (schema.sql)
```

## Prerequisites

- Node.js 18+
- Three MySQL instances (Node 1, Node 2, Node 3)

## Local development

1. **Initialize the database** by running [db/schema.sql](db/schema.sql) on all three MySQL nodes.

2. **API (`api/`):**
   ```bash
   cd api
   cp .env.example .env   # edit with MySQL hosts, ports, users, passwords, databases
   npm install
   npm start              # or: npm run dev (auto-reload), npm test (mocked unit tests)
   ```

3. **Frontend (`web/`):**
   ```bash
   cd web
   cp .env.example .env   # optional; defaults to http://localhost:3001
   npm install
   npm run dev            # or: npm run build, npm run preview
   ```

Open `http://localhost:3000` in your browser.

## Deployment

### Backend on Render (`api/`)

Create a Web Service pointed at this repo with:

- **Root Directory:** `api`
- **Build Command:** `npm ci --omit=dev`
- **Start Command:** `npm start`
- **Health Check Path:** `/healthz` (stays `200 ok` even when a MySQL node is taken offline for failover tests)

Set the `NODE1_*`, `NODE2_*`, and `NODE3_*` environment variables (and optionally `CORS_ORIGIN` to your Vercel URL once deployed; defaults to `*`). Render injects `PORT` automatically.

### Frontend on Vercel (`web/`)

Import the repo in Vercel and set:

- **Root Directory:** `web` (Vercel reads [web/vercel.json](web/vercel.json): `npm run build` -> `dist`)
- **Environment Variable:** `VITE_API_URL=https://<your-render-service>.onrender.com`

## API endpoints

Base URL: `http://localhost:3001` locally, or your Render service URL in production.

| Method | Path | Description |
|---|---|---|
| `GET` | `/healthz` | Process liveness probe (`200 ok`, independent of MySQL node status) |
| `GET` | `/health` | Pings all three nodes (`200 healthy` or `503 unhealthy`) |
| `GET` | `/dashboard` | Node health, replication status, totals, and all sections with storage nodes |
| `GET` | `/replication` | Cross-node replication status (`Node 1 ↔ Node 2`, `Node 1 ↔ Node 3`) |
| `GET` | `/sections` | All sections with `stored_on` node IDs (falls back to Node 2 + 3 if Node 1 is down) |
| `POST` | `/sections` | Commits a new section on Node 1 and syncs to its target fragment (queues via outbox if offline) |
| `PUT` | `/sections/:id` | Updates course metadata (`course_title`, `section`, `room`, `schedule`, `capacity`) on Node 1 without overwriting `enlisted`, and syncs to its target fragment |
| `DELETE` | `/sections/:id` | Deletes a section on Node 1 and syncs deletion to its target fragment |
| `POST` | `/sections/:id/enlist` | Atomically increments `enlisted` on Node 1 (`SELECT ... FOR UPDATE`), hands off to the target fragment via outbox, and reports `replication.status` (`synced` or `pending`) |
| `POST` | `/sections/:id/withdraw` | Atomically decrements `enlisted` on Node 1 (`SELECT ... FOR UPDATE`), hands off to the target fragment via outbox, and reports `replication.status` (`synced` or `pending`) |
