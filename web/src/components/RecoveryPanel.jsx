import { useCallback, useEffect, useState } from 'react';
import {
  createCheckpoint,
  fetchRecoveryLogs,
  fetchRecoveryState,
  recoverNode,
  simulateNodeFailure,
  updateReplicationSimulation,
} from '../api';

const MUTED = 'text-[#55625a] dark:text-[#9aa8a0]';
const BTN =
  'cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-55';
const PRIMARY =
  'border-[#1d6b45] bg-[#1d6b45] text-white hover:bg-[#175838] dark:border-[#4fb985] dark:bg-[#4fb985] dark:text-[#08130d] dark:hover:bg-[#3ea875]';
const SECONDARY =
  'border-[#c3ccc5] bg-white text-[#16201a] hover:bg-[#f8faf8] dark:border-[#3a4641] dark:bg-[#161d19] dark:text-[#e6ece8] dark:hover:bg-[#1b231f]';
const DANGER =
  'border-[#f0c1bd] bg-white text-[#b3261e] hover:bg-[#fcebea] dark:border-[#5e2c28] dark:bg-[#161d19] dark:text-[#ff8a80] dark:hover:bg-[#2e1614]';

const FAULT_TOGGLES = [
  { key: 'toCentral', label: 'Block fragment → central', get: (s) => s.failReplication.toCentral },
  { key: 'toFragment', label: 'Block central → fragment', get: (s) => s.failReplication.toFragment },
  { key: 'crashBeforeCommit', label: 'Crash before commit', get: (s) => s.crashBeforeCommit },
  { key: 'pauseAutoSync', label: 'Pause auto-sync', get: (s) => s.pauseAutoSync },
];

const clockFmt = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
});

function badgeClasses(status) {
  if (status === 'APPLIED' || status === 'COMMIT' || status === 'synced') {
    return 'border-[#b6dcc5] bg-[#e7f4ec] text-[#1b7a46] dark:border-[#24513a] dark:bg-[#12281d] dark:text-[#6fd3a2]';
  }
  if (status === 'PENDING' || status === 'CHECKPOINT' || status === 'START') {
    return 'border-[#efd3a3] bg-[#fdf3e2] text-[#8a5300] dark:border-[#5a4320] dark:bg-[#2b2112] dark:text-[#f0b85c]';
  }
  if (status === 'FAILED' || status === 'ABORT' || status === 'out_of_sync') {
    return 'border-[#f0c1bd] bg-[#fcebea] text-[#b3261e] dark:border-[#5e2c28] dark:bg-[#2e1614] dark:text-[#ff8a80]';
  }
  return 'border-[#dce2dd] bg-[#eef1ef] text-[#55625a] dark:border-[#2a3430] dark:bg-[#1f2824] dark:text-[#9aa8a0]';
}

function formatChanges(entry) {
  if (entry.recordType === 'CHECKPOINT') {
    const count = Array.isArray(entry.activeTxs) ? entry.activeTxs.length : 0;
    return `${count} active tx`;
  }
  if (entry.recordType !== 'WRITE') {
    return entry.txId ? entry.txId.slice(0, 8) : '—';
  }

  const { oldPayload: before, newPayload: after, operation } = entry;
  if (operation === 'INSERT' && after) {
    return `Added ${after.course_title} ${after.section} (${after.enlisted}/${after.capacity})`;
  }
  if (operation === 'DELETE' && before) {
    return `Deleted ${before.course_title} ${before.section}`;
  }
  if (before && after) {
    const changes = [];
    if (before.room !== after.room) changes.push(`room ${before.room} → ${after.room}`);
    if (before.enlisted !== after.enlisted) changes.push(`enlisted ${before.enlisted} → ${after.enlisted}`);
    if (before.capacity !== after.capacity) changes.push(`capacity ${before.capacity} → ${after.capacity}`);
    if (before.course_title !== after.course_title) changes.push(`title → ${after.course_title}`);
    if (before.schedule !== after.schedule) changes.push(`time → ${after.schedule}`);
    return changes.join(', ') || 'Updated';
  }
  return '—';
}

function RecoverySummary({ report }) {
  if (!report) return null;
  if (report.type === 'checkpoint') {
    return (
      <div className="rounded-lg border border-[#b6dcc5] bg-[#e7f4ec] px-3.5 py-2 text-xs font-medium text-[#1b7a46] dark:border-[#24513a] dark:bg-[#12281d] dark:text-[#6fd3a2]">
        Checkpoint saved on Node {report.checkpointedNodes.join(', ')} ({report.activeTxs.length} active tx).
      </div>
    );
  }

  const parts = [
    `Node ${report.recoveredNode} recovered`,
    `${report.replayed.length} replayed`,
    `${report.undone.length} undone`,
  ];
  if (report.failed.length > 0) parts.push(`${report.failed.length} failed`);

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#dce2dd] bg-[#f8faf8] px-3.5 py-2.5 text-xs dark:border-[#2a3430] dark:bg-[#1b231f]">
      <span className="font-medium tabular-nums">{parts.join(' · ')}</span>
      <span
        className={`rounded-full border px-2 py-0.5 font-semibold ${badgeClasses(
          report.synced ? 'synced' : 'out_of_sync',
        )}`}
      >
        {report.synced ? 'In sync' : report.replication?.status || 'Out of sync'}
      </span>
    </div>
  );
}

export default function RecoveryPanel({ dashboardCheckedAt, onRefresh }) {
  const [state, setState] = useState(null);
  const [logsData, setLogsData] = useState(null);
  const [filter, setFilter] = useState('pending');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState(null);

  const load = useCallback(async () => {
    try {
      const [nextState, nextLogs] = await Promise.all([
        fetchRecoveryState(),
        fetchRecoveryLogs({ filter, limit: 100 }),
      ]);
      setState(nextState);
      setLogsData(nextLogs);
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, [filter]);

  useEffect(() => {
    load();
  }, [load, dashboardCheckedAt]);

  async function run(task, refreshDashboard = true) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await task();
      await (refreshDashboard ? Promise.all([load(), onRefresh()]) : load());
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const sim = state?.simulation || {
    failReplication: { toCentral: false, toFragment: false },
    crashBeforeCommit: false,
    pauseAutoSync: false,
  };
  const summary = logsData?.summary || state?.summary || { pending: 0, failed: 0, uncommitted: 0, checkpoints: 0, total: 0 };
  const entries = logsData?.entries || [];
  const nodes = state?.nodes || [];
  const outstanding = summary.pending + summary.failed;

  return (
    <section
      aria-labelledby="recovery-heading"
      className="min-w-0 overflow-hidden rounded-[10px] border border-[#dce2dd] bg-white shadow-sm dark:border-[#2a3430] dark:bg-[#161d19]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#dce2dd] px-4 py-3.5 dark:border-[#2a3430]">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 id="recovery-heading" className="text-base font-semibold">Recovery</h2>
          <span className={`text-xs tabular-nums ${MUTED}`}>
            {outstanding === 0 && summary.uncommitted === 0
              ? 'No pending updates'
              : `${outstanding} pending/failed${summary.uncommitted > 0 ? ` · ${summary.uncommitted} uncommitted` : ''}`}
          </span>
        </div>

        <button
          type="button"
          disabled={busy}
          onClick={() => run(async () => setReport({ type: 'checkpoint', ...(await createCheckpoint()) }), false)}
          className={`${BTN} ${SECONDARY}`}
        >
          Checkpoint
        </button>
      </div>

      <div className="space-y-4 p-4">
        {error && (
          <div
            role="alert"
            className="rounded-lg border border-[#f0c1bd] bg-[#fcebea] px-3 py-2 text-sm font-medium text-[#b3261e] dark:border-[#5e2c28] dark:bg-[#2e1614] dark:text-[#ff8a80]"
          >
            {error}
          </div>
        )}

        {/* Node failure / recovery controls */}
        <div className="grid grid-cols-1 divide-y divide-[#dce2dd] overflow-hidden rounded-lg border border-[#dce2dd] bg-[#f8faf8] md:grid-cols-3 md:divide-x md:divide-y-0 dark:divide-[#2a3430] dark:border-[#2a3430] dark:bg-[#1b231f]">
          {nodes.map((node) => {
            const cp = state?.latestCheckpoints?.[node.id];
            return (
              <div key={node.id} className="flex items-center justify-between gap-3 px-3.5 py-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    <span>{node.name}</span>
                    {node.simulatedDown && (
                      <span className="text-[11px] font-medium text-[#b3261e] dark:text-[#ff8a80]">Simulated down</span>
                    )}
                  </div>
                  <div className={`truncate text-xs tabular-nums ${MUTED}`}>
                    {cp ? `Checkpoint at log #${cp.logId}` : node.label}
                  </div>
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <button
                    type="button"
                    disabled={busy || node.simulatedDown}
                    onClick={() => run(() => simulateNodeFailure(node.id))}
                    className={`${BTN} ${DANGER}`}
                  >
                    Fail
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => run(async () => setReport(await recoverNode(node.id)))}
                    className={`${BTN} ${PRIMARY}`}
                  >
                    Recover
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {/* Fault toggles */}
        <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs">
          {FAULT_TOGGLES.map((item) => (
            <label key={item.key} className="inline-flex cursor-pointer items-center gap-2 select-none">
              <input
                type="checkbox"
                disabled={busy}
                checked={item.get(sim)}
                onChange={(e) => run(() => updateReplicationSimulation({ [item.key]: e.target.checked }))}
                className="accent-[#1d6b45]"
              />
              <span className="font-medium">{item.label}</span>
            </label>
          ))}
        </div>

        <RecoverySummary report={report} />

        {/* Pending / WAL table */}
        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold">Recovery log</span>
            <div className="flex flex-wrap gap-1.5">
              {[
                { key: 'pending', label: `Pending & failed (${outstanding})` },
                { key: 'all', label: `All (${summary.total})` },
                { key: 'checkpoints', label: `Checkpoints (${summary.checkpoints})` },
              ].map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setFilter(tab.key)}
                  className={`${BTN} ${filter === tab.key ? PRIMARY : SECONDARY}`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto rounded-lg border border-[#dce2dd] dark:border-[#2a3430]">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#dce2dd] bg-[#f8faf8] font-semibold text-[#55625a] dark:border-[#2a3430] dark:bg-[#1b231f] dark:text-[#9aa8a0]">
                  <th scope="col" className="px-3 py-2 text-left">Log</th>
                  <th scope="col" className="px-3 py-2 text-left">Type</th>
                  <th scope="col" className="px-3 py-2 text-left">Route</th>
                  <th scope="col" className="px-3 py-2 text-left">Section</th>
                  <th scope="col" className="px-3 py-2 text-left">Changes</th>
                  <th scope="col" className="px-3 py-2 text-left">Status</th>
                  <th scope="col" className="px-3 py-2 text-left">Details</th>
                  <th scope="col" className="px-3 py-2 text-right">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#dce2dd] dark:divide-[#2a3430]">
                {entries.length === 0 ? (
                  <tr>
                    <td colSpan={8} className={`px-3 py-5 text-center ${MUTED}`}>
                      {filter === 'pending' ? 'No pending or failed updates.' : 'No log entries yet.'}
                    </td>
                  </tr>
                ) : (
                  entries.map((entry) => {
                    const changes = formatChanges(entry);
                    return (
                      <tr key={`${entry.nodeId}-${entry.logId}`} className="hover:bg-[#f2f6f3] dark:hover:bg-[#1c2520]">
                        <td className="px-3 py-2 font-mono whitespace-nowrap">N{entry.nodeId}#{entry.logId}</td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span className={`inline-block rounded-full border px-2 py-0.5 text-[11px] font-semibold ${badgeClasses(entry.recordType)}`}>
                            {entry.recordType}
                          </span>
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          {entry.targetNode ? `Node ${entry.sourceNode} → ${entry.targetNode}` : `Node ${entry.sourceNode}`}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap tabular-nums">
                          {entry.operation
                            ? `${entry.operation} #${entry.sectionId}`
                            : entry.sectionId !== null
                              ? `#${entry.sectionId}`
                              : '—'}
                        </td>
                        <td className="max-w-[260px] truncate px-3 py-2" title={changes}>{changes}</td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          {entry.replicationStatus !== 'N/A' ? (
                            <span className={`inline-block rounded-full border px-2 py-0.5 text-[11px] font-semibold ${badgeClasses(entry.replicationStatus)}`}>
                              {entry.replicationStatus}
                            </span>
                          ) : (
                            <span className={MUTED}>—</span>
                          )}
                        </td>
                        <td
                          className={`max-w-[200px] truncate px-3 py-2 ${
                            entry.errorMessage ? 'text-[#b3261e] dark:text-[#ff8a80]' : MUTED
                          }`}
                          title={entry.errorMessage || undefined}
                        >
                          {entry.errorMessage
                            ? `${entry.errorMessage}${entry.attempts > 0 ? ` (${entry.attempts}x)` : ''}`
                            : '—'}
                        </td>
                        <td className={`px-3 py-2 text-right whitespace-nowrap tabular-nums ${MUTED}`}>
                          {entry.createdAt ? clockFmt.format(new Date(entry.createdAt)) : '—'}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>
  );
}
