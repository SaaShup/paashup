// Volume backup/restore, with two stub Docker AGENTS standing in for the real engine:
//   source agent  — serves POST /api/engine/volumes/backup + GET the archive
//   dest agent    — serves POST /api/engine/volumes/restore, which itself fetches the
//                   archive from whatever `source_url` paasbox gave it (the relay)
// This proves the relay end-to-end: paasbox never hands the destination agent a URL on
// the source agent directly — it hands it a one-time URL on itself, fetches the archive
// from the source agent, and pipes it straight through.
// Run: node --test test/docker-volume-backup.test.mjs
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
const DB = join(ROOT, 'test', '.docker-volume-backup.sqlite');
let db, server, base;
let agentA, agentABase, agentB, agentBBase;
let hostAId, hostBId, sourceVolId, destVolId;

const ARCHIVE_BYTES = Buffer.from('FAKE-GZIP-ARCHIVE-BYTES');
const sourceDownloads = []; // every GET the source agent served
let lastRestoreSourceUrl; // the `source_url` paasbox gave the dest agent, for reuse in tests
let failNextBackup = false;

const api = (b, m, p, body) =>
  fetch(`${b}${p}`, {
    method: m,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const pb = (m, p, b) => api(base, m, p, b);

// ---- stub source agent: creates a "backup" and serves its download ----
function startSourceAgent() {
  agentA = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.url === '/api/engine/volumes/backup') {
        if (failNextBackup) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ message: 'Volume not found' }));
        }
        const id = `bk-${Date.now()}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            url: `${agentABase}/api/volumes/backups/${id}/download`,
            backup_id: id,
            created_at: new Date().toISOString(),
          }),
        );
      }
      if (req.url.startsWith('/api/volumes/backups/') && req.url.endsWith('/download')) {
        sourceDownloads.push(req.url);
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        return res.end(ARCHIVE_BYTES);
      }
      res.writeHead(404);
      res.end('nope');
    });
  });
  return new Promise((r) => agentA.listen(0, '127.0.0.1', () => r()));
}

// ---- stub destination agent: restore fetches `source_url` itself, like the real agent ----
function startDestAgent() {
  agentB = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      void (async () => {
        if (req.url === '/api/engine/volumes/restore') {
          const { data } = JSON.parse(raw);
          lastRestoreSourceUrl = data.source_url;
          try {
            const archiveResp = await fetch(data.source_url);
            if (!archiveResp.ok) {
              res.writeHead(502, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ message: `download failed ${archiveResp.status}` }));
            }
            const bytes = Buffer.from(await archiveResp.arrayBuffer());
            agentB.lastReceivedBytes = bytes;
            agentB.lastReceivedContentType = archiveResp.headers.get('content-type');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ name: data.name, restored: true }));
          } catch (err) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ message: err.message }));
          }
        }
        res.writeHead(404);
        res.end('nope');
      })();
    });
  });
  return new Promise((r) => agentB.listen(0, '127.0.0.1', () => r()));
}

before(async () => {
  await startSourceAgent();
  agentABase = `http://127.0.0.1:${agentA.address().port}`;
  await startDestAgent();
  agentBBase = `http://127.0.0.1:${agentB.address().port}`;

  rmSync(DB, { force: true });
  db = new SqliteDb(DB);
  db.exec(readFileSync(join(ROOT, 'datamodel', 'sql', 'schema.sqlite.sql'), 'utf8'));
  db.exec(readFileSync(join(ROOT, 'migrations', '0008_journalentry.sqlite.sql'), 'utf8'));
  db.exec(readFileSync(join(ROOT, 'migrations', '0021_journal_name_snapshot.sqlite.sql'), 'utf8'));
  await loadPlugins(db, [dockerPlugin]);
  server = createApiServer({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  // `netbox_base_url` is omitted so it defaults to the request origin (`base`) — exactly
  // the address a real agent would have been told to call paasbox back on.
  hostAId = (
    await pb('POST', '/api/plugins/docker/hosts/', { endpoint: agentABase, name: 'host-a' })
  ).body.id;
  hostBId = (
    await pb('POST', '/api/plugins/docker/hosts/', { endpoint: agentBBase, name: 'host-b' })
  ).body.id;
  sourceVolId = (
    await pb('POST', '/api/plugins/docker/volumes/', { host: hostAId, name: 'source-vol' })
  ).body.id;
  destVolId = (
    await pb('POST', '/api/plugins/docker/volumes/', { host: hostBId, name: 'dest-vol' })
  ).body.id;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => agentA.close(r));
  await new Promise((r) => agentB.close(r));
  await db.close();
  rmSync(DB, { force: true });
});

const journalOf = (volumeId) =>
  db.query(
    `SELECT kind, comments FROM extras_journalentry
     WHERE assigned_object_type = 'plugins.dockervolume' AND assigned_object_id = ?
     ORDER BY id`,
    [volumeId],
  );

let backupRowId;

test('backup records a row keyed by host + volume name, and journals success', async () => {
  const r = await pb('POST', `/api/plugins/docker/volumes/${sourceVolId}/backup/`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.volume_name, 'source-vol');
  assert.equal(r.body.host, hostAId);
  assert.ok(r.body.expires_at > r.body.created_at, 'expires_at should be after created_at');
  backupRowId = r.body.id;

  const list = await pb(
    'GET',
    `/api/plugins/docker/volume-backups/?host_id=${hostAId}&volume_name=source-vol`,
  );
  assert.ok(
    list.body.results.some((b) => b.id === backupRowId),
    'backup not listed by host+name',
  );

  const entries = await journalOf(sourceVolId);
  assert.ok(entries.some((e) => e.kind === 'success' && /Backup created/.test(e.comments)));
});

test('backup failure is surfaced as 502 and journaled as danger', async () => {
  failNextBackup = true;
  try {
    const r = await pb('POST', `/api/plugins/docker/volumes/${sourceVolId}/backup/`);
    assert.equal(r.status, 502);
  } finally {
    failNextBackup = false;
  }
  const entries = await journalOf(sourceVolId);
  assert.ok(entries.some((e) => e.kind === 'danger' && /Backup failed/.test(e.comments)));
});

test('restore relays the archive through paasbox without the dest agent touching the source agent URL', async () => {
  const r = await pb('POST', `/api/plugins/docker/volumes/${destVolId}/restore/`, {
    backup_id: backupRowId,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { success: true, payload: { name: 'dest-vol', restored: true } });

  // the dest agent never saw the source agent's own address
  assert.ok(
    lastRestoreSourceUrl.startsWith(base),
    `expected the dest agent to fetch from paasbox (${base}), got ${lastRestoreSourceUrl}`,
  );
  assert.ok(!lastRestoreSourceUrl.startsWith(agentABase));

  // and it got exactly the bytes the source agent served, piped straight through
  assert.deepEqual(agentB.lastReceivedBytes, ARCHIVE_BYTES);
  assert.equal(agentB.lastReceivedContentType, 'application/gzip');
  assert.equal(sourceDownloads.length, 1);

  const entries = await journalOf(destVolId);
  assert.ok(entries.some((e) => e.kind === 'success' && /Restored from backup/.test(e.comments)));
});

test('the relay token is single-use', async () => {
  const res = await fetch(lastRestoreSourceUrl);
  assert.equal(res.status, 404);
});

test('restore with an unknown backup_id 404s', async () => {
  const r = await pb('POST', `/api/plugins/docker/volumes/${destVolId}/restore/`, {
    backup_id: 999999,
  });
  assert.equal(r.status, 404);
});

test('restore without a backup_id is a validation error', async () => {
  const r = await pb('POST', `/api/plugins/docker/volumes/${destVolId}/restore/`, {});
  assert.equal(r.status, 400);
});
