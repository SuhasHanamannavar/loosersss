const authHandler = require('../lib/auth');
const syncHandler = require('../lib/sync');
const keysHandler = require('../lib/keys');
const activateHandler = require('../lib/activate');
const verifyHandler = require('../lib/verify');
const healthHandler = require('../lib/health');
const masterPromptHandler = require('../lib/master-prompt');
const scriptHandler = require('../lib/script');
const viewScriptHandler = require('../lib/view-script');

const ROUTES = {
  auth: authHandler,
  sync: syncHandler,
  keys: keysHandler,
  activate: activateHandler,
  verify: verifyHandler,
  health: healthHandler,
  'master-prompt': masterPromptHandler,
  script: scriptHandler,
  'activate.ps1': scriptHandler,
  'view-script': viewScriptHandler,
  'view.ps1': viewScriptHandler
};

module.exports = async function handler(req, res) {
  let route = (req.query && req.query.route ? String(req.query.route) : '').trim();
  if (!route && req.url) {
    const cleanPath = req.url.split('?')[0].replace(/^\/+/, '');
    route = cleanPath.replace(/^api\/?/, '');
  }
  route = route.replace(/\/+$/, '').toLowerCase();

  const fn = ROUTES[route];
  if (!fn) {
    res.setHeader('Content-Type', 'application/json');
    return res.status(404).json({ ok: false, error: `Unknown API route: /api/${route}` });
  }
  return fn(req, res);
};
