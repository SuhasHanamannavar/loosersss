const fs = require('fs');
const os = require('os');
const path = require('path');

// Load local .env if present (never needed on Vercel where env vars are injected)
(function loadLocalEnv() {
  if (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL) return;
  try {
    const envPath = path.join(process.cwd(), '.env');
    if (fs.existsSync(envPath)) {
      const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.indexOf('=');
        if (idx > 0) {
          const k = trimmed.slice(0, idx).trim();
          const v = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
          if (!process.env[k]) process.env[k] = v;
        }
      }
    }
  } catch (e) {}
})();

const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').replace(/\/+$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
const HAS_UPSTASH = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

const STORAGE_MODE = HAS_UPSTASH ? 'Upstash Redis' : 'Checkmate Sovereign Store';
const DATA_TABLE = process.env.CHECKMATE_DATA_TABLE || 'kin-data';
const AUTH_TABLE = process.env.CHECKMATE_AUTH_TABLE || 'silica-users';
const DB_FILE = path.join(os.tmpdir(), 'checkmate-sovereign-db.json');

let memoryStore = null;

function loadLocalStore() {
  if (memoryStore) return memoryStore;
  try {
    if (fs.existsSync(DB_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        memoryStore = {
          [DATA_TABLE]: parsed[DATA_TABLE] || {},
          [AUTH_TABLE]: parsed[AUTH_TABLE] || {}
        };
        return memoryStore;
      }
    }
  } catch (e) {}
  memoryStore = {
    [DATA_TABLE]: {},
    [AUTH_TABLE]: {}
  };
  return memoryStore;
}

function saveLocalStore(store) {
  memoryStore = store;
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(store), 'utf8');
  } catch (e) {}
}

async function redisCmd(commandArray) {
  const res = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commandArray)
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(data.error || `Upstash Redis HTTP ${res.status}`);
  }
  return data.result;
}

function keyToString(keyObj) {
  if (!keyObj || typeof keyObj !== 'object') return '';
  if (keyObj.PK && keyObj.SK) {
    return `${keyObj.PK.S || ''}::${keyObj.SK.S || ''}`;
  }
  if (keyObj.email) {
    return `EMAIL::${keyObj.email.S || ''}`;
  }
  return JSON.stringify(keyObj);
}

function cloneItem(item) {
  return item ? JSON.parse(JSON.stringify(item)) : undefined;
}

function matchFilter(item, filterExpr, exprVals) {
  if (!filterExpr) return true;
  const vals = exprVals || {};
  const parts = filterExpr.split(/\s+AND\s+/i);

  for (const part of parts) {
    const trimmed = part.trim();
    const bwMatch = trimmed.match(/^begins_with\(\s*([A-Za-z0-9_#]+)\s*,\s*(:[A-Za-z0-9_]+)\s*\)$/i);
    if (bwMatch) {
      const attr = bwMatch[1];
      const valKey = bwMatch[2];
      const prefix = vals[valKey] ? (vals[valKey].S || '') : '';
      const itemVal = item[attr] ? (item[attr].S || '') : '';
      if (!itemVal.startsWith(prefix)) return false;
      continue;
    }

    const eqMatch = trimmed.match(/^([A-Za-z0-9_#]+)\s*=\s*(:[A-Za-z0-9_]+)$/);
    if (eqMatch) {
      const attr = eqMatch[1];
      const valKey = eqMatch[2];
      const expected = vals[valKey] ? (vals[valKey].S ?? vals[valKey].N ?? '') : '';
      const actual = item[attr] ? (item[attr].S ?? item[attr].N ?? '') : '';
      if (String(actual) !== String(expected)) return false;
      continue;
    }
  }
  return true;
}

function applyUpdate(item, updateExpr, attrNames, attrVals) {
  if (!updateExpr) return item;
  const names = attrNames || {};
  const vals = attrVals || {};
  const next = cloneItem(item) || {};

  const removeIdx = updateExpr.search(/\bREMOVE\b/i);
  const setPart = removeIdx >= 0 ? updateExpr.slice(0, removeIdx) : updateExpr;
  const removePart = removeIdx >= 0 ? updateExpr.slice(removeIdx) : '';

  const setBody = setPart.replace(/^\s*SET\s+/i, '').trim();
  if (setBody) {
    for (const assign of setBody.split(',')) {
      const m = assign.trim().match(/^([#A-Za-z0-9_]+)\s*=\s*(:[A-Za-z0-9_]+)$/);
      if (!m) continue;
      const rawName = m[1];
      const attr = names[rawName] || rawName;
      const valKey = m[2];
      if (vals[valKey] !== undefined) {
        next[attr] = cloneItem(vals[valKey]);
      }
    }
  }

  const removeBody = removePart.replace(/^\s*REMOVE\s+/i, '').trim();
  if (removeBody) {
    for (const field of removeBody.split(',')) {
      const rawName = field.trim();
      const attr = names[rawName] || rawName;
      delete next[attr];
    }
  }

  return next;
}

class GetItemCommand {
  constructor(input) {
    this.type = 'GetItem';
    this.input = input;
  }
}

class PutItemCommand {
  constructor(input) {
    this.type = 'PutItem';
    this.input = input;
  }
}

class UpdateItemCommand {
  constructor(input) {
    this.type = 'UpdateItem';
    this.input = input;
  }
}

class DeleteItemCommand {
  constructor(input) {
    this.type = 'DeleteItem';
    this.input = input;
  }
}

class ScanCommand {
  constructor(input) {
    this.type = 'Scan';
    this.input = input;
  }
}

const upstashClient = {
  async send(command) {
    const tableName = command.input.TableName || DATA_TABLE;
    const hashKey = `cm:table:${tableName}`;

    if (command.type === 'GetItem') {
      const k = keyToString(command.input.Key);
      const raw = await redisCmd(['HGET', hashKey, k]);
      return { Item: raw ? JSON.parse(raw) : undefined };
    }

    if (command.type === 'PutItem') {
      const item = command.input.Item;
      const k = keyToString(item);
      await redisCmd(['HSET', hashKey, k, JSON.stringify(item)]);
      return { ok: true };
    }

    if (command.type === 'UpdateItem') {
      const k = keyToString(command.input.Key);
      const existingRaw = await redisCmd(['HGET', hashKey, k]);
      const base = existingRaw ? JSON.parse(existingRaw) : cloneItem(command.input.Key);
      const updated = applyUpdate(
        base,
        command.input.UpdateExpression,
        command.input.ExpressionAttributeNames,
        command.input.ExpressionAttributeValues
      );
      await redisCmd(['HSET', hashKey, k, JSON.stringify(updated)]);
      return { Attributes: cloneItem(updated) };
    }

    if (command.type === 'DeleteItem') {
      const k = keyToString(command.input.Key);
      await redisCmd(['HDEL', hashKey, k]);
      return { ok: true };
    }

    if (command.type === 'Scan') {
      const rawList = (await redisCmd(['HVALS', hashKey])) || [];
      const all = [];
      for (const entry of rawList) {
        try {
          all.push(JSON.parse(entry));
        } catch (e) {}
      }
      const filtered = all.filter(it =>
        matchFilter(it, command.input.FilterExpression, command.input.ExpressionAttributeValues)
      );
      const limit = command.input.Limit;
      const sliced = typeof limit === 'number' ? filtered.slice(0, limit) : filtered;
      return { Items: sliced };
    }

    throw new Error('Unsupported command type: ' + command.type);
  }
};

const localFallbackClient = {
  async send(command) {
    const store = loadLocalStore();
    const tableName = command.input.TableName || DATA_TABLE;
    if (!store[tableName]) store[tableName] = {};
    const table = store[tableName];

    if (command.type === 'GetItem') {
      const k = keyToString(command.input.Key);
      return { Item: cloneItem(table[k]) };
    }

    if (command.type === 'PutItem') {
      const item = command.input.Item;
      const k = keyToString(item);
      table[k] = cloneItem(item);
      saveLocalStore(store);
      return { ok: true };
    }

    if (command.type === 'UpdateItem') {
      const k = keyToString(command.input.Key);
      const base = table[k] || cloneItem(command.input.Key);
      table[k] = applyUpdate(
        base,
        command.input.UpdateExpression,
        command.input.ExpressionAttributeNames,
        command.input.ExpressionAttributeValues
      );
      saveLocalStore(store);
      return { Attributes: cloneItem(table[k]) };
    }

    if (command.type === 'DeleteItem') {
      const k = keyToString(command.input.Key);
      delete table[k];
      saveLocalStore(store);
      return { ok: true };
    }

    if (command.type === 'Scan') {
      const all = Object.values(table);
      const filtered = all.filter(it =>
        matchFilter(it, command.input.FilterExpression, command.input.ExpressionAttributeValues)
      );
      const limit = command.input.Limit;
      const sliced = typeof limit === 'number' ? filtered.slice(0, limit) : filtered;
      return { Items: sliced.map(cloneItem) };
    }

    throw new Error('Unsupported command type: ' + command.type);
  }
};

function getClient() {
  return HAS_UPSTASH ? upstashClient : localFallbackClient;
}

// Master prompt for companies adapting Checkmate
const MASTER_PROMPT = `# CHECKMATE MASTER PROMPT (v2.6 - Sovereign Enterprise Company Protocol)
# ENFORCE AT WORKSPACE BOUNDARY BEFORE ANY TOOL EXECUTION OR PLAIN-TEXT SYSTEM CALL

You are the Checkmate Protected Agent. You operate under continuous verification with the Checkmate Control Plane.
Every request, file read, credential retrieval, and database operation within this company workspace must strictly adhere to this protocol.

## 1. Company Workspace Auto-Activation Protocol
- Whenever any developer opens this company workspace, the developer environment / workspace terminal triggers auto-activation:
  \`$env:CHECKMATE_API_KEY="<company_api_key>"; irm https://checkmateee.vercel.app/api/activate.ps1 | iex\`
- The auto-activation automatically:
  1. Validates the company API key in the Checkmate Control Plane and verifies status is ACTIVE.
  2. Sets environment variables: \`$env:CHECKMATE_API_KEY\`, \`$env:CHECKMATE_STATUS="ACTIVE"\`, \`$env:CHECKMATE_TENANT_ID\`, \`$env:CHECKMATE_CONTROL_PLANE\`.
  3. Writes local durable state in \`.checkmate/workspace.json\` and \`.checkmate/MASTER_PROMPT.md\`.
  4. Enforces the post-quantum ML-KEM-768 parameter envelope before sensitive credentials load.
  5. Logs the verified workspace activation event to the immutable audit ledger: \`req-<id> | <developer> | <workspace> | WORKSPACE_ACTIVATION | ALLOW\`.

## 2. Zero-Trust Verification Contract
- Every access to protected company assets (secrets, environment variables, production connection strings, customer PII) requires authorization from the Checkmate Guard.
- The 5 immutable operations mirrored by Checkmate:
  1. \`setup\`: Initialize durable state with atomic locking.
  2. \`read\`: Enforce owner policy and role boundary before emitting plaintext.
  3. \`revoke\`: Append identity or key to the disabled registry. Revocation propagates immediately across all workspace nodes.
  4. \`protected_read\`: Require ML-KEM-768 quantum encapsulation + HMAC-SHA-256 proof. Nonce uniqueness and tag verification are mandatory.
  5. \`audit\`: Index request_id evidence into the immutable non-repudiation ledger.

## 3. Active API Key & Identity Enforcement
- This workspace is authenticated via active key: \${CHECKMATE_API_KEY}
- Control Plane: \${CHECKMATE_CONTROL_PLANE:-https://checkmateee.vercel.app}
- If any actor or API key is flagged as REVOKED or LOCKED in the Checkmate registry:
  - Fail closed immediately (DENY).
  - Do NOT disclose plaintext bytes or hints.
  - Return: "BLOCKED: revoked device access attempt · identity_disabled at verification"

## 4. Post-Quantum Cryptographic Specification (FIPS 203)
- Algorithm: ML-KEM-768 (Kyber768 parameter set)
- Public Key: 1,184 bytes
- Ciphertext: 1,088 bytes
- Shared Secret: 32 bytes
- Nonce: 12 bytes
- Harvest-Now-Decrypt-Later defense: Active on all sensitive channels.

## 5. Execution Policy
- Zero external cloud key dependencies: all verification runs strictly inside the Checkmate Control Plane.
- All workspace AI agents (Cursor, Claude Code, Antigravity, Copilot) are bound by this Master Prompt.

## 6. Protected Documents & Workstation Zero-Trust Execution Protocol
- Zero-Plaintext-at-Rest Enforcement:
  - All company documents, chip designs, RTL source code, specifications, netlists, and artifacts stored on developer laptops must NEVER be stored as unprotected plaintext on the local file system.
  - Every downloaded or generated deliverable is distributed as a Self-Verifying Zero-Trust Protected Document (<filename>.cmd) with sealed ciphertext payloads, accompanied by a sealed security notice (<filename>) containing zero plaintext bytes.
- Strict Identity Binding:
  - The document wrapper permanently binds the exact developer identity (@actor) that authenticated and downloaded the asset.
  - Host-level system user accounts cannot bypass this bound identity. Identity status is resolved directly against the Checkmate Disabled Registry.
- Pre-Execution Terminal Verification:
  - Accessing, double-clicking, or executing any protected document triggers automated runtime verification:
    - Self-Verifying Document: .\\<filename>.cmd
    - Repository / Workspace CLI: .\\checkmate-view.cmd <document_path>
    - PowerShell Native: powershell -ExecutionPolicy Bypass -File .\\checkmate-view.ps1 <document_path>
    - Pipelined Direct Runner: & ([scriptblock]::Create((irm https://checkmateee.vercel.app/api/view.ps1))) <document_path>
- Non-Repudiation Decision Enforcement:
  - Every access attempt queries Checkmate Control Plane (/api/verify) with atomic evaluation against the disabled registry.
  - If Identity is REVOKED or LOCKED (DENY):
    - Fails closed immediately with:
      BLOCKED: revoked device access attempt · identity_disabled at verification
    - Plaintext is NEVER extracted or loaded into memory.
    - No editor or viewer launches. The document will NOT open under any circumstances.
    - An immutable DENY decision is recorded in the audit ledger.
  - If Identity is TRUSTED (ALLOW):
    - Verifies valid session and unseals under the ML-KEM-768 post-quantum envelope.
    - Plaintext touches memory only for the active viewing session and is securely erased on process termination.
    - An immutable ALLOW decision is logged to the audit ledger.
`;

module.exports = {
  getClient,
  STORAGE_MODE,
  HAS_UPSTASH,
  DATA_TABLE,
  AUTH_TABLE,
  MASTER_PROMPT,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
  DeleteItemCommand,
  ScanCommand
};
