import { useState } from 'react';
import { changeEnlistment } from '../api';

const ISOLATION_LEVELS = ['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'];
const OUTCOMES = {
  enlisted: 'Enlisted',
  withdrawn: 'Withdrawn',
  full: 'Section full',
  empty: 'No students to withdraw',
  not_found: 'Section not found',
};

const MUTED = 'text-[#55625a] dark:text-[#9aa8a0]';
const FIELD = 'w-full min-w-0 rounded-lg border border-[#c3ccc5] bg-[#f8faf8] px-3 py-2 text-sm dark:border-[#3a4641] dark:bg-[#1b231f]';
const BUTTON = 'cursor-pointer rounded-lg border px-3.5 py-2 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-55';
const PRIMARY = 'border-[#1d6b45] bg-[#1d6b45] text-white hover:bg-[#175838] dark:border-[#4fb985] dark:bg-[#4fb985] dark:text-[#08130d] dark:hover:bg-[#3ea875]';
const SECONDARY = 'border-[#c3ccc5] bg-white hover:bg-[#f8faf8] dark:border-[#3a4641] dark:bg-[#161d19] dark:hover:bg-[#1b231f]';

function countText({ enlisted, capacity }) {
  return `${enlisted} of ${capacity}`;
}

export default function EnlistmentPanel({ sections, node1Available, onRefresh }) {
  const [sectionId, setSectionId] = useState('');
  const [isolationLevel, setIsolationLevel] = useState('REPEATABLE READ');
  const [testAction, setTestAction] = useState('enlist');
  const [running, setRunning] = useState(false);
  const [run, setRun] = useState(null);

  const eligibleSections = sections;
  const selected = eligibleSections.find((section) => String(section.id) === sectionId);

  async function submit(action, requestCount) {
    if (!selected || running) return;
    setRunning(true);
    setRun(null);

    try {
      const results = await Promise.allSettled(
        Array.from({ length: requestCount }, () => changeEnlistment(selected.id, action, isolationLevel)),
      );
      const dashboard = await onRefresh();
      const finalSection = dashboard
        ? dashboard.sections.find((section) => section.id === selected.id)
        : null;
      setRun({ initial: selected, action, isolationLevel, results, finalSection });
    } finally {
      setRunning(false);
    }
  }

  return (
    <section
      aria-labelledby="enlistment-heading"
      className="min-w-0 overflow-hidden rounded-[10px] border border-[#dce2dd] bg-white shadow-sm dark:border-[#2a3430] dark:bg-[#161d19]"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#dce2dd] px-4 py-3.5 dark:border-[#2a3430]">
        <h2 id="enlistment-heading" className="text-base font-semibold">Enlistment &amp; Concurrency</h2>
        <span className={`text-sm ${MUTED}`}>
          {node1Available === false
            ? 'Node 1 offline · commits on fragment'
            : 'Commits on Node 1 · syncs to fragment'}
        </span>
      </div>
      <div className="space-y-4 p-4">
        <fieldset disabled={running} className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <label className="grid min-w-0 content-start gap-1.5 text-sm font-medium">
            Course section
            <select
              className={FIELD}
              value={selected ? sectionId : ''}
              disabled={!eligibleSections.length}
              onChange={(event) => {
                setSectionId(event.target.value);
                setRun(null);
              }}
            >
              <option value="">Choose a section</option>
              {eligibleSections.map((section) => (
                <option key={section.id} value={section.id}>
                  {section.courseTitle} · {section.section} (#{section.id})
                </option>
              ))}
            </select>
          </label>
          <label className="grid min-w-0 content-start gap-1.5 text-sm font-medium">
            Isolation level
            <select className={FIELD} value={isolationLevel} onChange={(event) => setIsolationLevel(event.target.value)}>
              {ISOLATION_LEVELS.map((level) => <option key={level}>{level}</option>)}
            </select>
          </label>
        </fieldset>

        {selected && (
          <p className={`text-sm tabular-nums ${MUTED}`}>
            <strong className="font-semibold">{countText(selected)} enlisted</strong>
            {' · '}{Math.max(0, selected.capacity - selected.enlisted)} open seats
          </p>
        )}
        {node1Available === false && eligibleSections.length > 0 && (
          <p className="text-xs font-medium text-[#8a5300] dark:text-[#f0b85c]">
            Node 1 is offline — enlist/withdraw writes commit on the owning fragment and queue for Node 1 recovery.
          </p>
        )}
        {eligibleSections.length === 0 && (
          <p className={`text-sm ${MUTED}`}>Create a course section to get started.</p>
        )}

        <fieldset disabled={!selected || running} className="flex min-w-0 flex-wrap items-end justify-between gap-x-6 gap-y-3">
          <div className="flex flex-wrap gap-2">
            <button type="button" className={`${BUTTON} ${PRIMARY}`} onClick={() => submit('enlist', 1)}>Enlist</button>
            <button type="button" className={`${BUTTON} ${SECONDARY}`} onClick={() => submit('withdraw', 1)}>Withdraw</button>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="grid gap-1.5 text-sm font-medium">
              Test action
              <select className={FIELD} value={testAction} onChange={(event) => setTestAction(event.target.value)}>
                <option value="enlist">Enlist</option>
                <option value="withdraw">Withdraw</option>
              </select>
            </label>
            <button type="button" className={`${BUTTON} ${SECONDARY}`} onClick={() => submit(testAction, 2)}>
              Run two concurrent requests
            </button>
          </div>
        </fieldset>

        <div aria-live="polite" aria-atomic="true">
          {running && <p className={`text-sm ${MUTED}`}>Waiting for results from Node 1…</p>}
          {run && (
            <div className="rounded-lg border border-[#dce2dd] bg-[#f8faf8] p-3.5 text-sm dark:border-[#2a3430] dark:bg-[#1b231f]">
              <h3 className="font-semibold">{run.action === 'enlist' ? 'Enlistment' : 'Withdrawal'} results</h3>
              <p className={`mt-1 tabular-nums ${MUTED}`}>
                Section #{run.initial.id} · {run.isolationLevel} · Started at {countText(run.initial)}
              </p>
              <ol className="mt-2 space-y-1">
                {run.results.map((result, index) => {
                  const response = result.status === 'fulfilled' ? result.value : null;
                  const outcome = response
                    ? OUTCOMES[response.status] || response.error || 'Unexpected API response'
                    : 'Request outcome unknown. Check the count before retrying.';
                  const replication = response?.ok ? response.replication : null;
                  return (
                    <li key={index} className="flex flex-wrap items-baseline gap-x-2">
                      <span className={MUTED}>Request {index + 1}</span>
                      <strong className={response?.ok ? 'text-[#1b7a46] dark:text-[#6fd3a2]' : 'text-[#8a5300] dark:text-[#f0b85c]'}>
                        {outcome}
                      </strong>
                      {response && <span className={`text-xs tabular-nums ${MUTED}`}>HTTP {response.code}</span>}
                      {replication?.status === 'synced' && (
                        <span className={`text-xs ${MUTED}`}>
                          Synced to Node {replication.targetNode}
                        </span>
                      )}
                      {replication?.status === 'pending' && (
                        <span className="text-xs font-medium text-[#8a5300] dark:text-[#f0b85c]">
                          Committed on Node {response.nodeId} · Node {replication.targetNode} sync pending
                        </span>
                      )}
                    </li>
                  );
                })}
              </ol>
              <p className="mt-2 font-semibold tabular-nums">
                {run.finalSection
                  ? `Final count: ${countText(run.finalSection)}`
                  : 'Final count unavailable'}
              </p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
