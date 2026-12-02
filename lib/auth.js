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
      const parts = Buffer.from(token, 'base64').toString('utf8').split(':');
      const email = (parts[0] || '').toLowerCase();

      let company = 'Company Workspace';
      let tenantId = parts[1] || email.split('@')[0];
      let name = email.split('@')[0];
      let role = 'admin';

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

      // Check if user already exists
      const getCmd = new GetItemCommand({
        TableName: AUTH_TABLE,
        Key: { email: { S: email } }
      });
      const existing = await client.send(getCmd);
      if (existing.Item && existing.Item.email) {
        return res.status(409).json({ ok: false, error: 'An account with this email already exists. Please sign in.' });
      }

      // Store user in Checkmate Sovereign Store
      const putCmd = new PutItemCommand({
        TableName: AUTH_TABLE,
        Item: {
          email: { S: email },
          password: { S: password },
          name: { S: name },
          company: { S: company },
          tenantId: { S: tenantId },
          role: { S: role },
          created_at: { N: String(Date.now()) }
        }
      });
      await client.send(putCmd);

      // Auto-provision tenant API key
      await ensureTenantApiKey(client, tenantId, company);

      const token = Buffer.from(`${email}:${tenantId}:${Date.now()}`).toString('base64');
      return res.status(201).json({
        ok: true,
        token,
        user: { email, name, company, tenantId, role },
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

      if (result.Item && result.Item.password && result.Item.password.S === password) {
        let name = result.Item.name ? result.Item.name.S : email.split('@')[0];
        let company = result.Item.company ? result.Item.company.S : (name + ' Workspace');
        let tenantId = result.Item.tenantId ? result.Item.tenantId.S : email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '-');
        let role = result.Item.role ? result.Item.role.S : 'admin';

        if (!result.Item.company || !result.Item.tenantId) {
          try {
            await client.send(new UpdateItemCommand({
              TableName: AUTH_TABLE,
              Key: { email: { S: email } },
              UpdateExpression: 'SET company = :c, tenantId = :t',
              ExpressionAttributeValues: {
                ':c': { S: company },
                ':t': { S: tenantId }
              }
            }));
          } catch (upErr) {}
        }

        await ensureTenantApiKey(client, tenantId, company);

        const user = { email, name, company, tenantId, role };
        const token = Buffer.from(`${email}:${tenantId}:${Date.now()}`).toString('base64');
        return res.status(200).json({ ok: true, token, user, source: STORAGE_MODE });
      } else if (result.Item && result.Item.password && result.Item.password.S !== password) {
        return res.status(401).json({ ok: false, error: 'Incorrect password for this account.' });
      }

      return res.status(401).json({ ok: false, error: 'Account not found. Switch to Create Account to register.' });
    }

    return res.status(400).json({ ok: false, error: 'Unknown action' });
  } catch (err) {
    console.error('Auth handler error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
};
