const authHandler = require('../lib/auth');
const syncHandler = require('../lib/sync');
const keysHandler = require('../lib/keys');
const activateHandler = require('../lib/activate');
const verifyHandler = require('../lib/verify');
const healthHandler = require('../lib/health');
const masterPromptHandler = require('../lib/master-prompt');
const scriptHandler = require('../lib/script');
const viewScriptHandler = require('../lib/view-script');
const { HAS_UPSTASH } = require('../lib/_db');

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

const UPSTREAM_ORIGIN = process.env.CHECKMATE_UPSTREAM_ORIGIN || 'https://checkmateee-self.vercel.app';
const STATIC_SCRIPT_ROUTES = new Set(['script', 'activate.ps1', 'view-script', 'view.ps1', 'master-prompt']);

async function proxyToUpstashOrigin(req, res, route) {
  const qsIdx = (req.url || '').indexOf('?');
  const rawQuery = qsIdx >= 0 ? req.url.slice(qsIdx + 1) : '';
  const params = new URLSearchParams(rawQuery);
  params.delete('route');
  const qs = params.toString();
  const targetUrl = `${UPSTREAM_ORIGIN}/api/${route}${qs ? '?' + qs : ''}`;

  const forwardHeaders = {
    'x-cm-proxied': '1'
  };
  for (const h of ['content-type', 'authorization', 'x-checkmate-tenant', 'x-checkmate-key', 'accept']) {
    if (req.headers[h]) forwardHeaders[h] = req.headers[h];
  }

  const fetchOpts = {
    method: req.method,
    headers: forwardHeaders
  };
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined) {
    fetchOpts.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    if (!forwardHeaders['content-type']) {
      forwardHeaders['content-type'] = 'application/json';
    }
  }

  const upRes = await fetch(targetUrl, fetchOpts);
  const text = await upRes.text();
  res.setHeader('Content-Type', upRes.headers.get('content-type') || 'application/json');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-checkmate-tenant, x-checkmate-key');
  return res.status(upRes.status).send(text);
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-checkmate-tenant, x-checkmate-key');
    return res.status(200).end();
  }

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

  // If deployed on a Vercel project without Upstash env vars, proxy API calls to the Upstash-backed origin
  if (!HAS_UPSTASH && process.env.VERCEL === '1' && !req.headers['x-cm-proxied'] && !STATIC_SCRIPT_ROUTES.has(route)) {
    try {
      return await proxyToUpstashOrigin(req, res, route);
    } catch (err) {
      console.error('Upstream proxy error:', err);
    }
  }

  return fn(req, res);
};
