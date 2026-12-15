// Verifies the plugin_docker_network "updated" hook (fetchAssignedSubnet,
// routes/networks.ts) fetches the agent-assigned subnet right away via GET
// /api/networks, instead of waiting for the next full host sync.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteDb } from '../dist/db/sqlite.js';
import { createApiServer } from '../dist/api/server.js';
import { loadPlugins } from '../dist/plugins/runtime.js';
import dockerPlugin from '../dist/plugins/docker/index.js';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const DB = join(ROOT, 'test', '.docker-net-subnet.sqlite');
let db, server, base, agent, agentBase, hostId;
let networksCalls = 0;

const api = (m, p, b) =>
  fetch(`${base}${p}`, {
    method: m,
    headers: b ? { 'Content-Type': 'application/json' } : undefined,
    body: b ? JSON.stringify(b) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

/** Stub agent: only implements what this test needs — the read-only network list the
 *  real (unmodified) agent already exposes at GET /api/networks. */
function startAgent() {
  agent = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/networks') {
      networksCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify([
          { Id: 'other-id', Name: 'untouched', IPAM: { Config: [{ Subnet: '10.0.0.0/8' }] } },
          {
            Id: 'fake-network-id',
            Name: 'auto-range',
            IPAM: { Config: [{ Subnet: '172.31.0.0/16' }] },
          },
        ]),
      );
    }
    res.writeHead(404);
    res.end('nope');
  });
  return new Promise((r) => agent.listen(0, '127.0.0.1', () => r()));
}

before(async () => {
  await startAgent();
  agentBase = `http://127.0.0.1:${agent.address().port}`;

  rmSync(DB, { force: true });
  db = new SqliteDb(DB);
  db.exec(readFileSync(join(ROOT, 'datamodel', 'sql', 'schema.sqlite.sql'), 'utf8'));
  await loadPlugins(db, [dockerPlugin]);
  server = createApiServer({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  hostId = (await api('POST', '/api/plugins/docker/hosts/', { endpoint: agentBase, name: 'h' }))
    .body.id;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => agent.close(r));
  await db.close();
  rmSync(DB, { force: true });
});

test('a network with no range chosen is auto-filled with the subnet the agent assigned, as soon as it reports "created"', async () => {
  const created = await api('POST', '/api/plugins/docker/networks/', {
    host: hostId,
    name: 'auto-range',
    state: 'creating',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.subnet, null);

  // mirrors exactly what the real, unmodified agent sends back after `docker network
  // create` — no `subnet` key, since it never computed one itself.
  const patched = await api('PATCH', '/api/plugins/docker/networks/', [
    { id: created.body.id, NetworkID: 'fake-network-id', state: 'created' },
  ]);
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(networksCalls, 1);
  // the hook (which mutates this same row) runs and finishes before this PATCH
  // response is built, so the response itself must reflect that, not a pre-hook
  // snapshot — otherwise its own broadcast re-sends `subnet: null` right after the
  // hook's correct one, clobbering it on any live client (this was the actual bug:
  // the network/container detail pages stayed stale until a manual page refresh).
  assert.equal(patched.body[0].subnet, '172.31.0.0/16');

  const got = await api('GET', `/api/plugins/docker/networks/${created.body.id}/`);
  assert.equal(got.body.subnet, '172.31.0.0/16'); // persisted, not just in the response
  assert.equal(got.body.state, 'created');
});

test('a network created WITH a range chosen never calls the agent back for it', async () => {
  const created = await api('POST', '/api/plugins/docker/networks/', {
    host: hostId,
    name: 'manual-range',
    subnet: '192.168.70.0/24',
    state: 'creating',
  });
  const before = networksCalls;
  const patched = await api('PATCH', '/api/plugins/docker/networks/', [
    { id: created.body.id, NetworkID: 'manual-id', state: 'created' },
  ]);
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body[0].subnet, '192.168.70.0/24'); // untouched
  assert.equal(networksCalls, before); // no need to ask the agent — already known
});
