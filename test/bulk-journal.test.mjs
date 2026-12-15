// NetBox-compatibility additions used by clients like the Docker agent:
//   - bulk update: PATCH/PUT a collection with a list of objects (each with an id)
//   - bulk delete: DELETE a collection with a list of objects (each with an id)
//   - lenient sync: extra/nested fields (e.g. an FK sent as an object) are ignored
//   - /api/extras/journal-entries/ (a permissive journal entity)
// Run: node --test test/bulk-journal.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteDb } from '../dist/db/sqlite.js';
import { createApiServer } from '../dist/api/server.js';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const DB = join(ROOT, 'test', '.bulkjournal.sqlite');
let db, server, base;

const api = (m, p, b) =>
  fetch(`${base}${p}`, {
    method: m,
    headers: b ? { 'Content-Type': 'application/json' } : undefined,
    body: b ? JSON.stringify(b) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

/** Open a WS, collect messages, and expose a waiter for the next matching one
 *  (same helper as realtime.test.mjs, needed here to assert the purge route
 *  broadcasts a single "purged" event instead of one per deleted row). */
function connect(url) {
  const ws = new WebSocket(url);
  const queue = [];
  const waiters = [];
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    const w = waiters.find((x) => x.match(msg));
    if (w) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(msg);
    } else queue.push(msg);
  });
  const ready = new Promise((res) => ws.addEventListener('open', () => res()));
  const next = (match) =>
    new Promise((resolve, reject) => {
      const found = queue.find(match);
      if (found) {
        queue.splice(queue.indexOf(found), 1);
        return resolve(found);
      }
      const t = setTimeout(() => reject(new Error('ws message timeout')), 3000);
      waiters.push({ match, resolve: (m) => (clearTimeout(t), resolve(m)) });
    });
  return { ws, ready, next };
}

let wsUrl;
before(async () => {
  rmSync(DB, { force: true });
  db = new SqliteDb(DB);
  db.exec(readFileSync(join(ROOT, 'datamodel', 'sql', 'schema.sqlite.sql'), 'utf8'));
  db.exec(readFileSync(join(ROOT, 'migrations', '0008_journalentry.sqlite.sql'), 'utf8'));
  db.exec(readFileSync(join(ROOT, 'migrations', '0021_journal_name_snapshot.sqlite.sql'), 'utf8'));
  server = createApiServer({ db, realtime: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  base = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}/api/ws/`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await db.close();
  rmSync(DB, { force: true });
});

test('bulk PATCH a collection updates each object by id', async () => {
  const a = await api('POST', '/api/dcim/manufacturers/', { name: 'A', slug: 'a' });
  const b = await api('POST', '/api/dcim/manufacturers/', { name: 'B', slug: 'b' });
  const r = await api('PATCH', '/api/dcim/manufacturers/', [
    { id: a.body.id, description: 'aa' },
    { id: b.body.id, description: 'bb' },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.length, 2);
  assert.equal((await api('GET', `/api/dcim/manufacturers/${a.body.id}/`)).body.description, 'aa');
  assert.equal((await api('GET', `/api/dcim/manufacturers/${b.body.id}/`)).body.description, 'bb');
});

test('bulk update is lenient: nested FK objects + unknown fields are ignored', async () => {
  const region = await api('POST', '/api/dcim/regions/', { name: 'R', slug: 'r' });
  const site = await api('POST', '/api/dcim/sites/', { name: 'S', slug: 's', status: 'active' });
  // mimic an agent writeback: scalar field + an FK given as an object + extra/observed keys
  const r = await api('PATCH', '/api/dcim/sites/', [
    {
      id: site.body.id,
      description: 'synced',
      region: { id: region.body.id, name: 'R' }, // FK as object -> coerced to id
      observed_only: 'ignore-me', // unknown key -> ignored
      tags: [{ name: 'x' }], // relation array -> ignored here
    },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const got = await api('GET', `/api/dcim/sites/${site.body.id}/`);
  assert.equal(got.body.description, 'synced');
  assert.equal(got.body.region?.id, region.body.id);
});

test('bulk update requires an id per item', async () => {
  const r = await api('PATCH', '/api/dcim/manufacturers/', [{ description: 'no id' }]);
  assert.equal(r.status, 400);
});

test('bulk DELETE a collection removes each object by id', async () => {
  const a = await api('POST', '/api/dcim/manufacturers/', { name: 'DA', slug: 'da' });
  const b = await api('POST', '/api/dcim/manufacturers/', { name: 'DB', slug: 'db' });
  const keep = await api('POST', '/api/dcim/manufacturers/', { name: 'DK', slug: 'dk' });
  const r = await api('DELETE', '/api/dcim/manufacturers/', [{ id: a.body.id }, { id: b.body.id }]);
  assert.equal(r.status, 204, JSON.stringify(r.body));
  assert.equal((await api('GET', `/api/dcim/manufacturers/${a.body.id}/`)).status, 404);
  assert.equal((await api('GET', `/api/dcim/manufacturers/${b.body.id}/`)).status, 404);
  assert.equal((await api('GET', `/api/dcim/manufacturers/${keep.body.id}/`)).status, 200);
});

test('bulk DELETE is lenient: missing ids and an empty list are a 204', async () => {
  const missing = await api('DELETE', '/api/dcim/manufacturers/', [{ id: 987654 }]);
  assert.equal(missing.status, 204);
  const empty = await api('DELETE', '/api/dcim/manufacturers/', []);
  assert.equal(empty.status, 204);
});

test('bulk DELETE requires a list and an id per item', async () => {
  const notList = await api('DELETE', '/api/dcim/manufacturers/', { id: 1 });
  assert.equal(notList.status, 400);
  const noId = await api('DELETE', '/api/dcim/manufacturers/', [{ name: 'no id' }]);
  assert.equal(noId.status, 400);
});

test('journal entries can be created and listed', async () => {
  const r = await api('POST', '/api/extras/journal-entries/', {
    assigned_object_type: 'dcim.device',
    assigned_object_id: 1,
    kind: 'info',
    comments: 'created by agent',
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.comments, 'created by agent');
  // `kind` is a choice: a plain-string write serializes back as a {value,label} object.
  assert.deepEqual(r.body.kind, { value: 'info', label: 'Info' });
  const list = await api('GET', '/api/extras/journal-entries/');
  assert.equal(list.status, 200);
  assert.ok(list.body.count >= 1);
});

test('journal kind accepts the choice values NetBox migration produces', async () => {
  // The netbox-migrate transform extracts {value,label}.value, so the create payload
  // carries a bare choice string; all four NetBox journal kinds must validate.
  for (const kind of ['info', 'success', 'warning', 'danger']) {
    const r = await api('POST', '/api/extras/journal-entries/', {
      assigned_object_type: 'dcim.device',
      assigned_object_id: 1,
      kind,
      comments: `kind ${kind}`,
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.kind.value, kind);
  }
  // an unknown kind is rejected rather than silently stored
  const bad = await api('POST', '/api/extras/journal-entries/', {
    assigned_object_type: 'dcim.device',
    assigned_object_id: 1,
    kind: 'bogus',
  });
  assert.equal(bad.status, 400);
});

test('purge wipes every journal entry in one request and broadcasts a single "purged" event', async () => {
  for (let i = 0; i < 5; i++) {
    const r = await api('POST', '/api/extras/journal-entries/', {
      assigned_object_type: 'dcim.device',
      assigned_object_id: 1,
      kind: 'info',
      comments: `purge-all ${i}`,
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const before = await api('GET', '/api/extras/journal-entries/');
  assert.ok(before.body.count >= 5);

  const c = connect(wsUrl);
  await c.ready;

  const r = await api('DELETE', '/api/extras/journal-entries/purge/');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.count, before.body.count);

  // one aggregated event, not one per row: id is absent, data carries the count.
  const evt = await c.next((m) => m.type === 'change' && m.event === 'purged');
  assert.equal(evt.table, 'extras_journalentry');
  assert.equal(evt.object_type, 'extras.journalentry');
  assert.equal(evt.id, undefined);
  assert.equal(evt.data.count, r.body.count);
  c.ws.close();

  const after = await api('GET', '/api/extras/journal-entries/');
  assert.equal(after.body.count, 0);
});

test('purge with created__lt only deletes entries older than the cutoff', async () => {
  // `created` isn't writable through the API, so seed an old row straight via SQL.
  await db.execute(
    `INSERT INTO extras_journalentry
       (assigned_object_type, assigned_object_id, kind, comments, created, last_updated)
     VALUES (?, ?, 'info', 'old', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z')`,
    ['dcim.device', 1],
  );
  const recent = await api('POST', '/api/extras/journal-entries/', {
    assigned_object_type: 'dcim.device',
    assigned_object_id: 1,
    kind: 'info',
    comments: 'recent',
  });
  assert.equal(recent.status, 201, JSON.stringify(recent.body));

  const r = await api(
    'DELETE',
    '/api/extras/journal-entries/purge/?created__lt=2020-01-01T00:00:00.000Z',
  );
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.count, 1);

  assert.equal((await api('GET', `/api/extras/journal-entries/${recent.body.id}/`)).status, 200);
});

test('purge is a no-op when nothing matches: count 0, nothing broadcast', async () => {
  const c = connect(wsUrl);
  await c.ready;

  const r = await api(
    'DELETE',
    '/api/extras/journal-entries/purge/?created__lt=1990-01-01T00:00:00.000Z',
  );
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.count, 0);

  // a harmless write right after: the next change event must be that create, not a
  // stray 'purged' from the no-op above.
  await api('POST', '/api/dcim/manufacturers/', { name: 'NoPurge', slug: 'no-purge' });
  const evt = await c.next((m) => m.type === 'change');
  assert.equal(evt.event, 'created');
  assert.equal(evt.table, 'dcim_manufacturer');
  c.ws.close();
});
