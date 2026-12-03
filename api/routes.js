const express = require('express');
const handlers = require('./handlers');

const router = express.Router();

router.get('/healthz', (req, res) => {
  res.status(200).type('text/plain').send('ok');
});
router.get('/health', handlers.getHealth);
router.get('/replication', handlers.getReplication);
router.get('/dashboard', handlers.getDashboard);
router.get('/sections', handlers.getSections);
router.post('/sections', handlers.createSection);
router.put('/sections/:id', handlers.updateSection);
router.delete('/sections/:id', handlers.deleteSection);
router.post('/sections/:id/enlist', handlers.adjustEnlistment(1));
router.post('/sections/:id/withdraw', handlers.adjustEnlistment(-1));

router.get('/recovery/state', handlers.getRecoveryState);
router.get('/recovery/logs', handlers.getRecoveryLogs);
router.post('/recovery/nodes/:id/fail', handlers.failNode);
router.post('/recovery/nodes/:id/recover', handlers.recoverNodeHandler);
router.post('/recovery/replication/fail', handlers.setReplicationFailureHandler);
router.post('/recovery/checkpoint', handlers.createCheckpointHandler);

router.all('/sections', handlers.methodNotAllowed);
router.all('/sections/:id', handlers.methodNotAllowed);

module.exports = router;
