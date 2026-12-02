import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE, deleteSection, fetchDashboard } from './api';
import EnlistmentPanel from './components/EnlistmentPanel';
import RecoveryPanel from './components/RecoveryPanel';
import SectionModal from './components/SectionModal';

const REFRESH_MS = 15000;
const REQUEST_TIMEOUT_MS = 12000;
const PAGE_SIZE = 50;

const OVERALL_TEXT = {
  healthy: 'All nodes online',
  degraded: 'Degraded · data complete',
  partial: 'Partial data',
  down: 'Database unavailable',
};

const REPLICATION_TEXT = {
  synced: 'All fragments in sync',
  out_of_sync: 'Out of sync',
  partial: 'Partially verified',
  unavailable: 'Replication check unavailable',
};

const PAIR_STATE_TEXT = {
  synced: 'Synced',
  out_of_sync: 'Out of sync',
  unavailable: 'Unavailable',
};

const numberFmt = new Intl.NumberFormat();
const clockFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });

function pillClasses(state) {
  if (state === 'healthy' || state === 'online' || state === 'synced') {
    return 'border-[#b6dcc5] bg-[#e7f4ec] text-[#1b7a46] dark:border-[#24513a] dark:bg-[#12281d] dark:text-[#6fd3a2]';
  }
  if (state === 'degraded' || state === 'partial' || state === 'unavailable') {
    return 'border-[#efd3a3] bg-[#fdf3e2] text-[#8a5300] dark:border-[#5a4320] dark:bg-[#2b2112] dark:text-[#f0b85c]';
  }
  if (state === 'down' || state === 'offline' || state === 'out_of_sync') {
    return 'border-[#f0c1bd] bg-[#fcebea] text-[#b3261e] dark:border-[#5e2c28] dark:bg-[#2e1614] dark:text-[#ff8a80]';
  }
  return 'border-[#dce2dd] bg-[#eef1ef] text-[#6b7770] dark:border-[#2a3430] dark:bg-[#1f2824] dark:text-[#8d9a93]';
}

function toneTextClass(state) {
  if (state === 'online' || state === 'synced') return 'text-[#1b7a46] dark:text-[#6fd3a2]';
  if (state === 'unavailable' || state === 'partial') return 'text-[#8a5300] dark:text-[#f0b85c]';
  if (state === 'offline' || state === 'out_of_sync') return 'text-[#b3261e] dark:text-[#ff8a80]';
  return 'text-[#6b7770] dark:text-[#8d9a93]';
}

function formatNodeList(ids) {
  const names = [];
  for (const id of ids) {
    names.push(`Node ${id}`);
  }
  if (names.length <= 1) return names[0] || '';
  const last = names.pop();
  return `${names.join(', ')} and ${last}`;
}

function formatReplicationDetail(pair) {
  if (pair.status === 'unavailable') {
    const reason = pair.reason || 'Node unreachable';
    return pair.pendingCount > 0 ? `${reason} · ${pair.pendingCount} pending sync` : reason;
  }
  if (pair.status === 'synced') {
    return `${numberFmt.format(pair.fragmentCount)} / ${numberFmt.format(pair.centralCount)} rows match`;
  }

  const parts = [];
  if (pair.missingOnFragment > 0) parts.push(`${pair.missingOnFragment} missing on Node ${pair.fragmentNode}`);
  if (pair.missingOnCentral > 0) parts.push(`${pair.missingOnCentral} missing on Node ${pair.centralNode}`);
  if (pair.mismatched > 0) parts.push(`${pair.mismatched} mismatched`);
  return parts.join(' · ');
}

function filterSections(sections, query) {
  const q = query.trim().toLowerCase();
  if (!q) return sections;

  const matched = [];
  for (const s of sections) {
    const nodeNames = [];
    for (const id of s.storedOn || []) {
      nodeNames.push(`node ${id}`);
    }
    const haystack = `${s.id} ${s.courseTitle} ${s.room} ${s.time} ${s.section} ${nodeNames.join(' ')}`.toLowerCase();
    if (haystack.includes(q)) {
      matched.push(s);
    }
  }
  return matched;
}

export default function App() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [alert, setAlert] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingSection, setEditingSection] = useState(null);

  const loadRef = useRef(null);
  const timerRef = useRef(null);

  const load = useCallback(() => {
    if (loadRef.current) return loadRef.current;
    setLoading(true);

    loadRef.current = (async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      try {
        const result = await fetchDashboard(controller.signal);
        setData(result);
        setAlert('');
        return result;
      } catch (err) {
        const reason =
          err.name === 'AbortError'
            ? 'The API server took too long to answer.'
            : `The API server (${API_BASE}) could not be reached.`;
        setAlert(`${reason} Showing the last data received. Retrying every ${REFRESH_MS / 1000} seconds.`);
        return null;
      } finally {
        clearTimeout(timeout);
        loadRef.current = null;
        setLoading(false);
        clearTimeout(timerRef.current);
        timerRef.current = setTimeout(load, REFRESH_MS);
      }
    })();

    return loadRef.current;
  }, []);

  async function refreshAfterEnlistment() {
    // A dashboard request that started before the writes might return the old count.
    await loadRef.current;
    return load();
  }

  useEffect(() => {
    load();

    function onVisibilityChange() {
      if (document.visibilityState === 'visible') {
        load();
      } else {
        clearTimeout(timerRef.current);
      }
    }

    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      clearTimeout(timerRef.current);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [load]);

  function openAddModal() {
    setEditingSection(null);
    setModalOpen(true);
  }

  function openEditModal(section) {
    setEditingSection(section);
    setModalOpen(true);
  }

  async function handleDelete(section) {
    const confirmed = window.confirm(
      `Delete section #${section.id} (${section.courseTitle} ${section.section}) from Node 1 and its fragment?`,
    );
    if (!confirmed) return;

    try {
      const msg = await deleteSection(section.id);
      setAlert('');
      setNotice(msg.trim());
      await load();
    } catch (err) {
      setAlert(`Could not delete section #${section.id}: ${err.message}`);
    }
  }

  const overallState = data ? data.overall : alert ? 'down' : 'loading';
  const overallLabel = data
    ? OVERALL_TEXT[data.overall] || data.overall
    : alert
      ? 'API unreachable'
      : 'Checking nodes…';

  const replication = data ? data.replication : null;
  const replicationState = replication ? replication.status : alert ? 'unavailable' : 'loading';
  const replicationLabel = replication
    ? REPLICATION_TEXT[replication.status] || replication.status
    : alert
      ? 'Unavailable'
      : 'Checking…';

  const sections = data ? data.sections : [];
  const filtered = filterSections(sections, query);
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const start = safePage * PAGE_SIZE;
  const end = Math.min(start + PAGE_SIZE, filtered.length);
  const pageRows = filtered.slice(start, end);

  let sourceText = '';
  let sourcePartial = false;
  if (data) {
    const from = data.source.nodes;
    if (from.length === 0) {
      sourceText = 'No node could be read, so no totals are available.';
      sourcePartial = true;
    } else if (!data.source.complete) {
      sourceText = `Only ${formatNodeList(from)} could be read. Totals and sections cover that fragment only.`;
      sourcePartial = true;
    } else if (from.length === 1 && from[0] === 1) {
      sourceText = 'Read from Node 1 (central node).';
    } else {
      sourceText = `Node 1 is unreachable. Read from ${formatNodeList(from)} combined.`;
    }
  }

  const down = data && data.overall === 'down';

  return (
    <div className="min-h-screen">
      <header className="border-b border-[#dce2dd] bg-white dark:border-[#2a3430] dark:bg-[#161d19]">
        <div className="mx-auto flex max-w-[1200px] flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-4 sm:px-6">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Course Enlistment</h1>
            <p className="mt-0.5 text-sm text-[#55625a] dark:text-[#9aa8a0]">Distributed database · 3 nodes</p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <span
              role="status"
              aria-live="polite"
              className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-sm font-semibold transition-colors ${pillClasses(overallState)}`}
            >
              <span className="h-2 w-2 shrink-0 rounded-full bg-current" aria-hidden="true" />
              <span>{overallLabel}</span>
            </span>

            {data && (
              <span className="text-xs tabular-nums text-[#55625a] dark:text-[#9aa8a0]">
                Updated {clockFmt.format(new Date(data.checkedAt))}
              </span>
            )}

            <button
              type="button"
              onClick={load}
              disabled={loading}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[#1d6b45] bg-[#1d6b45] px-3.5 py-1.5 text-sm font-semibold text-white transition hover:bg-[#175838] disabled:cursor-not-allowed disabled:opacity-55 dark:border-[#4fb985] dark:bg-[#4fb985] dark:text-[#08130d] dark:hover:bg-[#3ea875]"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={loading ? 'animate-spin' : ''}
              >
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
              <span>Refresh</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto grid max-w-[1200px] gap-8 px-4 pt-7 pb-12 sm:px-6">
        {alert && (
          <div
            role="alert"
            className="rounded-[10px] border border-[#f0c1bd] bg-[#fcebea] px-4 py-3 text-sm font-medium text-[#b3261e] dark:border-[#5e2c28] dark:bg-[#2e1614] dark:text-[#ff8a80]"
          >
            {alert}
          </div>
        )}

        {notice && (
          <div
            role="status"
            className="flex items-center justify-between gap-3 rounded-[10px] border border-[#b6dcc5] bg-[#e7f4ec] px-4 py-2.5 text-sm font-medium text-[#1b7a46] dark:border-[#24513a] dark:bg-[#12281d] dark:text-[#6fd3a2]"
          >
            <span>{notice}</span>
            <button
              type="button"
              onClick={() => setNotice('')}
              className="cursor-pointer text-xs font-semibold underline"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Nodes */}
        <section aria-labelledby="nodes-heading">
          <h2 id="nodes-heading" className="mb-2.5 text-sm font-semibold text-[#55625a] dark:text-[#9aa8a0]">
            Nodes
          </h2>
          <ul className="grid grid-cols-1 divide-y divide-[#dce2dd] overflow-hidden rounded-[10px] border border-[#dce2dd] bg-white shadow-sm md:grid-cols-3 md:divide-x md:divide-y-0 dark:divide-[#2a3430] dark:border-[#2a3430] dark:bg-[#161d19]">
            {data
              ? data.nodes.map((node) => {
                  const state = node.online ? 'online' : 'offline';
                  let metaText = node.error || 'No response';
                  if (node.online) {
                    metaText =
                      typeof node.rowCount === 'number'
                        ? `${numberFmt.format(node.rowCount)} rows · ${node.latencyMs} ms`
                        : `${node.latencyMs} ms`;
                  }
                  return (
                    <li key={node.id} className="grid min-h-[76px] grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 px-5 py-4">
                      <span className="font-semibold">{node.name}</span>
                      <span className={`inline-flex items-center gap-1.5 text-sm font-semibold ${toneTextClass(state)}`}>
                        <span className="h-2 w-2 rounded-full bg-current" aria-hidden="true" />
                        {node.online ? 'Online' : 'Offline'}
                      </span>
                      <span className="text-sm text-[#55625a] dark:text-[#9aa8a0]">{node.label}</span>
                      <span
                        title={!node.online && node.error ? node.error : undefined}
                        className={`max-w-[18ch] justify-self-end truncate text-xs tabular-nums ${
                          node.online ? 'text-[#55625a] dark:text-[#9aa8a0]' : 'text-[#b3261e] dark:text-[#ff8a80]'
                        }`}
                      >
                        {metaText}
                      </span>
                    </li>
                  );
                })
              : [1, 2, 3].map((id) => (
                  <li key={id} className="grid min-h-[76px] items-center gap-2 px-5 py-4">
                    <span className="font-semibold">Node {id}</span>
                    <span className="block h-3 w-3/4 animate-pulse rounded bg-[#e6eae7] dark:bg-[#222c27]" />
                  </li>
                ))}
          </ul>
        </section>

        {/* Replication status */}
        <section aria-labelledby="replication-heading">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <h2 id="replication-heading" className="text-base font-semibold">
              Replication status
            </h2>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${pillClasses(replicationState)}`}
            >
              <span className="h-2 w-2 rounded-full bg-current" aria-hidden="true" />
              <span>{replicationLabel}</span>
            </span>
          </div>

          <ul className="grid grid-cols-1 divide-y divide-[#dce2dd] overflow-hidden rounded-[10px] border border-[#dce2dd] bg-white shadow-sm md:grid-cols-2 md:divide-x md:divide-y-0 dark:divide-[#2a3430] dark:border-[#2a3430] dark:bg-[#161d19]">
            {replication
              ? replication.pairs.map((pair) => (
                  <li key={pair.fragmentNode} className="grid min-h-[76px] grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 px-5 py-4">
                    <span className="font-semibold">{pair.label}</span>
                    <span className={`inline-flex items-center gap-1.5 text-sm font-semibold ${toneTextClass(pair.status)}`}>
                      <span className="h-2 w-2 rounded-full bg-current" aria-hidden="true" />
                      {PAIR_STATE_TEXT[pair.status] || pair.status}
                    </span>
                    <span
                      className={`text-sm ${
                        pair.status === 'out_of_sync'
                          ? 'text-[#b3261e] dark:text-[#ff8a80]'
                          : 'text-[#55625a] dark:text-[#9aa8a0]'
                      }`}
                    >
                      {formatReplicationDetail(pair)}
                    </span>
                    <span className="justify-self-end text-xs tabular-nums text-[#55625a] dark:text-[#9aa8a0]">
                      {pair.rule}
                    </span>
                  </li>
                ))
              : [1, 2].map((i) => (
                  <li key={i} className="flex min-h-[76px] items-center px-5 py-4">
                    <span className="block h-3 w-3/4 animate-pulse rounded bg-[#e6eae7] dark:bg-[#222c27]" />
                  </li>
                ))}
          </ul>
        </section>

        {/* Totals */}
        <section aria-labelledby="totals-heading">
          <h2 id="totals-heading" className="mb-2.5 text-sm font-semibold text-[#55625a] dark:text-[#9aa8a0]">
            Totals
          </h2>
          <dl className="grid grid-cols-1 divide-y divide-[#dce2dd] rounded-[10px] border border-[#dce2dd] bg-white shadow-sm md:grid-cols-3 md:divide-x md:divide-y-0 dark:divide-[#2a3430] dark:border-[#2a3430] dark:bg-[#161d19]">
            <div className="flex items-baseline justify-between px-5 py-4 md:block">
              <dt className="text-sm text-[#55625a] dark:text-[#9aa8a0]">Course sections</dt>
              <dd className="mt-0.5 text-2xl font-semibold tracking-tight tabular-nums md:text-[1.75rem]">
                {data ? (down ? '—' : numberFmt.format(data.summary.totalSections)) : '—'}
              </dd>
            </div>
            <div className="flex items-baseline justify-between px-5 py-4 md:block">
              <dt className="text-sm text-[#55625a] dark:text-[#9aa8a0]">Enlisted students</dt>
              <dd className="mt-0.5 text-2xl font-semibold tracking-tight tabular-nums md:text-[1.75rem]">
                {data ? (down ? '—' : numberFmt.format(data.summary.totalEnlisted)) : '—'}
              </dd>
            </div>
            <div className="flex items-baseline justify-between px-5 py-4 md:block">
              <dt className="text-sm text-[#55625a] dark:text-[#9aa8a0]">Available slots</dt>
              <dd className="mt-0.5 text-2xl font-semibold tracking-tight tabular-nums md:text-[1.75rem]">
                {data ? (down ? '—' : numberFmt.format(data.summary.totalAvailable)) : '—'}
              </dd>
            </div>
          </dl>
          {sourceText && (
            <p
              className={`mt-2 px-0.5 text-xs ${
                sourcePartial ? 'font-medium text-[#8a5300] dark:text-[#f0b85c]' : 'text-[#55625a] dark:text-[#9aa8a0]'
              }`}
            >
              {sourceText}
            </p>
          )}
        </section>

        <RecoveryPanel
          dashboardCheckedAt={data ? data.checkedAt : null}
          onRefresh={load}
        />

        <EnlistmentPanel
          sections={sections}
          node1Available={data ? data.source.nodes.includes(1) : null}
          onRefresh={refreshAfterEnlistment}
        />

        {/* Course sections table */}
        <section
          aria-labelledby="sections-heading"
          className="overflow-hidden rounded-[10px] border border-[#dce2dd] bg-white shadow-sm dark:border-[#2a3430] dark:bg-[#161d19]"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#dce2dd] px-4 py-3.5 dark:border-[#2a3430]">
            <h2 id="sections-heading" className="text-base font-semibold">
              Course sections
            </h2>

            <div className="flex flex-1 flex-wrap items-center justify-end gap-2.5 sm:flex-initial">
              <label className="relative flex w-full items-center text-[#55625a] sm:w-80 dark:text-[#9aa8a0]">
                <span className="sr-only">Search sections</span>
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  className="pointer-events-none absolute left-2.5"
                >
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.5-3.5" />
                </svg>
                <input
                  type="search"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setPage(0);
                  }}
                  placeholder="Search ID, course, room, time, section or node"
                  autoComplete="off"
                  className="w-full rounded-lg border border-[#c3ccc5] bg-[#f8faf8] py-1.5 pr-3 pl-8 text-sm text-[#16201a] placeholder:text-[#55625a] hover:border-[#55625a] dark:border-[#3a4641] dark:bg-[#1b231f] dark:text-[#e6ece8] dark:placeholder:text-[#9aa8a0]"
                />
              </label>

              <button
                type="button"
                onClick={openAddModal}
                className="cursor-pointer rounded-lg border border-[#1d6b45] bg-[#1d6b45] px-3.5 py-1.5 text-sm font-semibold text-white transition hover:bg-[#175838] dark:border-[#4fb985] dark:bg-[#4fb985] dark:text-[#08130d] dark:hover:bg-[#3ea875]"
              >
                Add section
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-[#dce2dd] bg-[#f8faf8] text-xs font-semibold text-[#55625a] dark:border-[#2a3430] dark:bg-[#1b231f] dark:text-[#9aa8a0]">
                  <th scope="col" className="px-3.5 py-2.5 text-right">ID</th>
                  <th scope="col" className="px-3.5 py-2.5 text-left">Course title</th>
                  <th scope="col" className="px-3.5 py-2.5 text-left">Room</th>
                  <th scope="col" className="px-3.5 py-2.5 text-left">Time</th>
                  <th scope="col" className="px-3.5 py-2.5 text-right">Enlisted</th>
                  <th scope="col" className="px-3.5 py-2.5 text-right">Capacity</th>
                  <th scope="col" className="px-3.5 py-2.5 text-left">Section</th>
                  <th scope="col" className="px-3.5 py-2.5 text-left">Stored on</th>
                  <th scope="col" className="px-3.5 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#dce2dd] dark:divide-[#2a3430]">
                {!data && !alert && (
                  <>
                    {[0, 1, 2, 3, 4, 5].map((r) => (
                      <tr key={r}>
                        {[0, 1, 2, 3, 4, 5, 6, 7, 8].map((c) => (
                          <td key={c} className="px-3.5 py-3">
                            <span className="block h-3 w-4/5 animate-pulse rounded bg-[#e6eae7] dark:bg-[#222c27]" />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </>
                )}

                {!data && alert && (
                  <tr>
                    <td colSpan={9} className="px-4 py-10 text-center text-[#55625a] dark:text-[#9aa8a0]">
                      <strong className="mb-0.5 block font-semibold text-[#16201a] dark:text-[#e6ece8]">
                        Could not load sections
                      </strong>
                      Check that the API server is running (npm run api), then press Refresh.
                    </td>
                  </tr>
                )}

                {data && down && (
                  <tr>
                    <td colSpan={9} className="px-4 py-10 text-center text-[#55625a] dark:text-[#9aa8a0]">
                      <strong className="mb-0.5 block font-semibold text-[#16201a] dark:text-[#e6ece8]">
                        No sections to show
                      </strong>
                      None of the three nodes is reachable. Sections will appear once a node comes back online.
                    </td>
                  </tr>
                )}

                {data && !down && sections.length === 0 && (
                  <tr>
                    <td colSpan={9} className="px-4 py-10 text-center text-[#55625a] dark:text-[#9aa8a0]">
                      <strong className="mb-0.5 block font-semibold text-[#16201a] dark:text-[#e6ece8]">
                        No course sections yet
                      </strong>
                      The table is empty on the node that was read. Click &quot;Add section&quot; to create one.
                    </td>
                  </tr>
                )}

                {data && !down && sections.length > 0 && filtered.length === 0 && (
                  <tr>
                    <td colSpan={9} className="px-4 py-10 text-center text-[#55625a] dark:text-[#9aa8a0]">
                      <strong className="mb-0.5 block font-semibold text-[#16201a] dark:text-[#e6ece8]">
                        No sections match “{query.trim()}”
                      </strong>
                      Try an ID, course title, room, time, section code, or node.
                    </td>
                  </tr>
                )}

                {data &&
                  !down &&
                  pageRows.map((s) => {
                    const isFull = s.enlisted >= s.capacity;
                    const stored = s.storedOn || [];
                    const expected = s.expectedNodes || [];
                    const missingNodes = [];
                    for (const expectedId of expected) {
                      if (!stored.includes(expectedId)) missingNodes.push(expectedId);
                    }

                    return (
                      <tr key={s.id} className="hover:bg-[#f2f6f3] dark:hover:bg-[#1c2520]">
                        <td className="px-3.5 py-2.5 text-right whitespace-nowrap tabular-nums">{s.id}</td>
                        <td className="min-w-52 px-3.5 py-2.5">{s.courseTitle}</td>
                        <td className="px-3.5 py-2.5 whitespace-nowrap">{s.room}</td>
                        <td className="px-3.5 py-2.5 whitespace-nowrap">{s.time}</td>
                        <td
                          title={isFull ? 'Section is full' : undefined}
                          className={`px-3.5 py-2.5 text-right whitespace-nowrap tabular-nums ${
                            isFull ? 'font-semibold text-[#8a5300] dark:text-[#f0b85c]' : ''
                          }`}
                        >
                          {numberFmt.format(s.enlisted)}
                        </td>
                        <td className="px-3.5 py-2.5 text-right whitespace-nowrap tabular-nums">
                          {numberFmt.format(s.capacity)}
                        </td>
                        <td className="px-3.5 py-2.5 whitespace-nowrap">{s.section}</td>
                        <td className="px-3.5 py-2.5 whitespace-nowrap">
                          <span className="inline-flex flex-wrap gap-1.5">
                            {stored.map((nodeId) => (
                              <span
                                key={nodeId}
                                className="inline-block rounded-full border border-[#b6dcc5] bg-[#e7f4ec] px-2 py-0.5 text-xs font-semibold text-[#1b7a46] dark:border-[#24513a] dark:bg-[#12281d] dark:text-[#6fd3a2]"
                              >
                                Node {nodeId}
                              </span>
                            ))}
                            {missingNodes.map((nodeId) => (
                              <span
                                key={`missing-${nodeId}`}
                                title={`Expected replica on Node ${nodeId} was not found`}
                                className="inline-block rounded-full border border-[#efd3a3] bg-[#fdf3e2] px-2 py-0.5 text-xs font-semibold text-[#8a5300] dark:border-[#5a4320] dark:bg-[#2b2112] dark:text-[#f0b85c]"
                              >
                                Node {nodeId} missing
                              </span>
                            ))}
                          </span>
                        </td>
                        <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                          <span className="inline-flex gap-1.5">
                            <button
                              type="button"
                              onClick={() => openEditModal(s)}
                              className="cursor-pointer rounded-lg border border-[#c3ccc5] bg-white px-2.5 py-1 text-xs font-semibold text-[#16201a] hover:bg-[#f8faf8] dark:border-[#3a4641] dark:bg-[#161d19] dark:text-[#e6ece8] dark:hover:bg-[#1b231f]"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDelete(s)}
                              className="cursor-pointer rounded-lg border border-[#f0c1bd] bg-white px-2.5 py-1 text-xs font-semibold text-[#b3261e] hover:bg-[#fcebea] dark:border-[#5e2c28] dark:bg-[#161d19] dark:text-[#ff8a80] dark:hover:bg-[#2e1614]"
                            >
                              Delete
                            </button>
                          </span>
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>

          {data && !down && filtered.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#dce2dd] px-4 py-3 text-xs tabular-nums text-[#55625a] dark:border-[#2a3430] dark:text-[#9aa8a0]">
              <span aria-live="polite">
                {numberFmt.format(start + 1)}–{numberFmt.format(end)} of{' '}
                {filtered.length === sections.length
                  ? numberFmt.format(filtered.length)
                  : `${numberFmt.format(filtered.length)} matching`}
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={safePage === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="cursor-pointer rounded-lg border border-[#c3ccc5] bg-white px-3 py-1.5 text-xs font-semibold text-[#16201a] hover:bg-[#f8faf8] disabled:cursor-not-allowed disabled:opacity-55 dark:border-[#3a4641] dark:bg-[#161d19] dark:text-[#e6ece8] dark:hover:bg-[#1b231f]"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={safePage >= totalPages - 1}
                  onClick={() => setPage((p) => p + 1)}
                  className="cursor-pointer rounded-lg border border-[#c3ccc5] bg-white px-3 py-1.5 text-xs font-semibold text-[#16201a] hover:bg-[#f8faf8] disabled:cursor-not-allowed disabled:opacity-55 dark:border-[#3a4641] dark:bg-[#161d19] dark:text-[#e6ece8] dark:hover:bg-[#1b231f]"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </section>
      </main>

      <SectionModal
        open={modalOpen}
        section={editingSection}
        onClose={() => setModalOpen(false)}
        onSaved={(message) => {
          setModalOpen(false);
          if (message) setNotice(message.trim());
          load();
        }}
      />
    </div>
  );
}
