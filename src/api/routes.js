const express = require('express');
const handlers = require('./handlers');

const apiRoutes = express.Router();
apiRoutes.get('/health', handlers.getHealth);
apiRoutes.get('/sections', handlers.getSections);
apiRoutes.post('/sections', handlers.createSection);
apiRoutes.all('/sections', handlers.methodNotAllowed);

const dashboardRoutes = express.Router();
dashboardRoutes.get('/api/dashboard', handlers.getDashboard);

module.exports = { apiRoutes, dashboardRoutes };
