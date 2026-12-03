/* global __API_PORT__, __API_URL__ */
const configuredUrl = (
  import.meta.env.VITE_API_URL ||
  (typeof __API_URL__ !== 'undefined' ? __API_URL__ : '')
).trim().replace(/\/+$/, '');
const apiPort = typeof __API_PORT__ !== 'undefined' ? __API_PORT__ : 3001;
const host = window.location.hostname || 'localhost';

export const API_BASE = window.API_BASE || configuredUrl || `http://${host}:${apiPort}`;

async function requestText(path, options = {}, fallbackPrefix = 'Request failed') {
  const res = await fetch(`${API_BASE}${path}`, options);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(text || `${fallbackPrefix} (${res.status})`);
  }
  return text;
}

async function requestJson(path, options = {}, fallbackMessage = 'Request failed') {
  const res = await fetch(`${API_BASE}${path}`, options);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error((data && data.error) || `${fallbackMessage} (${res.status})`);
  }
  return data;
}

function jsonPost(body) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export function fetchDashboard(signal) {
  return requestJson('/dashboard', { signal, cache: 'no-store' }, 'The API server answered an error');
}

export function createSection(payload) {
  return requestText('/sections', jsonPost(payload));
}

export function updateSection(id, payload) {
  return requestText(`/sections/${id}`, { ...jsonPost(payload), method: 'PUT' });
}

export function deleteSection(id) {
  return requestText(`/sections/${id}`, { method: 'DELETE' }, 'Delete failed');
}

export async function changeEnlistment(id, action, isolationLevel, originNode) {
  const body = originNode ? { isolationLevel, originNode } : { isolationLevel };
  const res = await fetch(`${API_BASE}/sections/${id}/${action}`, jsonPost(body));
  const data = await res.json().catch(() => ({}));
  return {
    ok: res.ok,
    code: res.status,
    status: data.status,
    nodeId: data.nodeId || 1,
    error: data.error,
    replication: data.replication || null,
  };
}

export function fetchRecoveryState(signal) {
  return requestJson('/recovery/state', { signal, cache: 'no-store' }, 'Recovery state failed');
}

export function fetchRecoveryLogs({ filter = 'pending', targetNode = null, limit = 100 } = {}, signal) {
  const params = new URLSearchParams();
  if (filter) params.set('filter', filter);
  if (targetNode) params.set('targetNode', String(targetNode));
  if (limit) params.set('limit', String(limit));
  return requestJson(`/recovery/logs?${params.toString()}`, { signal, cache: 'no-store' }, 'Recovery logs failed');
}

export function simulateNodeFailure(nodeId) {
  return requestJson(`/recovery/nodes/${nodeId}/fail`, { method: 'POST' }, `Could not simulate Node ${nodeId} failure`);
}

export function recoverNode(nodeId) {
  return requestJson(`/recovery/nodes/${nodeId}/recover`, { method: 'POST' }, `Could not recover Node ${nodeId}`);
}

export function updateReplicationSimulation(payload) {
  return requestJson('/recovery/replication/fail', jsonPost(payload), 'Could not update simulation settings');
}

export function createCheckpoint() {
  return requestJson('/recovery/checkpoint', { method: 'POST' }, 'Could not create checkpoint');
}
