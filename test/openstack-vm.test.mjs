// Creating and deleting VMs on OpenStack from paashup, end to end against the fake cloud
// (test/fake-openstack.mjs). Verifies:
//   - a create request is validated (fields, flavor, region, key) and the project's quotas
//     are checked, all with readable errors and nothing created on the cloud
//   - a server is booted from the image with the networks / key / groups chosen and the
//     metadata given; the VM is imported, follows the server to active (or
//     failed), and its journal keeps the SSH key it was launched with, in full
//   - an SSH key of paashup missing from the region is uploaded first; a keypair of that name
//     with another key, or a key name Nova refuses, is an error — never renamed
//   - any VM of a cloud can be deleted on OpenStack: deleted on the cloud and removed here;
//     a VM with no server behind it → 404
// Run: node --test test/openstack-vm.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.PB_OPENSTACK_POLL_MS = '20'; // read when the plugin loads: follow servers fast

const { SqliteDb } = await import('../dist/db/sqlite.js');
const { loadPlugins } = await import('../dist/plugins/runtime.js');
const { createApiServer } = await import('../dist/api/server.js');
const { default: openstackPlugin } = await import('../dist/plugins/openstack/index.js');
const { region, server, startFakeOpenStack } = await import('./fake-openstack.mjs');

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const DB_FILE = join(ROOT, 'test', '.openstack-vm.sqlite');
const CLOUDS = '/api/plugins/openstack/clouds/';
const SERVERS = '/api/plugins/openstack/servers/';
const KEYS = '/api/virtualization/ssh-keys/';
const VM_TYPE = 'virtualization.virtualmachine';

const ED25519 =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@host';
const RSA = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7vbqajDhA alice@host';

let db, apiServer, base, os, cloudId, gra;

const api = async (m, p, b) => {
  const res = await fetch(`${base}${p}`, {
    method: m,
    headers: b ? { 'Content-Type': 'application/json' } : undefined,
    body: b ? JSON.stringify(b) : undefined,
  });
  const t = await res.text();
  return { status: res.status, body: t ? JSON.parse(t) : undefined };
};
const until = async (fn, what) => {
  for (let i = 0; i < 1500; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
};
const vmNamed = (name) =>
  db.get(
    `SELECT v.id, v.status, s.server_id FROM virtualization_virtual_machine v
       JOIN plugin_openstack_server s ON s.virtual_machine_id = v.id WHERE v.name = ?`,
    [name],
  );
const statusOf = async (id) =>
  (await db.get('SELECT status FROM virtualization_virtual_machine WHERE id = ?', [id]))?.status;
const journalOf = async (vmId) =>
  (
    await db.query(
      `SELECT kind, comments FROM extras_journalentry
        WHERE assigned_object_type = ? AND assigned_object_id = ? ORDER BY id`,
      [VM_TYPE, vmId],
    )
  ).map((r) => ({ ...r }));
// how many full synchronizations the cloud has run (each leaves a "Synchronized" entry)
const syncRuns = async () =>
  (
    await db.get(
      `SELECT COUNT(*) n FROM extras_journalentry
        WHERE assigned_object_type = 'plugins.openstackcloud' AND assigned_object_id = ?
          AND comments LIKE 'Synchronized%'`,
      [cloudId],
    )
  ).n;
const good = (extra = {}) => ({
  region: 'GRA9',
  name: 'web',
  flavor_id: 'fl-1',
  image_id: 'img-ubuntu',
  network_ids: ['net-ext'],
  ssh_key: { source: 'cloud', name: 'laptop' },
  ...extra,
});
const create = (extra) => api('POST', `${CLOUDS}${cloudId}/servers/`, good(extra));

before(async () => {
  os = await startFakeOpenStack();
  rmSync(DB_FILE, { force: true });
  db = new SqliteDb(DB_FILE);
  db.exec(readFileSync(join(ROOT, 'datamodel', 'sql', 'schema.sqlite.sql'), 'utf8'));
  db.exec(readFileSync(join(ROOT, 'migrations', '0008_journalentry.sqlite.sql'), 'utf8'));
  db.exec(readFileSync(join(ROOT, 'migrations', '0021_journal_name_snapshot.sqlite.sql'), 'utf8'));
  await loadPlugins(db, [openstackPlugin]);
  apiServer = createApiServer({ db, realtime: true });
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${apiServer.address().port}`;

  gra = region({
    keypairs: [{ name: 'laptop', public_key: ED25519 }],
    images: [{ id: 'img-ubuntu', name: 'Ubuntu 24.04' }],
    servers: [server('legacy-1', 'legacy')], // there before paashup
    buildReads: 2,
  });
  os.state.regions = { GRA9: gra };
  const res = await api('POST', CLOUDS, {
    name: 'ovh',
    auth_url: os.authUrl,
    username: os.state.user,
    password: os.state.password,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  cloudId = res.body.id;
  await until(async () => (await vmNamed('legacy'))?.id, 'the first sync');
});
after(async () => {
  await new Promise((r) => apiServer.close(r));
  await os.close();
  await db.close();
  rmSync(DB_FILE, { force: true });
});

// ---- validation -------------------------------------------------------------------------

test('a create request is checked field by field', async () => {
  const empty = await api('POST', `${CLOUDS}${cloudId}/servers/`, {});
  assert.equal(empty.status, 400);
  for (const f of ['name', 'region', 'flavor_id', 'image_id', 'network_ids', 'ssh_key']) {
    assert.ok(empty.body[f], `${f} is reported`);
  }
  assert.equal((await create({ name: 'x'.repeat(65) })).status, 400);
  assert.equal((await create({ network_ids: [] })).status, 400);
  assert.equal((await create({ flavor_id: 'nope' })).body.flavor_id.length, 1);
  assert.equal((await create({ region: 'MARS1' })).body.region.length, 1);
  assert.match(
    (await create({ ssh_key: { source: 'cloud', name: 'ghost' } })).body.ssh_key[0],
    /No SSH keypair named "ghost"/,
  );
  assert.equal((await api('POST', `${CLOUDS}99999/servers/`, good())).status, 404, 'unknown cloud');
  assert.equal(gra.created, undefined, 'nothing was created on the cloud');
});

test('a project out of quota is refused with a readable message', async () => {
  const limits = gra.limits;
  const refuse = async (patch, expected) => {
    Object.assign(limits, patch);
    const res = await create({ name: 'too-much' });
    assert.equal(res.status, 400);
    assert.match(res.body.detail, expected);
    Object.assign(limits, { totalInstancesUsed: 0, totalCoresUsed: 0, totalRAMUsed: 0 });
  };
  await refuse({ totalInstancesUsed: 10 }, /no instance left \(10 used of 10\)/);
  await refuse({ totalCoresUsed: 19 }, /not enough vCPUs/);
  await refuse({ totalRAMUsed: 50000 }, /not enough memory/);
  assert.equal(gra.created, undefined);
});

// ---- create -----------------------------------------------------------------------------

test('a VM is booted with what was chosen, imported and journaled with its key', async () => {
  const syncsBefore = await syncRuns();
  const res = await create({
    name: 'web-1',
    network_ids: ['net-ext', 'net-priv'],
    security_groups: ['default', 'ssh'],
  });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(res.body.ssh_key, 'laptop');

  const spec = gra.created.at(-1);
  assert.equal(spec.name, 'web-1');
  assert.equal(spec.flavorRef, 'fl-1');
  assert.equal(spec.imageRef, 'img-ubuntu');
  assert.equal(spec.key_name, 'laptop');
  assert.deepEqual(spec.networks, [{ uuid: 'net-ext' }, { uuid: 'net-priv' }]);
  assert.deepEqual(spec.security_groups, [{ name: 'default' }, { name: 'ssh' }]);
  assert.deepEqual(spec.metadata, {});

  // the VM exists as soon as the request is answered, still building
  const right = await vmNamed('web-1');
  assert.equal(res.body.vm_id, right.id);
  assert.equal(right.status, 'planned');
  const vm = await until(() => vmNamed('web-1'), 'the VM to be imported');
  assert.equal(vm.server_id, res.body.server_id);
  await until(async () => (await statusOf(vm.id)) === 'active', 'the VM to be active');

  // only this server was read: no full synchronization, nothing else touched
  assert.equal(await syncRuns(), syncsBefore, 'no full sync ran');
  assert.ok(await vmNamed('legacy'), 'the other VMs are left alone');
  assert.equal(
    (
      await db.get(
        `SELECT i.name FROM virtualization_virtual_machine v
         JOIN virtualization_image i ON i.id = v.image_id WHERE v.id = ?`,
        [vm.id],
      )
    )?.name,
    'Ubuntu 24.04',
    'the VM is linked to its image',
  );

  assert.ok(
    (
      await db.get(`SELECT primary_ip4_id AS ip FROM virtualization_virtual_machine WHERE id = ?`, [
        vm.id,
      ])
    ).ip,
    'the address it got once active is imported',
  );

  const log = await journalOf(vm.id);
  assert.equal(log[0].kind, 'info');
  assert.ok(log[0].comments.includes('with SSH key "laptop"'));
  assert.ok(log[0].comments.includes(ED25519), 'the public key is in the journal, in full');
  assert.equal(log.at(-1).kind, 'success');
});

test('the security groups are optional', async () => {
  assert.equal((await create({ name: 'web-nogroup' })).status, 202);
  assert.equal(gra.created.at(-1).security_groups, undefined);
  const vm = await until(() => vmNamed('web-nogroup'), 'the VM');
  await until(async () => (await statusOf(vm.id)) === 'active', 'the VM to be active');
});

test('a server that fails to build leaves the VM failed, with the reason in its journal', async () => {
  gra.failBuild = 'No valid host was found';
  const res = await create({ name: 'doomed' });
  assert.equal(res.status, 202);
  const vm = await until(() => vmNamed('doomed'), 'the VM to be imported');
  await until(async () => (await statusOf(vm.id)) === 'failed', 'the VM to be failed');
  const log = await journalOf(vm.id);
  assert.ok(log.some((e) => e.kind === 'danger' && e.comments.includes('No valid host was found')));
  gra.failBuild = null;
});

// ---- SSH keys ---------------------------------------------------------------------------

test('a paashup key missing from the region is uploaded, then reused', async () => {
  const key = (await api('POST', KEYS, { name: 'alice key', public_key: RSA })).body;
  const before = gra.keypairs.length;
  const first = await create({ name: 'with-alice', ssh_key: { source: 'paashup', id: key.id } });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  assert.equal(gra.keypairs.length, before + 1);
  assert.deepEqual(
    gra.keypairs.find((k) => k.name === 'alice key'),
    { name: 'alice key', public_key: RSA },
  );
  assert.equal(gra.created.at(-1).key_name, 'alice key');
  const vm = await until(() => vmNamed('with-alice'), 'the VM');
  await until(async () => (await journalOf(vm.id))[0], 'its journal');
  assert.ok((await journalOf(vm.id))[0].comments.includes(RSA));

  // already there with the same key: used as is, not uploaded again
  const second = await create({ name: 'with-alice-2', ssh_key: { source: 'paashup', id: key.id } });
  assert.equal(second.status, 202);
  assert.equal(gra.keypairs.length, before + 1);
});

test('a keypair of that name holding another key is an error; nothing is renamed or created', async () => {
  const key = (await api('POST', KEYS, { name: 'clash', public_key: RSA.replace('DhA', 'DhB') }))
    .body;
  gra.keypairs.push({ name: 'clash', public_key: ED25519 });
  const created = gra.created.length;
  const res = await create({ name: 'never', ssh_key: { source: 'paashup', id: key.id } });
  assert.equal(res.status, 400);
  assert.match(res.body.ssh_key[0], /"clash" already exists in region GRA9 with a different/);
  assert.equal(gra.created.length, created);
  assert.equal(gra.keypairs.filter((k) => k.name === 'clash').length, 1, 'no keypair was added');
});

test('a key name Nova refuses cannot be used, and is not adapted', async () => {
  // keys imported from a cloud on a recent Nova can carry "@" or "."
  const id = (
    await db.execute(
      `INSERT INTO virtualization_ssh_key (name, public_key) VALUES ('ana@example.com', ?)`,
      [RSA.replace('DhA', 'DhC')],
    )
  ).insertId;
  const keypairs = gra.keypairs.length;
  const res = await create({ name: 'never-2', ssh_key: { source: 'paashup', id } });
  assert.equal(res.status, 400);
  assert.match(
    res.body.ssh_key[0],
    /"ana@example.com" cannot be used as an OpenStack keypair name/,
  );
  assert.equal(gra.keypairs.length, keypairs);
  assert.equal(
    (await create({ name: 'never-3', ssh_key: { source: 'paashup', id: 99999 } })).body.ssh_key[0],
    'This SSH key does not exist.',
  );
});

// ---- delete -----------------------------------------------------------------------------

test('the changes of a VM are broadcast as it is built, journaled and removed', async () => {
  const events = [];
  const ws = new WebSocket(`ws://127.0.0.1:${apiServer.address().port}/api/ws/`);
  ws.addEventListener('message', (e) => events.push(JSON.parse(e.data)));
  await new Promise((r) => ws.addEventListener('open', r));
  const mine = (vmId, event) =>
    events.filter(
      (e) =>
        e.type === 'change' &&
        e.table === 'virtualization_virtual_machine' &&
        e.id === vmId &&
        (!event || e.event === event),
    );

  const res = await create({ name: 'live' });
  assert.equal(res.status, 202);
  const vmId = res.body.vm_id;
  await until(() => mine(vmId, 'created').length, 'the created event');
  assert.equal(mine(vmId, 'created')[0].data.status.value, 'planned');

  await until(() => mine(vmId, 'updated').some((e) => e.data.status.value === 'active'), 'active');
  assert.ok(
    mine(vmId, 'updated').some((e) => e.data.primary_ip4),
    'the address it got is broadcast',
  );

  assert.equal((await api('DELETE', `${SERVERS}${vmId}/`)).status, 202);
  await until(() => mine(vmId, 'deleted').length, 'the deleted event');
  assert.equal(mine(vmId, 'deleted')[0].data, undefined);
  ws.close();
});

test('the servers list tells which cloud each VM is a server of', async () => {
  const web = await vmNamed('web-1');
  const legacy = await vmNamed('legacy');
  const one = await api('GET', `${SERVERS}?virtual_machine_id=${web.id}`);
  assert.equal(one.body.count, 1);
  assert.equal(one.body.results[0].cloud, 'ovh');
  const all = (await api('GET', SERVERS)).body.results;
  assert.ok(all.some((r) => r.virtual_machine_id === legacy.id));
});

test('a VM paashup created is deleted on OpenStack and then removed here', async () => {
  const vm = await vmNamed('web-nogroup');
  const res = await api('DELETE', `${SERVERS}${vm.id}/`);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.deepEqual(gra.deleted.at(-1), vm.server_id);
  await until(async () => !(await vmNamed('web-nogroup')), 'the VM to be removed');
  assert.ok(!gra.servers.some((s) => s.id === vm.server_id));
  assert.ok(await vmNamed('web-1'), 'the other VMs are left alone');
  assert.ok(await vmNamed('legacy'));
});

test('a VM with no OpenStack server behind it is a 404', async () => {
  const id = (
    await api('POST', '/api/virtualization/virtual-machines/', { name: 'plain', status: 'active' })
  ).body.id;
  assert.equal((await api('DELETE', `${SERVERS}${id}/`)).status, 404);
  assert.equal((await api('DELETE', `${SERVERS}99999/`)).status, 404);
});

test('the cloud journal keeps what was requested and done', async () => {
  const entries = async () =>
    (
      await db.query(
        `SELECT comments FROM extras_journalentry WHERE assigned_object_type = 'plugins.openstackcloud'
          AND assigned_object_id = ?`,
        [cloudId],
      )
    ).map((r) => r.comments);
  // the "deleted" entry is written once the server is gone and the VM removed
  const log = await until(async () => {
    const all = await entries();
    return all.some((c) => c.includes('Server "web-nogroup" deleted in GRA9')) ? all : null;
  }, 'the deletion to be journaled');
  assert.ok(log.some((c) => c.includes('Server "web-1" requested in GRA9')));
  assert.ok(log.some((c) => c.includes('Deletion of server "web-nogroup" requested')));
});

// ---- init scripts -----------------------------------------------------------------------

const SCRIPTS = '/api/virtualization/init-scripts/';
const SCRIPT =
  '#!/bin/bash\nset -e\nDOMAIN="${DOMAIN:-example.org}"\nTOKEN="${TOKEN:-}"\nPORT="${PORT:-80}"\n';
const userData = (spec) => Buffer.from(spec.user_data, 'base64').toString();
const addScript = async (extra = {}) =>
  (await api('POST', SCRIPTS, { name: `script-${Math.random()}`, content: SCRIPT, ...extra })).body;
const scriptNotes = async (vmId) =>
  (await journalOf(vmId)).map((e) => e.comments).filter((c) => c.startsWith('Init script'));

test('the init script is sent as the server user_data, with the changed variables exported', async () => {
  const s = await addScript();
  const res = await create({
    name: 'with-script',
    init_script: { id: s.id, variables: { DOMAIN: 'my.io', PORT: '80' } },
  });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(
    userData(gra.created.at(-1)),
    `#!/bin/bash\nexport DOMAIN='my.io'\n${SCRIPT.slice('#!/bin/bash\n'.length)}`,
    'the script as it is, plus the one value that differs from its default',
  );
  const vm = await until(() => vmNamed('with-script'), 'the VM');
  await until(async () => (await scriptNotes(vm.id)).length, 'the script in the journal');
  assert.deepEqual(await scriptNotes(vm.id), ['Init script "' + s.name + '" with DOMAIN="my.io".']);
  await until(async () => (await statusOf(vm.id)) === 'active', 'the VM to be active');
});

test('a VM launched without a script, or with the defaults, says so', async () => {
  assert.equal((await create({ name: 'no-script' })).status, 202);
  assert.equal(gra.created.at(-1).user_data, undefined, 'no user_data without a script');
  const vm = await until(() => vmNamed('no-script'), 'the VM');
  assert.deepEqual(await scriptNotes(vm.id), []);

  const s = await addScript();
  const res = await create({ name: 'default-script', init_script: { id: s.id, variables: {} } });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(userData(gra.created.at(-1)), SCRIPT, 'nothing exported');
  const dvm = await until(() => vmNamed('default-script'), 'the VM');
  await until(async () => (await scriptNotes(dvm.id)).length, 'the script in the journal');
  assert.match((await scriptNotes(dvm.id))[0], /with its default values\.$/);
});

test('a secret variable is masked in the journals, the others are written out', async () => {
  const s = await addScript({ secret_variables: ['TOKEN'] });
  const res = await create({
    name: 'with-secret',
    init_script: { id: s.id, variables: { DOMAIN: 'my.io', TOKEN: 'hunter2' } },
  });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.ok(userData(gra.created.at(-1)).includes("export TOKEN='hunter2'"), 'the VM gets it');
  const vm = await until(() => vmNamed('with-secret'), 'the VM');
  await until(async () => (await statusOf(vm.id)) === 'active', 'the VM to be active');
  assert.deepEqual(await scriptNotes(vm.id), [
    `Init script "${s.name}" with DOMAIN="my.io", TOKEN=***.`,
  ]);
  const everything = await db.query(`SELECT comments FROM extras_journalentry`);
  assert.ok(!everything.some((e) => e.comments.includes('hunter2')), 'no journal holds the secret');
});

test('a script saved before secrets existed (no secret list) still launches a VM', async () => {
  const s = await addScript();
  await db.execute(`UPDATE virtualization_init_script SET secret_variables = NULL WHERE id = ?`, [
    s.id,
  ]);
  const res = await create({
    name: 'old-script',
    init_script: { id: s.id, variables: { PORT: '8080' } },
  });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.ok(userData(gra.created.at(-1)).includes("export PORT='8080'"));
});

test('a bad init script is refused before anything is created or uploaded', async () => {
  const s = await addScript();
  const key = (
    await api('POST', KEYS, { name: 'not in region', public_key: RSA.replace('DhA', 'DhD') })
  ).body;
  const created = gra.created.length;
  const keypairs = gra.keypairs.length;
  const refused = async (init_script, expected) => {
    const res = await create({
      name: 'never-script',
      ssh_key: { source: 'paashup', id: key.id },
      init_script,
    });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.match(res.body.init_script[0], expected);
  };
  await refused({ id: 99999, variables: {} }, /does not exist/);
  await refused({ id: s.id, variables: { NOPE: '1' } }, /no variable "NOPE"/);
  await refused({ id: s.id, variables: { DOMAIN: 'x'.repeat(60000) } }, /too large/);
  await refused({ id: 'abc' }, /Choose an init script/);
  await refused({ id: s.id, variables: [] }, /object of name/);
  assert.equal(gra.created.length, created, 'nothing was created on the cloud');
  assert.equal(gra.keypairs.length, keypairs, 'the key was not uploaded');
});

// ---- metadata ---------------------------------------------------------------------------

const metaUrl = (vmId) => `${SERVERS}${vmId}/metadata/`;
const storedMeta = async (vmId) =>
  JSON.parse(
    (
      await db.get(`SELECT metadata FROM plugin_openstack_server WHERE virtual_machine_id = ?`, [
        vmId,
      ])
    ).metadata,
  );
const novaMeta = (serverId) => gra.servers.find((s) => s.id === serverId).metadata;
const metaNotes = async (vmId) =>
  (await journalOf(vmId)).map((e) => e.comments).filter((c) => c.startsWith('Metadata'));

test('the metadata of a request go to the server', async () => {
  const res = await create({ name: 'tagged', metadata: { env: 'prod', owner: 'ana' } });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.deepEqual(gra.created.at(-1).metadata, { env: 'prod', owner: 'ana' });
  const vm = await until(() => vmNamed('tagged'), 'the VM');
  await until(async () => (await metaNotes(vm.id)).length, 'the metadata in the journal');
  assert.deepEqual(await metaNotes(vm.id), ['Metadata set: env, owner.'], 'names only, no values');
  assert.deepEqual(await storedMeta(vm.id), { env: 'prod', owner: 'ana' });
  await until(async () => (await statusOf(vm.id)) === 'active', 'the VM to be active');
});

test('a request without metadata carries none', async () => {
  assert.equal((await create({ name: 'untagged' })).status, 202);
  assert.deepEqual(gra.created.at(-1).metadata, {});
  const vm = await until(() => vmNamed('untagged'), 'the VM');
  assert.deepEqual(await metaNotes(vm.id), []);
});

test('bad metadata is refused before anything is created', async () => {
  const created = gra.created.length;
  const refused = async (metadata, expected) => {
    const res = await create({ name: 'never-meta', metadata });
    assert.equal(res.status, 400, JSON.stringify(metadata));
    assert.match(res.body.metadata[0], expected);
  };
  await refused(['a'], /object of key/);
  await refused({ ' env': 'x' }, /cannot be empty or start or end with a space/);
  await refused({ '': 'x' }, /cannot be empty/);
  await refused({ ['k'.repeat(256)]: 'x' }, /longer than 255/);
  await refused({ env: 'v'.repeat(256) }, /longer than 255/);
  await refused({ env: { nested: 1 } }, /must be text/);
  await refused(
    Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, 'v'])),
    /At most 100/,
  );
  assert.equal(gra.created.length, created, 'nothing was created on the cloud');
});

test('numbers and booleans are kept as text, and a null value is empty text', async () => {
  assert.equal((await create({ name: 'typed', metadata: { n: 5, b: true, z: null } })).status, 202);
  assert.deepEqual(gra.created.at(-1).metadata, { n: '5', b: 'true', z: '' });
});

test('the metadata of a VM are read from what was stored', async () => {
  const vm = await vmNamed('tagged');
  const res = await api('GET', metaUrl(vm.id));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.metadata, { env: 'prod', owner: 'ana' });

  // not read from the cloud each time: a change made there waits for the next import
  novaMeta(vm.server_id).env = 'changed-in-nova';
  assert.equal((await api('GET', metaUrl(vm.id))).body.metadata.env, 'prod');

  const legacy = await vmNamed('legacy');
  assert.deepEqual((await api('GET', metaUrl(legacy.id))).body.metadata, {});
  const listed = (await api('GET', `${SERVERS}?virtual_machine_id=${vm.id}`)).body.results[0];
  assert.equal(listed.metadata.env, 'prod', 'the servers list carries them too');
  novaMeta(vm.server_id).env = 'prod';
});

test('editing sets, updates and deletes keys on the server, and stores the result', async () => {
  const vm = await vmNamed('tagged');
  const res = await api('PUT', metaUrl(vm.id), { metadata: { env: 'staging', cost: '42' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // owner was left out: deleted
  assert.deepEqual(novaMeta(vm.server_id), { env: 'staging', cost: '42' });
  assert.deepEqual(res.body.metadata, novaMeta(vm.server_id));
  assert.deepEqual(await storedMeta(vm.id), novaMeta(vm.server_id));
  assert.deepEqual((await api('GET', metaUrl(vm.id))).body.metadata, novaMeta(vm.server_id));
  assert.deepEqual(
    (await metaNotes(vm.id)).at(-1),
    'Metadata updated: set env, cost; removed owner.',
  );
  const everything = (await db.query(`SELECT comments FROM extras_journalentry`)).map(
    (e) => e.comments,
  );
  assert.ok(!everything.some((c) => c.includes('staging')), 'no value is written to a journal');
});

test('sending the same metadata again changes nothing and journals nothing', async () => {
  const vm = await vmNamed('tagged');
  const notes = (await metaNotes(vm.id)).length;
  const res = await api('PUT', metaUrl(vm.id), { metadata: { env: 'staging', cost: '42' } });
  assert.equal(res.status, 200);
  assert.equal((await metaNotes(vm.id)).length, notes);
});

test('an empty or missing list removes every key', async () => {
  const vm = await vmNamed('tagged');
  const emptied = await api('PUT', metaUrl(vm.id), { metadata: {} });
  assert.equal(emptied.status, 200);
  assert.deepEqual(novaMeta(vm.server_id), {});
  assert.equal(
    (await api('PUT', metaUrl(vm.id), {})).status,
    200,
    'a missing list is an empty one',
  );
});

test('bad metadata in an edit is refused and nothing is changed on the server', async () => {
  const vm = await vmNamed('tagged');
  await api('PUT', metaUrl(vm.id), { metadata: { keep: 'me' } });
  const refused = await api('PUT', metaUrl(vm.id), { metadata: { keep: 'v'.repeat(256) } });
  assert.equal(refused.status, 400);
  assert.deepEqual(novaMeta(vm.server_id), { keep: 'me' });
});

test('the metadata of a VM imported from the cloud can be edited too', async () => {
  const legacy = await vmNamed('legacy');
  const res = await api('PUT', metaUrl(legacy.id), { metadata: { team: 'ops' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(novaMeta(legacy.server_id), { team: 'ops' });
  assert.deepEqual(res.body.metadata, { team: 'ops' });
});

// ---- data volume --------------------------------------------------------------------------

test('a bad data_volume_gb is refused before anything is created', async () => {
  const created = gra.created.length;
  for (const bad of [0, -1, 2001, 1.5, 'abc']) {
    const res = await create({ name: 'never-vol', data_volume_gb: bad });
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.match(res.body.data_volume_gb[0], /between 1 and 2000/);
  }
  assert.equal(gra.created.length, created, 'nothing was created on the cloud');
});

test('a data volume is created and attached once the server is up, and journaled', async () => {
  const res = await create({ name: 'with-disk', data_volume_gb: 10 });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const vm = await until(() => vmNamed('with-disk'), 'the VM');
  await until(async () => (await statusOf(vm.id)) === 'active', 'the VM to be active');

  const volume = await until(
    () => gra.volumes.find((v) => v.name === 'with-disk-data'),
    'the data volume to be created',
  );
  assert.equal(volume.size, 10);
  await until(() => volume.status === 'in-use', 'the volume to be attached');
  assert.deepEqual(gra.attached.at(-1), { server: vm.server_id, volume: volume.id });

  const stored = await until(async () => {
    const row = await db.get(
      `SELECT data_volume_id FROM plugin_openstack_server WHERE server_id = ?`,
      [vm.server_id],
    );
    return row?.data_volume_id ? row : null;
  }, 'the volume id stored on the server row');
  assert.equal(stored.data_volume_id, volume.id);

  const log = await journalOf(vm.id);
  assert.ok(log.some((e) => e.comments.includes(`Data volume attached (10 GB`)));

  const disk = await until(
    () =>
      db.get(
        `SELECT id, size FROM virtualization_virtual_disk WHERE virtual_machine_id = ? AND name = ?`,
        [vm.id, 'with-disk-data'],
      ),
    'the virtual disk mirroring the Cinder volume, right away',
  );
  assert.equal(disk.size, 10);
});

test('a VM without data_volume_gb gets no extra volume', async () => {
  const before = gra.volumes.length;
  assert.equal((await create({ name: 'no-disk' })).status, 202);
  const vm = await until(() => vmNamed('no-disk'), 'the VM');
  await until(async () => (await statusOf(vm.id)) === 'active', 'the VM to be active');
  assert.equal(gra.volumes.length, before, 'no volume was created');
});

// ---- data volume management on an already-running VM ---------------------------------------

const dataVolUrl = (vmId) => `${SERVERS}${vmId}/data-volume/`;

test('a data volume can be added later, resized, then detached and deleted', async () => {
  const vm = await vmNamed('no-disk');

  // bad size is refused before anything is created
  const bad = await api('POST', dataVolUrl(vm.id), { size_gb: 0 });
  assert.equal(bad.status, 400);
  assert.match(bad.body.size_gb[0], /between 1 and 2000/);
  assert.equal((await api('POST', dataVolUrl(vm.id), {})).status, 400, 'size_gb is required');

  const res = await api('POST', dataVolUrl(vm.id), { size_gb: 5 });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const volume = await until(
    () => gra.volumes.find((v) => v.name === 'no-disk-data'),
    'the data volume to be created',
  );
  assert.equal(volume.size, 5);
  await until(() => volume.status === 'in-use', 'the volume to be attached');

  // a second request is refused: this VM already has a data volume
  const dup = await api('POST', dataVolUrl(vm.id), { size_gb: 5 });
  assert.equal(dup.status, 400);
  assert.match(dup.body.size_gb[0], /already has a data volume/);

  // resize: must grow, never shrink
  const shrink = await api('POST', `${dataVolUrl(vm.id)}resize/`, { size_gb: 5 });
  assert.equal(shrink.status, 400);
  assert.match(shrink.body.size_gb[0], /larger than the current size \(5 GB\)/);

  const diskSize = () =>
    db.get(
      `SELECT size FROM virtualization_virtual_disk WHERE virtual_machine_id = ? AND name = ?`,
      [vm.id, 'no-disk-data'],
    );
  const grow = await api('POST', `${dataVolUrl(vm.id)}resize/`, { size_gb: 20 });
  assert.equal(grow.status, 202, JSON.stringify(grow.body));
  await until(() => volume.size === 20, 'the volume to be resized on the cloud');
  await until(
    async () => (await diskSize())?.size === 20,
    'the mirrored disk to reflect the new size',
  );

  // detach: kept by default (the volume survives, just unattached)
  const keep = await api('DELETE', dataVolUrl(vm.id));
  assert.equal(keep.status, 202, JSON.stringify(keep.body));
  await until(() => volume.status === 'available', 'the volume to be detached but kept');
  assert.ok(
    gra.volumes.some((v) => v.id === volume.id),
    'the volume still exists',
  );
  await until(
    async () =>
      !(await db.get(
        `SELECT id FROM virtualization_virtual_disk WHERE virtual_machine_id = ? AND name = ?`,
        [vm.id, 'no-disk-data'],
      )),
    'the mirrored disk to be removed even though the volume is kept',
  );

  // re-add a second one and this time ask for it to be deleted too
  await api('POST', dataVolUrl(vm.id), { size_gb: 5 });
  const volume2 = await until(
    () => gra.volumes.find((v) => v.name === 'no-disk-data' && v.id !== volume.id),
    'a second data volume to be created',
  );
  await until(() => volume2.status === 'in-use', 'the second volume to be attached');
  const off = await api('DELETE', dataVolUrl(vm.id), { delete_volume: true });
  assert.equal(off.status, 202, JSON.stringify(off.body));
  await until(() => !gra.volumes.some((v) => v.id === volume2.id), 'the volume to be deleted');
  assert.ok(gra.volumesDeleted.includes(volume2.id));
  await until(
    async () =>
      !(await db.get(
        `SELECT id FROM virtualization_virtual_disk WHERE virtual_machine_id = ? AND name = ?`,
        [vm.id, 'no-disk-data'],
      )),
    'the mirrored disk to be removed',
  );
  const stored = await db.get(
    `SELECT data_volume_id FROM plugin_openstack_server WHERE virtual_machine_id = ?`,
    [vm.id],
  );
  assert.equal(stored.data_volume_id, null);

  // nothing left to detach or resize
  assert.equal((await api('DELETE', dataVolUrl(vm.id))).status, 404);
  assert.match(
    (await api('POST', `${dataVolUrl(vm.id)}resize/`, { size_gb: 5 })).body.size_gb[0],
    /has no data volume/,
  );
});

test('deleting a VM keeps its data volume by default (detached, not deleted)', async () => {
  const vm = await vmNamed('with-disk');
  const volumeId = (
    await db.get(
      `SELECT data_volume_id FROM plugin_openstack_server WHERE virtual_machine_id = ?`,
      [vm.id],
    )
  ).data_volume_id;
  assert.ok(volumeId);

  const res = await api('DELETE', `${SERVERS}${vm.id}/`);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await until(async () => !(await vmNamed('with-disk')), 'the VM to be removed');
  await until(
    () => gra.volumes.find((v) => v.id === volumeId)?.status === 'available',
    'the volume to be detached',
  );
  assert.ok(
    gra.volumes.some((v) => v.id === volumeId),
    'the volume still exists',
  );
  assert.ok(!gra.volumesDeleted.includes(volumeId));
  const log = await db.query(
    `SELECT comments FROM extras_journalentry WHERE assigned_object_type = 'plugins.openstackcloud'
       AND assigned_object_id = ?`,
    [cloudId],
  );
  assert.ok(log.some((e) => e.comments.includes('kept (detached, not deleted)')));
});

test('deleting a VM with delete_volumes also deletes its data volume', async () => {
  const created = await create({ name: 'with-disk-2', data_volume_gb: 10 });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const vm = await until(() => vmNamed('with-disk-2'), 'the VM');
  await until(async () => (await statusOf(vm.id)) === 'active', 'the VM to be active');
  const volumeId = await until(
    () => gra.volumes.find((v) => v.name === 'with-disk-2-data')?.id,
    'the data volume to be created',
  );

  const res = await api('DELETE', `${SERVERS}${vm.id}/`, { delete_volumes: true });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await until(async () => !(await vmNamed('with-disk-2')), 'the VM to be removed');
  await until(() => !gra.volumes.some((v) => v.id === volumeId), 'the data volume to be deleted');
  assert.ok(gra.volumesDeleted.includes(volumeId));
});

// ---- attaching an existing unattached volume at creation time ----------------------------

test('data_volume_gb and existing_volume_id are mutually exclusive', async () => {
  gra.volumes.push({
    id: 'vol-exist-conflict',
    name: 'conflict',
    size: 5,
    status: 'available',
    attachments: [],
    reads: 0,
  });
  const res = await create({
    name: 'never-both',
    data_volume_gb: 5,
    existing_volume_id: 'vol-exist-conflict',
  });
  assert.equal(res.status, 400);
  assert.match(res.body.data_volume_gb[0], /either a new disk or an existing volume/);
});

test('an existing unattached volume is attached once the VM is up', async () => {
  gra.volumes.push({
    id: 'vol-exist-1',
    name: 'standalone-data',
    size: 12,
    status: 'available',
    attachments: [],
    reads: 0,
  });
  const res = await create({ name: 'with-existing-vol', existing_volume_id: 'vol-exist-1' });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const vm = await until(() => vmNamed('with-existing-vol'), 'the VM');
  await until(async () => (await statusOf(vm.id)) === 'active', 'the VM to be active');

  const volume = gra.volumes.find((v) => v.id === 'vol-exist-1');
  await until(() => volume.status === 'in-use', 'the volume to be attached');
  assert.deepEqual(gra.attached.at(-1), { server: vm.server_id, volume: volume.id });

  const disk = await until(
    () => db.get(`SELECT size FROM virtualization_virtual_disk WHERE name = 'standalone-data'`),
    'the virtual disk mirroring it',
  );
  assert.equal(disk.size, 12);
});

test('an already-attached volume given as existing_volume_id fails without blocking the VM', async () => {
  gra.volumes.push({
    id: 'vol-exist-busy',
    name: 'busy',
    size: 5,
    status: 'in-use',
    attachments: [{ server_id: 'someone-elses-server', device: '/dev/vdb' }],
    reads: 0,
  });
  const res = await create({ name: 'with-busy-vol', existing_volume_id: 'vol-exist-busy' });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const vm = await until(() => vmNamed('with-busy-vol'), 'the VM');
  await until(async () => (await statusOf(vm.id)) === 'active', 'the VM to be active');
  const log = await until(async () => {
    const entries = await journalOf(vm.id);
    return entries.some((e) => e.kind === 'danger') ? entries : null;
  }, 'the failure to be journaled on the VM');
  assert.ok(log.some((e) => e.kind === 'danger' && e.comments.includes('already attached')));
});

test('a VM that existed before paashup can be deleted from here too', async () => {
  const legacy = await vmNamed('legacy');
  const res = await api('DELETE', `${SERVERS}${legacy.id}/`);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.deepEqual(gra.deleted.at(-1), legacy.server_id);
  await until(async () => !(await vmNamed('legacy')), 'the VM to be removed');
});
