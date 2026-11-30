(() => {
  'use strict';

  const REFRESH_MS = 15000;
  const REQUEST_TIMEOUT_MS = 12000;
  const PAGE_SIZE = 50;
  const COLUMN_COUNT = 6;

  const OVERALL_TEXT = {
    healthy: 'All nodes online',
    degraded: 'Degraded · data complete',
    partial: 'Partial data',
    down: 'Database unavailable',
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    overall: $('overall'),
    overallText: $('overall-text'),
    updated: $('updated'),
    refresh: $('refresh'),
    alert: $('alert'),
    nodes: $('nodes'),
    totalSections: $('total-sections'),
    totalEnlisted: $('total-enlisted'),
    totalAvailable: $('total-available'),
    source: $('source'),
    search: $('search'),
    rows: $('rows'),
    pager: $('pager'),
    range: $('range'),
    prev: $('prev'),
    next: $('next'),
  };

  const number = new Intl.NumberFormat();
  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });

  const state = {
    data: null,
    query: '',
    page: 0,
    loading: false,
    timer: null,
  };

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function nodeList(ids) {
    const names = ids.map((id) => `Node ${id}`);
    return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  }

  // ---------- Rendering ----------

  function renderOverall(data) {
    el.overall.dataset.state = data.overall;
    el.overallText.textContent = OVERALL_TEXT[data.overall] || data.overall;
    el.updated.textContent = `Updated ${clock.format(new Date(data.checkedAt))}`;
  }

  function renderNodes(nodes) {
    const items = nodes.map((node) => {
      const li = make('li', 'node');
      li.dataset.state = node.online ? 'online' : 'offline';

      li.append(make('span', 'node__name', node.name));

      const status = make('span', 'node__state');
      const dot = make('span', 'dot');
      dot.setAttribute('aria-hidden', 'true');
      status.append(dot, document.createTextNode(node.online ? 'Online' : 'Offline'));
      li.append(status);

      li.append(make('span', 'node__label', node.label));

      const meta = make('span', 'node__meta', node.online ? `${node.latencyMs} ms` : node.error || 'No response');
      if (!node.online && node.error) meta.title = node.error;
      li.append(meta);

      return li;
    });
    el.nodes.replaceChildren(...items);
  }

  function renderTotals(data) {
    const down = data.overall === 'down';
    el.totalSections.textContent = down ? '—' : number.format(data.summary.totalSections);
    el.totalEnlisted.textContent = down ? '—' : number.format(data.summary.totalEnlisted);
    el.totalAvailable.textContent = down ? '—' : number.format(data.summary.totalAvailable);

    const { nodes: from, complete } = data.source;
    if (from.length === 0) {
      el.source.textContent = 'No node could be read, so no totals are available.';
      el.source.dataset.state = 'partial';
    } else if (!complete) {
      el.source.textContent = `Only ${nodeList(from)} could be read. Totals and sections cover that fragment only.`;
      el.source.dataset.state = 'partial';
    } else {
      el.source.textContent = from.length === 1 && from[0] === 1
        ? 'Read from Node 1 (central node).'
        : `Node 1 is unreachable. Read from ${nodeList(from)} combined.`;
      delete el.source.dataset.state;
    }
  }

  function filteredSections() {
    const sections = state.data ? state.data.sections : [];
    const q = state.query.trim().toLowerCase();
    if (!q) return sections;
    return sections.filter((s) =>
      [s.courseTitle, s.room, s.time, s.section].some((v) => String(v).toLowerCase().includes(q)),
    );
  }

  function messageRow(title, detail) {
    const tr = make('tr', 'table-message');
    const td = make('td');
    td.colSpan = COLUMN_COUNT;
    td.append(make('strong', null, title));
    if (detail) td.append(document.createTextNode(detail));
    tr.append(td);
    return tr;
  }

  function sectionRow(s) {
    const tr = make('tr');
    const full = s.enlisted >= s.capacity;
    const enlisted = make('td', full ? 'num is-full' : 'num', number.format(s.enlisted));
    if (full) enlisted.title = 'Section is full';
    tr.append(
      make('td', null, s.courseTitle),
      make('td', null, s.room),
      make('td', null, s.time),
      enlisted,
      make('td', 'num', number.format(s.capacity)),
      make('td', null, s.section),
    );
    return tr;
  }

  function renderTable() {
    const data = state.data;
    const rows = filteredSections();

    if (data.overall === 'down') {
      el.rows.replaceChildren(messageRow('No sections to show', 'None of the three nodes is reachable. Sections will appear once a node comes back online.'));
      el.pager.hidden = true;
      return;
    }
    if (data.sections.length === 0) {
      el.rows.replaceChildren(messageRow('No course sections yet', 'The table is empty on the node that was read. Load the dataset to see sections here.'));
      el.pager.hidden = true;
      return;
    }
    if (rows.length === 0) {
      el.rows.replaceChildren(messageRow(`No sections match “${state.query.trim()}”`, 'Try a course title, room, time or section code.'));
      el.pager.hidden = true;
      return;
    }

    const pages = Math.ceil(rows.length / PAGE_SIZE);
    state.page = Math.min(state.page, pages - 1);
    const start = state.page * PAGE_SIZE;
    const pageRows = rows.slice(start, start + PAGE_SIZE);

    el.rows.replaceChildren(...pageRows.map(sectionRow));

    el.pager.hidden = false;
    const of = rows.length === data.sections.length
      ? number.format(rows.length)
      : `${number.format(rows.length)} matching`;
    el.range.textContent = `${number.format(start + 1)}–${number.format(start + pageRows.length)} of ${of}`;
    el.prev.disabled = state.page === 0;
    el.next.disabled = state.page >= pages - 1;
  }

  function renderSkeletonRows() {
    const rows = Array.from({ length: 8 }, () => {
      const tr = make('tr');
      for (let i = 0; i < COLUMN_COUNT; i += 1) {
        const td = make('td');
        td.append(make('span', 'skeleton skeleton--cell'));
        tr.append(td);
      }
      return tr;
    });
    el.rows.replaceChildren(...rows);
  }

  function showAlert(message) {
    el.alert.textContent = message;
    el.alert.hidden = !message;
  }

  // ---------- Data ----------

  async function load() {
    if (state.loading) return;
    state.loading = true;
    el.refresh.disabled = true;
    el.refresh.setAttribute('aria-busy', 'true');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const res = await fetch('/api/dashboard', { signal: controller.signal, cache: 'no-store' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `The server answered ${res.status}.`);
      }
      state.data = await res.json();
      showAlert('');
      renderOverall(state.data);
      renderNodes(state.data.nodes);
      renderTotals(state.data);
      renderTable();
    } catch (err) {
      const reason = err.name === 'AbortError'
        ? 'The dashboard server took too long to answer.'
        : 'The dashboard server could not be reached.';
      showAlert(`${reason} Showing the last data received. Retrying every ${REFRESH_MS / 1000} seconds.`);
      if (!state.data) {
        el.overall.dataset.state = 'down';
        el.overallText.textContent = 'Server unreachable';
        el.nodes.querySelectorAll('.skeleton').forEach((s) => s.replaceWith(make('span', 'node__label', 'Status unknown')));
        [el.totalSections, el.totalEnlisted, el.totalAvailable].forEach((d) => { d.textContent = '—'; });
        el.rows.replaceChildren(messageRow('Could not load sections', 'Check that the dashboard server is running, then press Refresh.'));
      }
    } finally {
      clearTimeout(timeout);
      state.loading = false;
      el.refresh.disabled = false;
      el.refresh.removeAttribute('aria-busy');
      schedule();
    }
  }

  function schedule() {
    clearTimeout(state.timer);
    state.timer = setTimeout(load, REFRESH_MS);
  }

  // ---------- Events ----------

  el.refresh.addEventListener('click', load);

  el.search.addEventListener('input', () => {
    state.query = el.search.value;
    state.page = 0;
    if (state.data) renderTable();
  });

  el.prev.addEventListener('click', () => {
    if (state.page > 0) {
      state.page -= 1;
      renderTable();
    }
  });

  el.next.addEventListener('click', () => {
    state.page += 1;
    renderTable();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') load();
    else clearTimeout(state.timer);
  });

  renderSkeletonRows();
  load();
})();
