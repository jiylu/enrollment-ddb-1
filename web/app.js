(function () {
  'use strict';

  const API_PORT = window.API_PORT || 3001;
  const API_BASE = window.API_BASE || `http://${window.location.hostname || 'localhost'}:${API_PORT}`;

  const REFRESH_MS = 15000;
  const REQUEST_TIMEOUT_MS = 12000;
  const PAGE_SIZE = 50;
  const COLUMN_COUNT = 9;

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

  function $(id) {
    return document.getElementById(id);
  }

  const el = {
    overall: $('overall'),
    overallText: $('overall-text'),
    updated: $('updated'),
    refresh: $('refresh'),
    alert: $('alert'),
    nodes: $('nodes'),
    replicationOverall: $('replication-overall'),
    replicationOverallText: $('replication-overall-text'),
    replication: $('replication'),
    totalSections: $('total-sections'),
    totalEnlisted: $('total-enlisted'),
    totalAvailable: $('total-available'),
    source: $('source'),
    search: $('search'),
    addSection: $('add-section'),
    rows: $('rows'),
    pager: $('pager'),
    range: $('range'),
    prev: $('prev'),
    next: $('next'),
    dialog: $('section-dialog'),
    dialogTitle: $('dialog-title'),
    dialogClose: $('dialog-close'),
    dialogCancel: $('dialog-cancel'),
    dialogSubmit: $('dialog-submit'),
    form: $('section-form'),
    formError: $('form-error'),
    fieldId: $('field-id'),
    fieldIdHint: $('field-id-hint'),
    fieldSection: $('field-section'),
    fieldTitle: $('field-title'),
    fieldRoom: $('field-room'),
    fieldSchedule: $('field-schedule'),
    fieldEnlisted: $('field-enlisted'),
    fieldCapacity: $('field-capacity'),
  };

  const number = new Intl.NumberFormat();
  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });

  const state = {
    data: null,
    query: '',
    page: 0,
    loading: false,
    saving: false,
    editingId: null,
    timer: null,
  };

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function nodeList(ids) {
    const names = [];
    for (const id of ids) {
      names.push(`Node ${id}`);
    }
    if (names.length <= 1) return names[0] || '';
    const last = names.pop();
    return `${names.join(', ')} and ${last}`;
  }

  function showAlert(message) {
    el.alert.textContent = message;
    el.alert.hidden = !message;
  }

  function showFormError(message) {
    el.formError.textContent = message;
    el.formError.hidden = !message;
  }

  // ---------- Rendering ----------

  function renderOverall(data) {
    el.overall.dataset.state = data.overall;
    el.overallText.textContent = OVERALL_TEXT[data.overall] || data.overall;
    el.updated.textContent = `Updated ${clock.format(new Date(data.checkedAt))}`;
  }

  function renderNodes(nodes) {
    const items = [];
    for (const node of nodes) {
      const li = make('li', 'node');
      li.dataset.state = node.online ? 'online' : 'offline';

      li.append(make('span', 'node__name', node.name));

      const status = make('span', 'node__state');
      const dot = make('span', 'dot');
      dot.setAttribute('aria-hidden', 'true');
      status.append(dot, document.createTextNode(node.online ? 'Online' : 'Offline'));
      li.append(status);

      li.append(make('span', 'node__label', node.label));

      let metaText = node.error || 'No response';
      if (node.online) {
        if (typeof node.rowCount === 'number') {
          metaText = `${number.format(node.rowCount)} rows · ${node.latencyMs} ms`;
        } else {
          metaText = `${node.latencyMs} ms`;
        }
      }

      const meta = make('span', 'node__meta', metaText);
      if (!node.online && node.error) meta.title = node.error;
      li.append(meta);

      items.push(li);
    }
    el.nodes.replaceChildren(...items);
  }

  function replicationDetailText(pair) {
    if (pair.status === 'unavailable') {
      return pair.reason || 'Node unreachable';
    }
    if (pair.status === 'synced') {
      return `${number.format(pair.fragmentCount)} / ${number.format(pair.centralCount)} rows match`;
    }

    const parts = [];
    if (pair.missingOnFragment > 0) {
      parts.push(`${pair.missingOnFragment} missing on Node ${pair.fragmentNode}`);
    }
    if (pair.missingOnCentral > 0) {
      parts.push(`${pair.missingOnCentral} missing on Node ${pair.centralNode}`);
    }
    if (pair.mismatched > 0) {
      parts.push(`${pair.mismatched} mismatched`);
    }
    return parts.join(' · ');
  }

  function renderReplication(replication) {
    if (!replication) return;

    el.replicationOverall.dataset.state = replication.status;
    el.replicationOverallText.textContent = REPLICATION_TEXT[replication.status] || replication.status;

    const items = [];
    for (const pair of replication.pairs) {
      const li = make('li', 'replication-item');
      li.dataset.state = pair.status;

      li.append(make('span', 'replication-item__title', pair.label));

      const stateSpan = make('span', 'replication-item__state');
      const dot = make('span', 'dot');
      dot.setAttribute('aria-hidden', 'true');
      stateSpan.append(dot, document.createTextNode(PAIR_STATE_TEXT[pair.status] || pair.status));
      li.append(stateSpan);

      li.append(make('span', 'replication-item__detail', replicationDetailText(pair)));
      li.append(make('span', 'replication-item__rule', pair.rule));

      items.push(li);
    }
    el.replication.replaceChildren(...items);
  }

  function renderTotals(data) {
    const down = data.overall === 'down';
    el.totalSections.textContent = down ? '—' : number.format(data.summary.totalSections);
    el.totalEnlisted.textContent = down ? '—' : number.format(data.summary.totalEnlisted);
    el.totalAvailable.textContent = down ? '—' : number.format(data.summary.totalAvailable);

    const from = data.source.nodes;
    const complete = data.source.complete;
    if (from.length === 0) {
      el.source.textContent = 'No node could be read, so no totals are available.';
      el.source.dataset.state = 'partial';
    } else if (!complete) {
      el.source.textContent = `Only ${nodeList(from)} could be read. Totals and sections cover that fragment only.`;
      el.source.dataset.state = 'partial';
    } else if (from.length === 1 && from[0] === 1) {
      el.source.textContent = 'Read from Node 1 (central node).';
      delete el.source.dataset.state;
    } else {
      el.source.textContent = `Node 1 is unreachable. Read from ${nodeList(from)} combined.`;
      delete el.source.dataset.state;
    }
  }

  function filteredSections() {
    if (!state.data) return [];
    const sections = state.data.sections;
    const q = state.query.trim().toLowerCase();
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

  function messageRow(title, detail) {
    const tr = make('tr', 'table-message');
    const td = make('td');
    td.colSpan = COLUMN_COUNT;
    td.append(make('strong', null, title));
    if (detail) td.append(document.createTextNode(detail));
    tr.append(td);
    return tr;
  }

  function buildNodeBadgesCell(section) {
    const td = make('td');
    const wrap = make('span', 'node-badges');

    const stored = section.storedOn || [];
    const expected = section.expectedNodes || [];

    for (const nodeId of stored) {
      wrap.append(make('span', 'node-badge', `Node ${nodeId}`));
    }

    for (const expectedId of expected) {
      if (!stored.includes(expectedId)) {
        const missing = make('span', 'node-badge node-badge--missing', `Node ${expectedId} missing`);
        missing.title = `Expected replica on Node ${expectedId} was not found`;
        wrap.append(missing);
      }
    }

    td.append(wrap);
    return td;
  }

  function buildActionsCell(section) {
    const td = make('td', 'actions-col');
    const wrap = make('span', 'row-actions');

    const editBtn = make('button', 'btn btn--quiet btn--sm', 'Edit');
    editBtn.type = 'button';
    editBtn.addEventListener('click', function () {
      openEditDialog(section);
    });

    const deleteBtn = make('button', 'btn btn--danger btn--sm', 'Delete');
    deleteBtn.type = 'button';
    deleteBtn.addEventListener('click', function () {
      handleDelete(section);
    });

    wrap.append(editBtn, deleteBtn);
    td.append(wrap);
    return td;
  }

  function sectionRow(s) {
    const tr = make('tr');
    const full = s.enlisted >= s.capacity;
    const enlisted = make('td', full ? 'num is-full' : 'num', number.format(s.enlisted));
    if (full) enlisted.title = 'Section is full';

    tr.append(
      make('td', 'num', String(s.id)),
      make('td', null, s.courseTitle),
      make('td', null, s.room),
      make('td', null, s.time),
      enlisted,
      make('td', 'num', number.format(s.capacity)),
      make('td', null, s.section),
      buildNodeBadgesCell(s),
      buildActionsCell(s),
    );
    return tr;
  }

  function renderTable() {
    const data = state.data;
    const rows = filteredSections();

    if (data.overall === 'down') {
      el.rows.replaceChildren(
        messageRow('No sections to show', 'None of the three nodes is reachable. Sections will appear once a node comes back online.'),
      );
      el.pager.hidden = true;
      return;
    }
    if (data.sections.length === 0) {
      el.rows.replaceChildren(
        messageRow('No course sections yet', 'The table is empty on the node that was read. Click "Add section" to create one.'),
      );
      el.pager.hidden = true;
      return;
    }
    if (rows.length === 0) {
      el.rows.replaceChildren(
        messageRow(`No sections match “${state.query.trim()}”`, 'Try an ID, course title, room, time, section code, or node.'),
      );
      el.pager.hidden = true;
      return;
    }

    const pages = Math.ceil(rows.length / PAGE_SIZE);
    if (state.page > pages - 1) state.page = pages - 1;
    const start = state.page * PAGE_SIZE;
    const end = Math.min(start + PAGE_SIZE, rows.length);

    const rowElements = [];
    for (let i = start; i < end; i += 1) {
      rowElements.push(sectionRow(rows[i]));
    }
    el.rows.replaceChildren(...rowElements);

    el.pager.hidden = false;
    const of = rows.length === data.sections.length
      ? number.format(rows.length)
      : `${number.format(rows.length)} matching`;
    el.range.textContent = `${number.format(start + 1)}–${number.format(end)} of ${of}`;
    el.prev.disabled = state.page === 0;
    el.next.disabled = state.page >= pages - 1;
  }

  function renderSkeletonRows() {
    const rows = [];
    for (let r = 0; r < 8; r += 1) {
      const tr = make('tr');
      for (let c = 0; c < COLUMN_COUNT; c += 1) {
        const td = make('td');
        td.append(make('span', 'skeleton skeleton--cell'));
        tr.append(td);
      }
      rows.push(tr);
    }
    el.rows.replaceChildren(...rows);
  }

  // ---------- Add / Edit / Delete ----------

  function openAddDialog() {
    state.editingId = null;
    el.dialogTitle.textContent = 'Add course section';
    el.dialogSubmit.textContent = 'Add section';
    el.fieldId.value = '';
    el.fieldId.disabled = false;
    el.fieldIdHint.textContent = 'IDs < 1000 replicate to Node 2; IDs >= 1000 replicate to Node 3.';
    el.fieldSection.value = '';
    el.fieldTitle.value = '';
    el.fieldRoom.value = '';
    el.fieldSchedule.value = '';
    el.fieldEnlisted.value = '0';
    el.fieldCapacity.value = '';
    showFormError('');
    el.dialog.showModal();
    el.fieldId.focus();
  }

  function openEditDialog(section) {
    state.editingId = section.id;
    el.dialogTitle.textContent = `Edit section #${section.id}`;
    el.dialogSubmit.textContent = 'Save changes';
    el.fieldId.value = String(section.id);
    el.fieldId.disabled = true;
    const frag = section.id < 1000 ? 'Node 2' : 'Node 3';
    el.fieldIdHint.textContent = `Updates Node 1 and ${frag}.`;
    el.fieldSection.value = section.section;
    el.fieldTitle.value = section.courseTitle;
    el.fieldRoom.value = section.room;
    el.fieldSchedule.value = section.time;
    el.fieldEnlisted.value = String(section.enlisted);
    el.fieldCapacity.value = String(section.capacity);
    showFormError('');
    el.dialog.showModal();
    el.fieldTitle.focus();
  }

  function closeDialog() {
    if (el.dialog.open) el.dialog.close();
  }

  async function handleFormSubmit(event) {
    event.preventDefault();
    if (state.saving) return;

    const id = Number.parseInt(el.fieldId.value, 10);
    const enlisted = Number.parseInt(el.fieldEnlisted.value, 10);
    const capacity = Number.parseInt(el.fieldCapacity.value, 10);
    const courseTitle = el.fieldTitle.value.trim();
    const sectionCode = el.fieldSection.value.trim();
    const room = el.fieldRoom.value.trim();
    const schedule = el.fieldSchedule.value.trim();

    if (state.editingId === null && (!Number.isInteger(id) || id < 0)) {
      showFormError('Section ID must be a non-negative integer.');
      return;
    }
    if (!courseTitle || !sectionCode || !room || !schedule) {
      showFormError('Course title, section, room, and schedule are required.');
      return;
    }
    if (!Number.isInteger(enlisted) || enlisted < 0 || !Number.isInteger(capacity) || capacity < 0) {
      showFormError('Enlisted and capacity must be non-negative integers.');
      return;
    }
    if (enlisted > capacity) {
      showFormError('Enlisted cannot exceed capacity.');
      return;
    }

    const payload = {
      course_title: courseTitle,
      section: sectionCode,
      room,
      schedule,
      enlisted,
      capacity,
    };

    let url = `${API_BASE}/sections`;
    let method = 'POST';
    if (state.editingId !== null) {
      url = `${API_BASE}/sections/${state.editingId}`;
      method = 'PUT';
    } else {
      payload.id = id;
    }

    state.saving = true;
    el.dialogSubmit.disabled = true;
    showFormError('');

    try {
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(text || `Request failed (${res.status})`);
      }
      closeDialog();
      await load();
    } catch (err) {
      showFormError(err.message);
    } finally {
      state.saving = false;
      el.dialogSubmit.disabled = false;
    }
  }

  async function handleDelete(section) {
    const ok = window.confirm(`Delete section #${section.id} (${section.courseTitle} ${section.section}) from Node 1 and its fragment?`);
    if (!ok) return;

    try {
      const res = await fetch(`${API_BASE}/sections/${section.id}`, { method: 'DELETE' });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(text || `Delete failed (${res.status})`);
      }
      showAlert('');
      await load();
    } catch (err) {
      showAlert(`Could not delete section #${section.id}: ${err.message}`);
    }
  }

  // ---------- Data ----------

  async function load() {
    if (state.loading) return;
    state.loading = true;
    el.refresh.disabled = true;
    el.refresh.setAttribute('aria-busy', 'true');

    const controller = new AbortController();
    const timeout = setTimeout(function () {
      controller.abort();
    }, REQUEST_TIMEOUT_MS);

    try {
      const res = await fetch(`${API_BASE}/dashboard`, { signal: controller.signal, cache: 'no-store' });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `The API server answered ${res.status}.`);
      }
      state.data = await res.json();
      showAlert('');
      renderOverall(state.data);
      renderNodes(state.data.nodes);
      renderReplication(state.data.replication);
      renderTotals(state.data);
      renderTable();
    } catch (err) {
      const reason = err.name === 'AbortError'
        ? 'The API server took too long to answer.'
        : `The API server (${API_BASE}) could not be reached.`;
      showAlert(`${reason} Showing the last data received. Retrying every ${REFRESH_MS / 1000} seconds.`);
      if (!state.data) {
        el.overall.dataset.state = 'down';
        el.overallText.textContent = 'API unreachable';
        el.replicationOverall.dataset.state = 'unavailable';
        el.replicationOverallText.textContent = 'Unavailable';
        el.totalSections.textContent = '—';
        el.totalEnlisted.textContent = '—';
        el.totalAvailable.textContent = '—';
        el.rows.replaceChildren(
          messageRow('Could not load sections', 'Check that the API server is running (npm run api), then press Refresh.'),
        );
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
  el.addSection.addEventListener('click', openAddDialog);
  el.dialogClose.addEventListener('click', closeDialog);
  el.dialogCancel.addEventListener('click', closeDialog);
  el.form.addEventListener('submit', handleFormSubmit);

  el.search.addEventListener('input', function () {
    state.query = el.search.value;
    state.page = 0;
    if (state.data) renderTable();
  });

  el.prev.addEventListener('click', function () {
    if (state.page > 0) {
      state.page -= 1;
      renderTable();
    }
  });

  el.next.addEventListener('click', function () {
    state.page += 1;
    renderTable();
  });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      load();
    } else {
      clearTimeout(state.timer);
    }
  });

  renderSkeletonRows();
  load();
})();
