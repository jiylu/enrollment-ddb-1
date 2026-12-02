/* global __API_PORT__ */
const apiPort = typeof __API_PORT__ !== 'undefined' ? __API_PORT__ : 3001;
const host = window.location.hostname || 'localhost';

export const API_BASE = window.API_BASE || `http://${host}:${apiPort}`;

export async function fetchDashboard(signal) {
  const res = await fetch(`${API_BASE}/dashboard`, { signal, cache: 'no-store' });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `The API server answered ${res.status}.`);
  }
  return res.json();
}

export async function createSection(payload) {
  const res = await fetch(`${API_BASE}/sections`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(text || `Request failed (${res.status})`);
  }
  return text;
}

export async function updateSection(id, payload) {
  const res = await fetch(`${API_BASE}/sections/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(text || `Request failed (${res.status})`);
  }
  return text;
}

export async function deleteSection(id) {
  const res = await fetch(`${API_BASE}/sections/${id}`, { method: 'DELETE' });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(text || `Delete failed (${res.status})`);
  }
  return text;
}

export async function changeEnlistment(id, action, isolationLevel) {
  const res = await fetch(`${API_BASE}/sections/${id}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ isolationLevel }),
  });
  const body = await res.json().catch(() => ({}));
  return {
    ok: res.ok,
    code: res.status,
    status: body.status,
    error: body.error,
    replication: body.replication || null,
  };
}
