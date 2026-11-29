const crypto = require('crypto');
const { ScanCommand, PutItemCommand, DeleteItemCommand, GetItemCommand } = require('@aws-sdk/client-dynamodb');
const { getClient, DATA_TABLE, AUTH_TABLE, REGION } = require('./_db');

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
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-checkmate-tenant');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const client = getClient();
  const { tenantId, email } = await resolveTenant(req, client);
  const isSilicaTenant = tenantId === 'silica' || email === 'webofjee@gmail.com';

  if (req.method === 'GET') {
    if (!client) {
      return res.status(200).json({
        ok: true,
        connected: false,
        tenantId: tenantId,
        note: 'Control plane operating in clean local mode',
        actors: [],
        assets: [],
        registry: [],
        audit: [],
        keys: []
      });
    }

    try {
      const scanCmd = new ScanCommand({
        TableName: DATA_TABLE,
        FilterExpression: 'begins_with(PK, :prefix)',
        ExpressionAttributeValues: {
          ':prefix': { S: 'CHECKMATE#' }
        }
      });
      const result = await client.send(scanCmd);
      const items = result.Items || [];

      const actors = [];
      const assets = [];
      const registry = [];
      const audit = [];
      const keys = [];

      items.forEach(item => {
        try {
          const pk = item.PK.S;
          const itemTenant = item.tenantId ? item.tenantId.S : null;

          // Tenant isolation check
          let belongsToThisTenant = false;
          if (isSilicaTenant) {
            belongsToThisTenant = !itemTenant || itemTenant === 'silica' || itemTenant === 'webofjee@gmail.com' || itemTenant === 'none';
          } else {
            belongsToThisTenant = itemTenant === tenantId || (item.data && JSON.parse(item.data.S).tenantId === tenantId);
          }

          if (!belongsToThisTenant) return;

          if (pk === 'CHECKMATE#KEYS') {
            keys.push({
              id: item.SK.S.replace('KEY#', ''),
              name: item.name ? item.name.S : 'API Key',
              apiKey: item.key ? item.key.S : '',
              prefix: item.prefix ? item.prefix.S : (item.key ? item.key.S.substring(0, 10) + '...' : 'ck_live_***'),
              status: item.status ? item.status.S : 'ACTIVE',
              tenantId: item.tenantId ? item.tenantId.S : tenantId,
              company: item.company ? item.company.S : (isSilicaTenant ? 'Silica Semiconductor' : 'Company Workspace'),
              scopes: item.scopes ? JSON.parse(item.scopes.S) : ['read', 'protected_read', 'workspace_activation'],
              created_at: item.created_at ? item.created_at.S : new Date().toISOString(),
              last_used: item.last_used ? item.last_used.S : 'never'
            });
          } else if (pk === 'CHECKMATE#DECISIONS') {
            const rawTime = item.time ? item.time.S : '';
            audit.push({
              id: item.requestId ? item.requestId.S : item.SK.S,
              ts: rawTime,
              time: rawTime.length >= 19 ? rawTime.substring(11, 19) : rawTime,
              actor: item.actor ? item.actor.S : '',
              asset: item.asset ? item.asset.S : '',
              mode: item.mode ? item.mode.S : 'READ',
              decision: item.decision ? item.decision.S : 'ALLOW',
              tenantId: item.tenantId ? item.tenantId.S : tenantId
            });
          } else if (item.data && item.data.S) {
            const data = JSON.parse(item.data.S);
            if (pk === 'CHECKMATE#ACTOR') actors.push(data);
            else if (pk === 'CHECKMATE#ASSET') assets.push(data);
            else if (pk === 'CHECKMATE#REVOKED') registry.push(data);
            else if (pk === 'CHECKMATE#AUDIT') audit.push(data);
            else if (pk === 'CHECKMATE#KEY') keys.push(data);
          }
        } catch (e) {}
      });

      // If non-silica tenant has no API keys yet, auto-create one
      if (keys.length === 0 && !isSilicaTenant && client) {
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
        try {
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
        } catch (kErr) {}
      }

      registry.sort((a, b) => (b.ts || '').localeCompare(a.ts || ''));
      audit.sort((a, b) => (b.ts || '').localeCompare(a.ts || ''));

      return res.status(200).json({
        ok: true,
        connected: true,
        tenantId,
        isSilicaTenant,
        aws: { region: REGION, table: DATA_TABLE },
        actors,
        assets,
        registry,
        audit,
        keys
      });
    } catch (err) {
      console.error('DynamoDB sync get error:', err);
      return res.status(200).json({
        ok: true,
        connected: false,
        tenantId,
        error: err.message,
        actors: [],
        assets: [],
        registry: [],
        audit: [],
        keys: []
      });
    }
  }

  if (req.method === 'POST') {
    try {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const action = body.action;
      const data = body.data;

      if (!action || !data) {
        return res.status(400).json({ ok: false, error: 'action and data required' });
      }

      if (!client) {
        return res.status(200).json({ ok: true, saved: true, localOnly: true });
      }

      let pk = '';
      let sk = '';

      // Ensure data carries tenantId
      if (typeof data === 'object' && data !== null) {
        data.tenantId = tenantId;
      }

      if (action === 'provision_actor') {
        pk = 'CHECKMATE#ACTOR';
        sk = `${tenantId}#${data.id}`;
      } else if (action === 'restore_actor' || action === 'unrevoke_actor') {
        const actorId = data.actor || data.id;
        if (actorId && client) {
          // 1. Delete revocation record
          try {
            await client.send(new DeleteItemCommand({
              TableName: DATA_TABLE,
              Key: {
                PK: { S: 'CHECKMATE#REVOKED' },
                SK: { S: `${tenantId}#${actorId}` }
              }
            }));
            // Legacy fallback
            await client.send(new DeleteItemCommand({
              TableName: DATA_TABLE,
              Key: {
                PK: { S: 'CHECKMATE#REVOKED' },
                SK: { S: actorId }
              }
            }));
          } catch (e) {}

          // 2. Update actor status in CHECKMATE#ACTOR
          try {
            let actRes = await client.send(new GetItemCommand({
              TableName: DATA_TABLE,
              Key: {
                PK: { S: 'CHECKMATE#ACTOR' },
                SK: { S: `${tenantId}#${actorId}` }
              }
            }));
            if (!actRes.Item) {
              actRes = await client.send(new GetItemCommand({
                TableName: DATA_TABLE,
                Key: {
                  PK: { S: 'CHECKMATE#ACTOR' },
                  SK: { S: actorId }
                }
              }));
            }
            if (actRes.Item && actRes.Item.data && actRes.Item.data.S) {
              const parsed = JSON.parse(actRes.Item.data.S);
              parsed.status = 'trusted';
              parsed.last = new Date().toISOString().substring(11, 19) + ' UTC (restored)';
              await client.send(new PutItemCommand({
                TableName: DATA_TABLE,
                Item: {
                  PK: { S: 'CHECKMATE#ACTOR' },
                  SK: { S: `${tenantId}#${actorId}` },
                  tenantId: { S: tenantId },
                  data: { S: JSON.stringify(parsed) },
                  updated_at: { S: new Date().toISOString() }
                }
              }));
            }
          } catch (e) {}

          // 3. Record restore audit decision
          try {
            const reqId = 'req-' + crypto.randomBytes(3).toString('hex');
            await client.send(new PutItemCommand({
              TableName: DATA_TABLE,
              Item: {
                PK: { S: 'CHECKMATE#DECISIONS' },
                SK: { S: `DEC#${Date.now()}#${reqId}` },
                requestId: { S: reqId },
                time: { S: new Date().toISOString() },
                actor: { S: actorId },
                asset: { S: 'identity_registry' },
                mode: { S: 'RESTORE_IDENTITY' },
                decision: { S: 'ALLOW' },
                tenantId: { S: tenantId }
              }
            }));
          } catch (e) {}

          return res.status(200).json({ ok: true, restored: true, actor: actorId });
        }
        return res.status(200).json({ ok: true, restored: true, actor: actorId });
      } else if (action === 'revoke_actor') {
        const actorId = data.actor || data.id;
        pk = 'CHECKMATE#REVOKED';
        sk = `${tenantId}#${actorId}`;

        // Also update CHECKMATE#ACTOR status to locked
        if (actorId && client) {
          try {
            let actorItem = await client.send(new GetItemCommand({
              TableName: DATA_TABLE,
              Key: {
                PK: { S: 'CHECKMATE#ACTOR' },
                SK: { S: `${tenantId}#${actorId}` }
              }
            }));
            if (!actorItem.Item) {
              actorItem = await client.send(new GetItemCommand({
                TableName: DATA_TABLE,
                Key: {
                  PK: { S: 'CHECKMATE#ACTOR' },
                  SK: { S: actorId }
                }
              }));
            }
            if (actorItem && actorItem.Item && actorItem.Item.data) {
              const actorData = JSON.parse(actorItem.Item.data.S);
              actorData.status = 'locked';
              actorData.last = 'revoked · no session';
              await client.send(new PutItemCommand({
                TableName: DATA_TABLE,
                Item: {
                  PK: { S: 'CHECKMATE#ACTOR' },
                  SK: { S: `${tenantId}#${actorId}` },
                  tenantId: { S: tenantId },
                  data: { S: JSON.stringify(actorData) },
                  updated_at: { S: new Date().toISOString() }
                }
              }));
            }
          } catch (e) {}
        }
      } else if (action === 'register_asset') {
        pk = 'CHECKMATE#ASSET';
        sk = `${tenantId}#${data.id}`;
      } else if (action === 'log_audit') {
        pk = 'CHECKMATE#AUDIT';
        sk = data.id || ('req-' + Date.now());
      } else if (action === 'create_key') {
        pk = 'CHECKMATE#KEY';
        sk = data.id || ('key-' + Date.now());
      } else if (action === 'reset_state') {
        const scanCmd = new ScanCommand({
          TableName: DATA_TABLE,
          FilterExpression: 'begins_with(PK, :prefix) AND tenantId = :tid',
          ExpressionAttributeValues: {
            ':prefix': { S: 'CHECKMATE#' },
            ':tid': { S: tenantId }
          }
        });
        const scanRes = await client.send(scanCmd);
        for (const item of (scanRes.Items || [])) {
          await client.send(new DeleteItemCommand({
            TableName: DATA_TABLE,
            Key: { PK: item.PK, SK: item.SK }
          }));
        }
        return res.status(200).json({ ok: true, cleared: true, tenantId });
      }

      if (pk && sk) {
        const putCmd = new PutItemCommand({
          TableName: DATA_TABLE,
          Item: {
            PK: { S: pk },
            SK: { S: sk },
            tenantId: { S: tenantId },
            data: { S: JSON.stringify(data) },
            updated_at: { S: new Date().toISOString() }
          }
        });
        await client.send(putCmd);
        return res.status(200).json({ ok: true, saved: true, pk, sk, tenantId });
      }

      return res.status(400).json({ ok: false, error: 'unsupported action' });
    } catch (err) {
      console.error('DynamoDB sync post error:', err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  return res.status(405).json({ ok: false, error: 'Method not allowed' });
};
