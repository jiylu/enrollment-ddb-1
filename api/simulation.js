const VALID_NODE_IDS = Object.freeze([1, 2, 3]);

const UNAVAILABLE_CODES = new Set([
  'SIMULATED_NODE_DOWN',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'ECONNRESET',
  'PROTOCOL_CONNECTION_LOST',
  'ER_CON_COUNT_ERROR',
]);

const downNodes = new Set();
const failReplication = { toCentral: false, toFragment: false };
let crashBeforeCommit = false;
let pauseAutoSync = false;

function simError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function assertNodeId(nodeId) {
  if (!VALID_NODE_IDS.includes(nodeId)) {
    throw new RangeError(`Invalid node id: ${nodeId}`);
  }
}

function isUnavailableError(err) {
  if (!err) return false;
  if (UNAVAILABLE_CODES.has(err.code)) return true;
  return typeof err.message === 'string' && /timed out|ECONNREFUSED|simulated offline/i.test(err.message);
}

function isNodeDown(nodeId) {
  return downNodes.has(nodeId);
}

function isReplicationBlocked(sourceNode, targetNode) {
  if (sourceNode === 1 && targetNode !== 1) return failReplication.toFragment;
  if (sourceNode !== 1 && targetNode === 1) return failReplication.toCentral;
  return false;
}

function shouldCrashBeforeCommit() {
  return crashBeforeCommit;
}

function isAutoSyncPaused() {
  return pauseAutoSync;
}

function getState() {
  return {
    downNodes: [...downNodes].sort((a, b) => a - b),
    failReplication: { ...failReplication },
    crashBeforeCommit,
    pauseAutoSync,
  };
}

function setNodeDown(nodeId, down) {
  assertNodeId(nodeId);
  if (down) downNodes.add(nodeId);
  else downNodes.delete(nodeId);
  return getState();
}

function setFaults(patch = {}) {
  if (typeof patch.toCentral === 'boolean') failReplication.toCentral = patch.toCentral;
  if (typeof patch.toFragment === 'boolean') failReplication.toFragment = patch.toFragment;
  if (typeof patch.crashBeforeCommit === 'boolean') crashBeforeCommit = patch.crashBeforeCommit;
  if (typeof patch.pauseAutoSync === 'boolean') pauseAutoSync = patch.pauseAutoSync;
  return getState();
}

function reset() {
  downNodes.clear();
  failReplication.toCentral = false;
  failReplication.toFragment = false;
  crashBeforeCommit = false;
  pauseAutoSync = false;
  return getState();
}

module.exports = {
  VALID_NODE_IDS,
  simError,
  isUnavailableError,
  isNodeDown,
  isReplicationBlocked,
  shouldCrashBeforeCommit,
  isAutoSyncPaused,
  getState,
  setNodeDown,
  setFaults,
  reset,
};
