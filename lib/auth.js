const crypto = require('crypto');
const {
  getClient,
  STORAGE_MODE,
  AUTH_TABLE,
  DATA_TABLE,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
  ScanCommand
} = require('./_db');
const { hashPassword, verifyPassword, signToken, verifyToken } = require('./_security');

// Helper to ensure initial API key exists for a tenant
async function ensureTenantApiKey(client, tenantId, company) {
  if (!client || !tenantId) return null;
  try {
    const scanCmd = new ScanCommand({
      TableName: DATA_TABLE,
      FilterExpression: 'begins_with(PK, :pk) AND tenantId = :tid',
      ExpressionAttributeValues: {
        ':pk': { S: 'CHECKMATE#KEYS' },
        ':tid': { S: tenantId }
      }
    });
    const res = await client.send(scanCmd);
    if (res.Items && res.Items.length > 0) {
      return res.Items[0].key ? res.Items[0].key.S : null;
    }

    // Provision new active key for this tenant
    const keyId = crypto.randomBytes(4).toString('hex');
    const apiKey = 'cm_live_' + crypto.randomBytes(16).toString('hex');
    await client.send(new PutItemCommand({
      TableName: DATA_TABLE,
      Item: {
        PK: { S: 'CHECKMATE#KEYS' },
        SK: { S: `KEY#${keyId}` },
        name: { S: `${company || 'Company'} Production API Key` },
        key: { S: apiKey },
        prefix: { S: apiKey.substring(0, 10) + '...' },
        status: { S: 'ACTIVE' },
        tenantId: { S: tenantId },
        company: { S: company || 'Company Workspace' },
        scopes: { S: JSON.stringify(['read', 'protected_read', 'workspace_activation']) },
        created_at: { S: new Date().toISOString() }
      }
    }));
    return apiKey;
  } catch (err) {
    console.error('Error ensuring tenant API key:', err);
    return null;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const action = body.action || req.query?.action || 'me';
    const client = getClient();

    if (req.method === 'GET' || action === 'me') {
      const authHeader = req.headers.authorization || '';
      if (!authHeader.startsWith('Bearer ')) {
        return res.status(200).json({
          authenticated: false,
          user: null,
          storage: { mode: STORAGE_MODE, connected: true }
        });
      }
      const token = authHeader.replace('Bearer ', '').trim();
      const verified = verifyToken(token);
      if (!verified) {
        return res.status(401).json({
          authenticated: false,
          user: null,
          error: 'Invalid or expired session token',
          storage: { mode: STORAGE_MODE, connected: true }
        });
      }

      const email = String(verified.email).toLowerCase();
      let company = verified.company || 'Company Workspace';
      let tenantId = verified.tenantId || email.split('@')[0];
      let name = verified.name || email.split('@')[0];
      let role = verified.role || 'admin';

      if (client && email) {
        try {
          const userRes = await client.send(new GetItemCommand({
            TableName: AUTH_TABLE,
            Key: { email: { S: email } }
          }));
          if (userRes && userRes.Item) {
            name = userRes.Item.name ? userRes.Item.name.S : name;
            company = userRes.Item.company ? userRes.Item.company.S : company;
            tenantId = userRes.Item.tenantId ? userRes.Item.tenantId.S : tenantId;
            role = userRes.Item.role ? userRes.Item.role.S : role;
          }
        } catch (e) {}
      }

      return res.status(200).json({
        authenticated: true,
        user: { email, name, company, tenantId, role },
        storage: { mode: STORAGE_MODE, connected: true }
      });
    }

    if (action === 'register' || action === 'signup') {
      const email = (body.email || '').trim().toLowerCase();
      const password = (body.password || '').trim();
      const name = (body.name || '').trim() || email.split('@')[0];
      let company = (body.company || body.organization || '').trim();
      const role = (body.role || '').trim() || 'admin';

      if (!email || !password) {
        return res.status(400).json({ ok: false, error: 'Email and password are required' });
      }

      if (password.length < 4) {
        return res.status(400).json({ ok: false, error: 'Password must be at least 4 characters' });
      }

      if (!company) {
        company = name + ' Workspace';
      }

      const slug = company.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
      const tenantId = slug || ('tenant-' + crypto.randomBytes(3).toString('hex'));

      const getCmd = new GetItemCommand({
        TableName: AUTH_TABLE,
        Key: { email: { S: email } }
      });
      const existing = await client.send(getCmd);
      if (existing.Item && existing.Item.email) {
        return res.status(409).json({ ok: false, error: 'An account with this email already exists. Please sign in.' });
      }

      const passwordHash = hashPassword(password);
      const putCmd = new PutItemCommand({
        TableName: AUTH_TABLE,
        Item: {
          email: { S: email },
          password: { S: passwordHash },
          name: { S: name },
          company: { S: company },
          tenantId: { S: tenantId },
          role: { S: role },
          created_at: { N: String(Date.now()) }
        }
      });
      await client.send(putCmd);

      const apiKey = await ensureTenantApiKey(client, tenantId, company);

      const user = { email, name, company, tenantId, role };
      const token = signToken(user);
      return res.status(201).json({
        ok: true,
        token,
        apiKey,
        user,
        source: STORAGE_MODE
      });
    }

    if (action === 'login') {
      const email = (body.email || '').trim().toLowerCase();
      const password = (body.password || '').trim();

      if (!email || !password) {
        return res.status(400).json({ ok: false, error: 'Email and password are required' });
      }

      const cmd = new GetItemCommand({
        TableName: AUTH_TABLE,
        Key: { email: { S: email } }
      });
      const result = await client.send(cmd);

      if (result.Item && result.Item.password) {
        const storedPass = result.Item.password.S;
        if (!verifyPassword(password, storedPass)) {
          return res.status(401).json({ ok: false, error: 'Incorrect password for this account.' });
        }

        let name = result.Item.name ? result.Item.name.S : email.split('@')[0];
        let company = result.Item.company ? result.Item.company.S : (name + ' Workspace');
        let tenantId = result.Item.tenantId ? result.Item.tenantId.S : email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '-');
        let role = result.Item.role ? result.Item.role.S : 'admin';

        // Upgrade legacy plaintext password to scrypt hash automatically
        const needsHashUpgrade = !storedPass.startsWith('scrypt$');
        if (!result.Item.company || !result.Item.tenantId || needsHashUpgrade) {
          try {
            const newHash = needsHashUpgrade ? hashPassword(password) : storedPass;
            await client.send(new UpdateItemCommand({
              TableName: AUTH_TABLE,
              Key: { email: { S: email } },
              UpdateExpression: 'SET company = :c, tenantId = :t, password = :p',
              ExpressionAttributeValues: {
                ':c': { S: company },
                ':t': { S: tenantId },
                ':p': { S: newHash }
              }
            }));
          } catch (upErr) {}
        }

        const apiKey = await ensureTenantApiKey(client, tenantId, company);

        const user = { email, name, company, tenantId, role };
        const token = signToken(user);
        return res.status(200).json({ ok: true, token, apiKey, user, source: STORAGE_MODE });
      }

      return res.status(401).json({ ok: false, error: 'Account not found. Switch to Create Account to register.' });
    }

    return res.status(400).json({ ok: false, error: 'Unknown action' });
  } catch (err) {
    console.error('Auth handler error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
};
