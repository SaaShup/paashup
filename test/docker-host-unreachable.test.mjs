// A Docker host's "endpoint" is registered synchronously with its agent via the real
// "[Docker] Add host" webhook (same {{ data.endpoint }} templating as production — see
// src/plugins/docker/webhooks.ts). If that endpoint is genuinely unreachable (connection
// refused, not just a 401), the host must never be left sitting in the list — see
// createOneHost()'s rollback in src/plugins/docker/routes/hosts.ts.
// Run: PB_WEBHOOK_BACKOFF_MS=50 node --test test/docker-host-unreachable.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { SqliteDb } from '../dist/db/sqlite.js';
import { createApiServer } from '../dist/api/server.js';
import { loadPlugins } from '../dist/plugins/runtime.js';
import { ensureWebhooks } from '../dist/webhooks.js';
import dockerPlugin from '../dist/plugins/docker/index.js';

const exec = promisify(execFile);
const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const DB = join(ROOT, 'test', '.docker-host-unreachable.sqlite');
let db, server, base, agent, agentBase, httpsAgent, certDir;

/** A fresh self-signed cert (SAN 127.0.0.1), as a Docker agent would generate on first boot. */
async function generateCert(cn) {
  const key = join(certDir, `${cn}.key.pem`);
  const cert = join(certDir, `${cn}.cert.pem`);
  await exec('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-keyout',
    key,
    '-out',
    cert,
    '-days',
    '1',
    '-nodes',
    '-subj',
    `/CN=${cn}`,
    '-addext',
    'subjectAltName=IP:127.0.0.1',
  ]);
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

const api = (m, p, b) =>
  fetch(`${base}${p}`, {
    method: m,
    headers: b ? { 'Content-Type': 'application/json' } : undefined,
    body: b ? JSON.stringify(b) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

before(async () => {
  rmSync(DB, { force: true });
  db = new SqliteDb(DB);
  db.exec(readFileSync(join(ROOT, 'datamodel', 'sql', 'schema.sqlite.sql'), 'utf8'));
  db.exec(readFileSync(join(ROOT, 'migrations', '0003_webhook.sqlite.sql'), 'utf8'));
  db.exec(
    readFileSync(join(ROOT, 'migrations', '0004_webhook_conditions_delivery.sqlite.sql'), 'utf8'),
  );
  db.exec(readFileSync(join(ROOT, 'migrations', '0010_webhook_template.sqlite.sql'), 'utf8'));
  await loadPlugins(db, [dockerPlugin]);
  // The real "[Docker] Add host" webhook (templated to {{ data.endpoint }}), exactly as a
  // production install seeds it at startup — unlike the other docker-webhooks.test.mjs
  // fixtures, which point every test webhook at a fixed local receiver instead.
  await ensureWebhooks(db, dockerPlugin.seedWebhooks);

  server = createApiServer({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  if (agent) await new Promise((r) => agent.close(r));
  if (httpsAgent) await new Promise((r) => httpsAgent.close(r));
  await db.close();
  rmSync(DB, { force: true });
  if (certDir) rmSync(certDir, { recursive: true, force: true });
});

test('creating a host whose agent is unreachable is rejected, not silently created', async () => {
  // A port nothing listens on (opened then immediately closed): a real connection-refused,
  // not a timeout or an auth rejection.
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const deadPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  const r = await api('POST', '/api/plugins/docker/hosts/', {
    endpoint: `http://127.0.0.1:${deadPort}/`,
    name: 'dead-host',
  });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.ok(
    Array.isArray(r.body?.endpoint) && r.body.endpoint.length,
    `expected a field error on "endpoint", got ${JSON.stringify(r.body)}`,
  );

  const list = await api('GET', '/api/plugins/docker/hosts/?name=dead-host');
  assert.equal(list.body.count, 0, 'the unreachable host must not have been persisted');
});

test('creating a host whose agent answers is accepted', async () => {
  agent = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => agent.listen(0, '127.0.0.1', r));
  agentBase = `http://127.0.0.1:${agent.address().port}`;

  const r = await api('POST', '/api/plugins/docker/hosts/', {
    endpoint: agentBase,
    name: 'live-host',
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));

  const list = await api('GET', '/api/plugins/docker/hosts/?name=live-host');
  assert.equal(list.body.count, 1);
});

test('creating an https host whose agent needs basic auth is kept, not reported as unreachable', async () => {
  // An agent that rejects everything, including the unauthenticated CA-bootstrap fetch
  // (/api/tls/certificate), with 401 — simulating a reverse proxy in front of the agent that
  // enforces basic auth on every path. The TLS handshake itself succeeds (self-signed cert,
  // accepted insecurely for that bootstrap call); only the HTTP layer rejects it.
  certDir = mkdtempSync(join(tmpdir(), 'docker-host-unreachable-test-'));
  const cert = await generateCert('agent');
  httpsAgent = https.createServer(cert, (req, res) => {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="agent"' });
    res.end();
  });
  await new Promise((r) => httpsAgent.listen(0, '127.0.0.1', r));
  const httpsAgentBase = `https://127.0.0.1:${httpsAgent.address().port}`;

  const r = await api('POST', '/api/plugins/docker/hosts/', {
    endpoint: httpsAgentBase,
    name: 'auth-required-https-host',
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.authRequired, true, 'expected authRequired, not a silent rollback');

  const list = await api('GET', '/api/plugins/docker/hosts/?name=auth-required-https-host');
  assert.equal(list.body.count, 1, 'the host must be kept so the credentials can be corrected');
});
