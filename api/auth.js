const crypto = require('crypto');
const { GetItemCommand, PutItemCommand, UpdateItemCommand, ScanCommand } = require('@aws-sdk/client-dynamodb');
const { getClient, REGION, AUTH_TABLE, DATA_TABLE } = require('./_db');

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
          aws: { region: REGION, connected: true }
        });
      }
      const token = authHeader.replace('Bearer ', '').trim();
      const parts = Buffer.from(token, 'base64').toString('utf8').split(':');
      const email = (parts[0] || '').toLowerCase();

      let company = email === 'webofjee@gmail.com' ? 'Silica Semiconductor' : 'Company Workspace';
      let tenantId = email === 'webofjee@gmail.com' ? 'silica' : (email === 'hanamannavarsuhas17@gmail.com' ? 'hanamannavar-tech' : email.split('@')[0]);
      let name = email === 'webofjee@gmail.com' ? 'Suhas Hanamannavar' : email.split('@')[0];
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
        aws: { region: REGION, connected: true }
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
        company = email === 'webofjee@gmail.com' ? 'Silica Semiconductor' : (name + ' Technologies');
      }

      let tenantId = '';
      if (email === 'webofjee@gmail.com') {
        tenantId = 'silica';
      } else {
        const slug = company.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
        tenantId = slug && slug !== 'silica' ? slug : ('tenant-' + crypto.randomBytes(3).toString('hex'));
      }

      if (!client) {
        return res.status(500).json({ ok: false, error: 'AWS DynamoDB client not configured' });
      }

      // Check if user already exists
      try {
        const getCmd = new GetItemCommand({
          TableName: AUTH_TABLE,
          Key: { email: { S: email } }
        });
        const existing = await client.send(getCmd);
        if (existing.Item && existing.Item.email) {
          return res.status(409).json({ ok: false, error: 'An account with this email already exists. Please sign in.' });
        }
      } catch (checkErr) {
        console.error('Error checking existing user:', checkErr);
      }

      // Create new user in DynamoDB
      try {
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
          source: 'AWS DynamoDB'
        });
      } catch (putErr) {
        console.error('Error saving user to DynamoDB:', putErr);
        return res.status(500).json({ ok: false, error: 'Failed to create user in DynamoDB: ' + putErr.message });
      }
    }

    if (action === 'login') {
      const email = (body.email || '').trim().toLowerCase();
      const password = (body.password || '').trim();

      if (!email || !password) {
        return res.status(400).json({ ok: false, error: 'Email and password are required' });
      }

      // Check AWS DynamoDB users table if client available
      try {
        if (client) {
          const cmd = new GetItemCommand({
            TableName: AUTH_TABLE,
            Key: { email: { S: email } }
          });
          const result = await client.send(cmd);
          if (result.Item && result.Item.password && result.Item.password.S === password) {
            let name = result.Item.name ? result.Item.name.S : email.split('@')[0];
            let company = result.Item.company ? result.Item.company.S : '';
            let tenantId = result.Item.tenantId ? result.Item.tenantId.S : '';
            let role = result.Item.role ? result.Item.role.S : 'admin';

            // Auto-assign company & tenantId if missing on legacy accounts
            if (!company || !tenantId) {
              if (email === 'webofjee@gmail.com') {
                company = 'Silica Semiconductor';
                tenantId = 'silica';
              } else if (email === 'hanamannavarsuhas17@gmail.com') {
                company = 'Hanamannavar Technologies';
                tenantId = 'hanamannavar-tech';
              } else {
                company = (result.Item.name ? result.Item.name.S : email.split('@')[0]) + ' Technologies';
                tenantId = email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '-');
              }

              // Update in DynamoDB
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

            // Ensure tenant has an active company API key
            await ensureTenantApiKey(client, tenantId, company);

            const user = { email, name, company, tenantId, role };
            const token = Buffer.from(`${email}:${tenantId}:${Date.now()}`).toString('base64');
            return res.status(200).json({ ok: true, token, user, source: 'AWS DynamoDB' });
          } else if (result.Item && result.Item.password && result.Item.password.S !== password) {
            return res.status(401).json({ ok: false, error: 'Incorrect password for this account.' });
          }
        }
      } catch (dbErr) {
        console.error('DynamoDB auth check error:', dbErr);
      }

      // Fallback admin check if table item not yet provisioned
      if (email === 'webofjee@gmail.com' && password === 'Suhas@2007') {
        const user = { email, name: 'Suhas Hanamannavar', company: 'Silica Semiconductor', tenantId: 'silica', role: 'admin' };
        const token = Buffer.from(`${email}:silica:${Date.now()}`).toString('base64');
        return res.status(200).json({ ok: true, token, user, source: 'AWS Admin' });
      }

      return res.status(401).json({ ok: false, error: 'Account not found or invalid credentials. Use Create Account if you are new.' });
    }

    return res.status(400).json({ ok: false, error: 'Unknown action' });
  } catch (err) {
    console.error('Auth handler error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
};
