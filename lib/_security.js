const crypto = require('crypto');

function getAuthSecret() {
  if (process.env.AUTH_SECRET) return process.env.AUTH_SECRET;
  const seed = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || 'checkmate-local-dev-secret';
  return crypto.createHash('sha256').update('cm-auth:' + seed).digest('hex');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, stored) {
  if (!stored || !password) return false;
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const salt = parts[1];
    const expectedHex = parts[2];
    try {
      const actualBuf = crypto.scryptSync(String(password), salt, 32, { N: 16384, r: 8, p: 1 });
      const expectedBuf = Buffer.from(expectedHex, 'hex');
      if (actualBuf.length !== expectedBuf.length) return false;
      return crypto.timingSafeEqual(actualBuf, expectedBuf);
    } catch (e) {
      return false;
    }
  }
  // Legacy plaintext compatibility
  const a = Buffer.from(String(password), 'utf8');
  const b = Buffer.from(String(stored), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function toBase64Url(str) {
  return Buffer.from(str, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function fromBase64Url(b64u) {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
  return Buffer.from(b64 + pad, 'base64').toString('utf8');
}

function signToken(payload) {
  const data = {
    email: payload.email,
    tenantId: payload.tenantId,
    role: payload.role || 'admin',
    name: payload.name || '',
    company: payload.company || '',
    iat: Date.now()
  };
  const body = toBase64Url(JSON.stringify(data));
  const sig = crypto.createHmac('sha256', getAuthSecret()).update(body).digest('hex');
  return `${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;
  const body = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!body || !sig) return null;

  const expectedSig = crypto.createHmac('sha256', getAuthSecret()).update(body).digest('hex');
  try {
    const a = Buffer.from(sig, 'hex');
    const b = Buffer.from(expectedSig, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const parsed = JSON.parse(fromBase64Url(body));
    if (!parsed || !parsed.email) return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

module.exports = {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken
};
