const express = require('express');
const handlers = require('./handlers');

const router = express.Router();

router.get('/health', handlers.getHealth);
router.get('/replication', handlers.getReplication);
router.get('/dashboard', handlers.getDashboard);
router.get('/sections', handlers.getSections);
router.post('/sections', handlers.createSection);
router.put('/sections/:id', handlers.updateSection);
router.delete('/sections/:id', handlers.deleteSection);
router.all('/sections', handlers.methodNotAllowed);
router.all('/sections/:id', handlers.methodNotAllowed);

module.exports = router;
