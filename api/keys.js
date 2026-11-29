const crypto = require('crypto');
const { ScanCommand, PutItemCommand, UpdateItemCommand, DeleteItemCommand, GetItemCommand } = require('@aws-sdk/client-dynamodb');
const { getClient, DATA_TABLE, AUTH_TABLE, MASTER_PROMPT } = require('./_db');

// Resolve caller's tenantId & email
async function resolveTenant(req, client) {
  let tenantId = (req.query?.tenantId || req.headers['x-checkmate-tenant'] || '').trim();
  let email = '';

  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.replace('Bearer ', '').trim();
    try {
      const parts = Buffer.from(token, 'base64').toString('utf8').split(':');
      email = (parts[0] || '').toLowerCase().trim();
      if (parts.length >= 3 && parts[1]) {
        tenantId = parts[1].trim();
      }
    } catch (e) {}
  }

  if (!tenantId && email) {
    if (email === 'webofjee@gmail.com') {
      tenantId = 'silica';
    } else if (email === 'hanamannavarsuhas17@gmail.com') {
      tenantId = 'hanamannavar-tech';
    } else if (client) {
      try {
        const uRes = await client.send(new GetItemCommand({
          TableName: AUTH_TABLE,
          Key: { email: { S: email } }
        }));
        if (uRes && uRes.Item && uRes.Item.tenantId) {
          tenantId = uRes.Item.tenantId.S;
        }
      } catch (e) {}
    }
  }

  if (!tenantId) {
    tenantId = email ? email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '-') : 'silica';
  }

  return { tenantId, email };
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-checkmate-tenant');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const client = getClient();
  const origin = req.headers.host ? `https://${req.headers.host}` : 'https://checkmateee.vercel.app';
  const { tenantId, email } = await resolveTenant(req, client);
  const isSilicaTenant = tenantId === 'silica' || email === 'webofjee@gmail.com';

  try {
    // ---------------- LIST KEYS ----------------
    if (req.method === 'GET') {
      if (!client) {
        return res.status(200).json({ ok: true, keys: [], tenantId });
      }

      const scanCmd = new ScanCommand({
        TableName: DATA_TABLE,
        FilterExpression: 'begins_with(PK, :pk)',
        ExpressionAttributeValues: {
          ':pk': { S: 'CHECKMATE#KEYS' }
        }
      });
      const result = await client.send(scanCmd);
      const allItems = result.Items || [];

      const keys = allItems
        .filter(item => {
          const itemTenant = item.tenantId ? item.tenantId.S : null;
          if (isSilicaTenant) {
            return !itemTenant || itemTenant === 'silica' || itemTenant === 'webofjee@gmail.com' || itemTenant === 'none';
          }
          return itemTenant === tenantId;
        })
        .map(item => ({
          id: item.SK.S.replace('KEY#', ''),
          name: item.name ? item.name.S : 'API Key',
          apiKey: item.key ? item.key.S : '',
          prefix: item.prefix ? item.prefix.S : (item.key ? item.key.S.substring(0, 10) + '...' : 'ck_live_***'),
          status: item.status ? item.status.S : 'ACTIVE',
          scopes: item.scopes ? JSON.parse(item.scopes.S) : ['read', 'protected_read', 'workspace_activation'],
          created_at: item.created_at ? item.created_at.S : new Date().toISOString(),
          last_used: item.last_used ? item.last_used.S : 'never',
          tenantId: item.tenantId ? item.tenantId.S : tenantId
        }));

      // If non-silica tenant has no keys, auto-provision one
      if (keys.length === 0 && !isSilicaTenant) {
        const keyId = crypto.randomBytes(4).toString('hex');
        const apiKey = 'cm_live_' + crypto.randomBytes(16).toString('hex');
        const keyName = (tenantId.charAt(0).toUpperCase() + tenantId.slice(1)) + ' Production Key';
        const newKeyItem = {
          PK: { S: 'CHECKMATE#KEYS' },
          SK: { S: `KEY#${keyId}` },
          name: { S: keyName },
          key: { S: apiKey },
          prefix: { S: apiKey.substring(0, 10) + '...' },
          status: { S: 'ACTIVE' },
          tenantId: { S: tenantId },
          scopes: { S: JSON.stringify(['read', 'protected_read', 'workspace_activation']) },
          created_at: { S: new Date().toISOString() }
        };
        await client.send(new PutItemCommand({ TableName: DATA_TABLE, Item: newKeyItem }));
        keys.push({
          id: keyId,
          name: keyName,
          apiKey: apiKey,
          prefix: apiKey.substring(0, 10) + '...',
          status: 'ACTIVE',
          tenantId: tenantId,
          scopes: ['read', 'protected_read', 'workspace_activation'],
          created_at: new Date().toISOString(),
          last_used: 'never'
        });
      }

      return res.status(200).json({ ok: true, keys, tenantId });
    }

    // ---------------- CREATE OR REVOKE KEY ----------------
    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const action = body.action || 'create';

      if (action === 'revoke') {
        const keyId = body.id || body.keyId;
        if (!keyId) {
          return res.status(400).json({ ok: false, error: 'Key ID is required to revoke' });
        }
        if (client) {
          const updateCmd = new UpdateItemCommand({
            TableName: DATA_TABLE,
            Key: {
              PK: { S: 'CHECKMATE#KEYS' },
              SK: { S: `KEY#${keyId}` }
            },
            UpdateExpression: 'SET #st = :rev, revoked_at = :now',
            ExpressionAttributeNames: { '#st': 'status' },
            ExpressionAttributeValues: {
              ':rev': { S: 'REVOKED' },
              ':now': { S: new Date().toISOString() }
            }
          });
          await client.send(updateCmd);
        }
        return res.status(200).json({ ok: true, id: keyId, status: 'REVOKED' });
      }

      if (action === 'restore') {
        const keyId = body.id || body.keyId;
        if (!keyId) {
          return res.status(400).json({ ok: false, error: 'Key ID is required to restore' });
        }
        if (client) {
          const updateCmd = new UpdateItemCommand({
            TableName: DATA_TABLE,
            Key: {
              PK: { S: 'CHECKMATE#KEYS' },
              SK: { S: `KEY#${keyId}` }
            },
            UpdateExpression: 'SET #st = :act, restored_at = :now REMOVE revoked_at',
            ExpressionAttributeNames: { '#st': 'status' },
            ExpressionAttributeValues: {
              ':act': { S: 'ACTIVE' },
              ':now': { S: new Date().toISOString() }
            }
          });
          await client.send(updateCmd);
        }
        return res.status(200).json({ ok: true, id: keyId, status: 'ACTIVE' });
      }

      // Generate a new secure API Key for this tenant
      const targetTenant = (body.tenantId || tenantId).trim().toLowerCase();
      const keyName = (body.name || `${targetTenant} Workspace Key`).trim();
      const envType = body.env || 'live';
      const rawSecret = crypto.randomBytes(24).toString('hex');
      const apiKey = `cm_${envType}_${rawSecret}`;
      const prefix = `cm_${envType}_${rawSecret.substring(0, 4)}...${rawSecret.substring(rawSecret.length - 4)}`;
      const keyId = crypto.randomUUID().split('-')[0];
      const now = new Date().toISOString();
      const scopes = body.scopes || ['read', 'guard', 'protected_read', 'workspace_activation'];

      if (client) {
        const putCmd = new PutItemCommand({
          TableName: DATA_TABLE,
          Item: {
            PK: { S: 'CHECKMATE#KEYS' },
            SK: { S: `KEY#${keyId}` },
            key: { S: apiKey },
            id: { S: keyId },
            name: { S: keyName },
            prefix: { S: prefix },
            status: { S: 'ACTIVE' },
            tenantId: { S: targetTenant },
            scopes: { S: JSON.stringify(scopes) },
            created_at: { S: now },
            last_used: { S: 'never' }
          }
        });
        await client.send(putCmd);
      }

      const powershellCommand = `$env:CHECKMATE_API_KEY="${apiKey}"; irm ${origin}/api/activate.ps1 | iex`;

      return res.status(200).json({
        ok: true,
        key: {
          id: keyId,
          name: keyName,
          apiKey: apiKey,
          prefix: prefix,
          status: 'ACTIVE',
          tenantId: targetTenant,
          created_at: now,
          scopes: scopes
        },
        powershell_activation: powershellCommand,
        master_prompt: MASTER_PROMPT
      });
    }

    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  } catch (err) {
    console.error('Keys API error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
};
