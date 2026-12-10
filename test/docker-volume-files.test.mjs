// Volume file browser: GET .../files/ (directory/file listing + usage) and GET .../file/
// (binary download), both proxied through a stub agent standing in for the real Docker
// agent's /api/volumes, /api/volumes/{name}/browse and /api/volumes/{name}/file endpoints.
// Also covers the badGateway() fix (agent errors must surface a readable `.detail`) and
// serializeVolume()'s derived `empty` field.
// Run: node --test test/docker-volume-files.test.mjs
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
const DB = join(ROOT, 'test', '.docker-volume-files.sqlite');
let db, server, base, agent, agentBase;
let hostId, volId;

const FILE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);

const api = (b, m, p, body) =>
  fetch(`${b}${p}`, {
    method: m,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const pb = (m, p, b) => api(base, m, p, b);

// ---- stub Docker agent: /api/volumes (list + usage), /browse (listing/preview), /file (download) ----
function startAgent() {
  agent = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/volumes') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({ Volumes: [{ Name: 'vol-a', usage_bytes: 4096, max_size: 1024 * 1024 }] }),
      );
    }
    const browseMatch = url.pathname.match(/^\/api\/volumes\/([^/]+)\/browse$/);
    if (browseMatch) {
      const path = url.searchParams.get('path') || '';
      if (path === 'missing.txt') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'File or directory not found' }));
      }
      if (path === 'image.png') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({ type: 'file', content: 'Binary files cannot be previewed' }),
        );
      }
      if (path === 'readme.txt') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ type: 'file', content: 'hello world' }));
      }
      // directory listing (root)
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          type: 'directory',
          entries: [
            { name: 'readme.txt', type: 'file', size: 11 },
            { name: 'image.png', type: 'file', size: FILE_BYTES.length },
            { name: 'subdir', type: 'directory' },
          ],
          truncated: false,
        }),
      );
    }
    const fileMatch = url.pathname.match(/^\/api\/volumes\/([^/]+)\/file$/);
    if (fileMatch) {
      const path = url.searchParams.get('path') || '';
      if (path === 'missing.bin') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'File or directory not found' }));
      }
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': String(FILE_BYTES.length),
        'Content-Disposition': `attachment; filename="${path}"`,
      });
      return res.end(FILE_BYTES);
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
  db.exec(readFileSync(join(ROOT, 'migrations', '0008_journalentry.sqlite.sql'), 'utf8'));
  db.exec(readFileSync(join(ROOT, 'migrations', '0021_journal_name_snapshot.sqlite.sql'), 'utf8'));
  await loadPlugins(db, [dockerPlugin]);
  server = createApiServer({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  hostId = (await pb('POST', '/api/plugins/docker/hosts/', { endpoint: agentBase, name: 'host-a' }))
    .body.id;
  volId = (await pb('POST', '/api/plugins/docker/volumes/', { host: hostId, name: 'vol-a' })).body
    .id;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => agent.close(r));
  await db.close();
  rmSync(DB, { force: true });
});

test('GET .../files/ on a directory merges the listing with usage_bytes/max_size', async () => {
  const r = await pb('GET', `/api/plugins/docker/volumes/${volId}/files/?path=`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.type, 'directory');
  assert.equal(r.body.path, '');
  assert.equal(r.body.usage_bytes, 4096);
  assert.equal(r.body.max_size, 1024 * 1024);
  assert.deepEqual(
    r.body.entries.map((e) => e.name),
    ['readme.txt', 'image.png', 'subdir'],
  );
  const readme = r.body.entries.find((e) => e.name === 'readme.txt');
  assert.equal(readme.size, 11);
  const dir = r.body.entries.find((e) => e.name === 'subdir');
  assert.equal(dir.size, undefined);
});

test('GET .../files/ on a file path returns the preview content', async () => {
  const r = await pb(
    'GET',
    `/api/plugins/docker/volumes/${volId}/files/?path=${encodeURIComponent('readme.txt')}`,
  );
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.type, 'file');
  assert.equal(r.body.content, 'hello world');
  assert.equal(r.body.path, 'readme.txt');
});

test('GET .../files/ on a missing path surfaces a readable detail, not a bare 502', async () => {
  const r = await pb(
    'GET',
    `/api/plugins/docker/volumes/${volId}/files/?path=${encodeURIComponent('missing.txt')}`,
  );
  assert.equal(r.status, 502);
  assert.equal(r.body.detail, 'File or directory not found');
  assert.equal(r.body.success, false);
});

test('GET .../file/ streams the binary body through with the agent headers', async () => {
  const resp = await fetch(
    `${base}/api/plugins/docker/volumes/${volId}/file/?path=${encodeURIComponent('image.png')}`,
  );
  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get('content-type'), 'image/png');
  assert.equal(resp.headers.get('content-disposition'), 'attachment; filename="image.png"');
  const bytes = Buffer.from(await resp.arrayBuffer());
  assert.deepEqual(bytes, FILE_BYTES);
});

test('GET .../file/ on a missing file surfaces a readable detail', async () => {
  const r = await pb(
    'GET',
    `/api/plugins/docker/volumes/${volId}/file/?path=${encodeURIComponent('missing.bin')}`,
  );
  assert.equal(r.status, 502);
  assert.equal(r.body.detail, 'File or directory not found');
});

test('GET .../file/ without a path is a validation error', async () => {
  const r = await pb('GET', `/api/plugins/docker/volumes/${volId}/file/`);
  assert.equal(r.status, 400);
});

test('serializeVolume derives `empty` from usage_bytes', async () => {
  const empty = (
    await pb('POST', '/api/plugins/docker/volumes/', {
      host: hostId,
      name: 'vol-empty',
      usage_bytes: 0,
    })
  ).body;
  assert.deepEqual(empty.empty, { value: 'empty', label: 'Empty' });

  const notEmpty = (
    await pb('POST', '/api/plugins/docker/volumes/', {
      host: hostId,
      name: 'vol-not-empty',
      usage_bytes: 2048,
    })
  ).body;
  assert.deepEqual(notEmpty.empty, { value: 'not_empty', label: 'Not empty' });

  const unknown = (
    await pb('POST', '/api/plugins/docker/volumes/', { host: hostId, name: 'vol-unknown' })
  ).body;
  assert.equal(unknown.empty, null);
});
