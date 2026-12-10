<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useUiStore } from '../stores/ui.js';
import { useObjectsStore } from '../stores/objects.js';
import { api, type Obj } from '../api/client.js';
import { buildFilterOptions, type FilterOptions } from '../api/columnFilters.js';
import { applyRoute, type Route } from '../router.js';
import ObjectTable from '../components/ObjectTable.vue';
import ObjectForm from '../components/ObjectForm.vue';
import AddVmForm from '../components/AddVmForm.vue';
import AddVolumeForm from '../components/AddVolumeForm.vue';
import BackupVolumeForm from '../components/BackupVolumeForm.vue';
import RestoreVolumeForm from '../components/RestoreVolumeForm.vue';
import { confirmDialog, confirmDialogChecked } from '../composables/confirm.js';
import IpRangeAddresses from '../components/IpRangeAddresses.vue';
import { DETAIL_TABLES } from './objectDetail.js';
import { valueLabel } from '../format.js';
import { PREFERRED_COLUMNS, HIDDEN_COLUMNS, EXPANDABLE_COLUMNS } from '../listColumns.js';

const PAGE = 50;
// Log-like tables (journal entries, event/log feeds) read newest-first.
const NEWEST_FIRST = /journal|log/;
// Docker container lifecycle ops — PATCH each *selected* container's `operation`, which
// fires the agent webhook (the agent performs the real action). The toolbar buttons act
// on the rows checked in the table. Colour-coded by intent: start=green, restart=amber,
// recreate=blue, stop=red, kill=dark-red.
const CONTAINER_OP_BTNS = [
  { op: 'start', label: 'Start', cls: 'op-start' },
  { op: 'restart', label: 'Restart', cls: 'op-restart' },
  { op: 'recreate', label: 'Recreate', cls: 'op-recreate' },
  { op: 'stop', label: 'Stop', cls: 'op-stop' },
  { op: 'kill', label: 'Kill', cls: 'op-kill' },
] as const;
// Docker host op — PATCH each *selected* host's `operation` to "refresh"; the backend
// marks it state=refreshing and re-discovers its resources (see routes/hosts.ts).
const HOST_OP_BTNS = [{ op: 'refresh', label: 'Refresh', cls: 'op-refresh' }] as const;
// container ops that interrupt or destroy a running container
const DANGEROUS_OPS = new Set(['stop', 'kill', 'recreate', 'refresh']);
const ui = useUiStore();
const objects = useObjectsStore();

const offset = ref(0);
const search = ref('');
const error = ref('');
const formOpen = ref(false);
const editing = ref<Obj | null>(null);
const addrRange = ref<Obj | null>(null); // IP range whose addresses are being browsed
const backupSource = ref<Obj | null>(null); // docker volume row being backed up
const restoreSource = ref<Obj | null>(null); // docker volume row being restored into
const selectedIds = ref<number[]>([]); // checked container rows — toolbar ops act on these

// Per-column header filters: { fieldName -> selected value } sent as `?<field>=<value>`,
// with the selectable values per column in `filterOptions` (FK rows / enum choices /
// distinct scalar values — see api/columnFilters).
const filters = computed({
  get: () => ui.filters,
  set: (v: Record<string, string>) => (ui.filters = v),
});
const filterOptions = ref<FilterOptions>({});

const resource = computed(() => ui.selected!);

const slot = computed(() => (resource.value ? objects.byTable[resource.value.table] : undefined));
const isVm = computed(() => resource.value?.table === 'virtualization_virtual_machine');
// The OpenStack server behind each VM of the page (VM id → link): deleting such a VM deletes
// the server on OpenStack.
const OPENSTACK_SERVERS = '/api/plugins/openstack/servers/';
const vmServers = ref<Record<number, { cloud: string }>>({});
async function loadVmServers() {
  vmServers.value = {};
  if (!isVm.value) return;
  try {
    const rows = (await api.list(OPENSTACK_SERVERS, { limit: 5000 })).results;
    vmServers.value = Object.fromEntries(
      rows.map((r) => [Number(r.virtual_machine_id), { cloud: String(r.cloud) }]),
    );
  } catch {
    /* no OpenStack plugin: every VM is deleted as a plain record */
  }
}
const isVolume = computed(() => resource.value?.table === 'virtualization_virtual_disk');
const isContainer = computed(() => resource.value?.table === 'plugin_docker_container');
const isDockerVolume = computed(() => resource.value?.table === 'plugin_docker_volume');
const isHost = computed(() => resource.value?.table === 'plugin_docker_host');
const isDockerImage = computed(() => resource.value?.table === 'plugin_docker_image');
// Docker entities whose real counterpart is removed from the host on delete, and whose
// "Used by" containers (if any) block the deletion — same confirm message shape for all.
const DOCKER_USED_BY_NOUN: Record<string, string> = {
  plugin_docker_image: 'image',
  plugin_docker_volume: 'volume',
  plugin_docker_network: 'network',
};
const dockerUsedByNoun = computed(() => DOCKER_USED_BY_NOUN[resource.value?.table ?? '']);
const isJournal = computed(() => resource.value?.table === 'extras_journalentry');
const tableFilterOptions = computed<FilterOptions>(() => {
  if (!isJournal.value) return filterOptions.value;
  const { created: _created, comments: _comments, ...rest } = filterOptions.value;
  return rest;
});
const dateFrom = computed({
  get: () => (filters.value['created__gte'] ?? '').slice(0, 10),
  set: (v: string) => setFilter({ field: 'created__gte', value: v ? `${v}T00:00:00` : '' }),
});
const dateTo = computed({
  get: () => (filters.value['created__lte'] ?? '').slice(0, 10),
  set: (v: string) => setFilter({ field: 'created__lte', value: v ? `${v}T23:59:59` : '' }),
});
const PURGE_DAYS = [7, 30, 90] as const;
const purging = ref(false);
function cutoffIso(days: number): string {
  return new Date(Date.now() - days * 86400000).toISOString();
}
/** Delete every journal entry matching `extra` (empty = all), in id-list batches so one
 *  purge of a large journal doesn't send one giant request. The confirmation counts the
 *  matching rows first, so the operator knows how many entries they're about to lose. */
async function purgeJournal(describe: string, extra: Record<string, string>) {
  if (!resource.value) return;
  const endpoint = resource.value.endpoint;
  error.value = '';
  let count: number;
  try {
    count = (await api.list(endpoint, { limit: 1, offset: 0, ...extra })).count;
  } catch (e) {
    error.value = String(e);
    return;
  }
  if (!count) {
    error.value = `No journal entries ${describe} — nothing to delete.`;
    return;
  }
  const ok = await confirmDialog({
    title: 'Purge journal entries',
    message: `Delete ${count} journal entr${count === 1 ? 'y' : 'ies'} ${describe}? This cannot be undone.`,
    confirmLabel: 'Delete',
    tone: 'danger',
  });
  if (!ok) return;
  purging.value = true;
  try {
    const ids: number[] = [];
    const batch = 500;
    for (let off = 0; ; off += batch) {
      const page = await api.list(endpoint, { limit: batch, offset: off, ...extra });
      ids.push(...page.results.map((r) => Number((r as { id: number }).id)));
      if (page.results.length < batch || ids.length >= page.count) break;
    }
    for (let i = 0; i < ids.length; i += batch)
      await api.bulkRemove(endpoint, ids.slice(i, i + batch));
    offset.value = 0;
    await load();
  } catch (e) {
    error.value = String(e);
  } finally {
    purging.value = false;
  }
}
const purgeOlderThan = (days: number) =>
  purgeJournal(`older than ${days} days`, { created__lt: cutoffIso(days) });
const purgeAllJournal = () => purgeJournal('in total', {});
// Keycloak hierarchy: Server → Realms → Clients → Redirect URLs (same UX as Host → Containers)
const isKcServer = computed(() => resource.value?.table === 'plugin_keycloak_server');
const isKcRealm = computed(() => resource.value?.table === 'plugin_keycloak_realm');
const isKcClient = computed(() => resource.value?.table === 'plugin_keycloak_client');
// Tables that expose row selection + a bulk-operation toolbar (containers / hosts).
const opButtons = computed(() =>
  isContainer.value ? CONTAINER_OP_BTNS : isHost.value ? HOST_OP_BTNS : [],
);
const opNoun = computed(() => (isHost.value ? 'host' : 'container'));
const selectable = computed(() => (isContainer.value || isHost.value) && !!resource.value?.writable);
const apiUrl = computed(() => (resource.value ? location.origin + resource.value.endpoint : ''));
const copied = ref(false);

async function copyApi() {
  try {
    await navigator.clipboard.writeText(apiUrl.value);
  } catch {
    const t = document.createElement('textarea');
    t.value = apiUrl.value;
    document.body.appendChild(t);
    t.select();
    document.execCommand('copy');
    t.remove();
  }
  copied.value = true;
  setTimeout(() => (copied.value = false), 1200);
}
const rangeFrom = computed(() => (slot.value?.count ? offset.value + 1 : 0));
const rangeTo = computed(() => Math.min(offset.value + PAGE, slot.value?.count ?? 0));

async function load() {
  if (!resource.value) return;
  error.value = '';
  selectedIds.value = []; // a new page / search / table invalidates the selection
  if (isVm.value) void loadVmServers();
  try {
    await objects.load(resource.value.table, resource.value.endpoint, {
      limit: PAGE,
      offset: offset.value,
      ...(NEWEST_FIRST.test(resource.value.table) ? { ordering: '-id' } : {}),
      ...(search.value ? { q: search.value } : {}),
      ...filters.value, // active per-column filters (empty selections are removed)
    });
  } catch (e) {
    error.value = String(e);
  }
}

/** Apply / clear one column's filter, then reload from the first page. */
function setFilter(payload: { field: string; value: string }) {
  const next = { ...filters.value };
  if (payload.value) next[payload.field] = payload.value;
  else delete next[payload.field];
  filters.value = next;
}

/** Clear every active column filter and reload. */
function clearFilters() {
  if (!Object.keys(filters.value).length) return;
  filters.value = {};
}

/** Build the per-column filter options for the current resource (best-effort). */
async function loadFilterOptions() {
  filterOptions.value = {};
  const r = resource.value;
  if (!r?.model) return;
  try {
    const opts = await buildFilterOptions(r.model, r.endpoint);
    // friendlier labels than the raw stored value for the "source" (assigned_object_type)
    // and "severity" (kind) dropdowns.
    for (const field of ['assigned_object_type', 'kind']) {
      const values = opts[field];
      if (!values) continue;
      opts[field] = values.map((o) => ({ ...o, label: valueLabel(r.table, field, o.value) ?? o.label }));
    }
    filterOptions.value = opts;
  } catch {
    /* filters are optional sugar; ignore failures */
  }
}

watch(
  () => resource.value?.table,
  () => {
    search.value = '';
    loadFilterOptions();
  },
  { immediate: true },
);
// a table or filter change (UI, link or browser history) restarts from the first page
watch(
  () => `${resource.value?.table}?${JSON.stringify(ui.filters)}`,
  () => {
    offset.value = 0;
    load();
  },
  { immediate: true },
);

function go(delta: number) {
  offset.value = Math.max(0, offset.value + delta * PAGE);
  load();
}
async function del(id: number) {
  if (!resource.value) return;
  let confirmed = false; // set once a branch below has already asked its own tailored confirm
  const server = isVm.value ? vmServers.value[id] : undefined;
  if (server) {
    const row = slot.value?.items.find((r) => idOf(r) === id);
    const name = String(row?.name ?? `#${id}`);
    const { ok, checked: deleteVolumes } = await confirmDialogChecked({
      title: 'Delete on OpenStack',
      message: `Delete "${name}" on OpenStack (cloud "${server.cloud}")?\n\nThe server is destroyed, a Docker host registered on this VM is deleted too, and this cannot be undone.`,
      confirmLabel: 'Delete',
      tone: 'danger',
      checkbox: { label: 'Also delete its data volume(s)' },
    });
    if (!ok) return;
    confirmed = true;
    error.value = '';
    try {
      await api.del(`${OPENSTACK_SERVERS}${id}/`, { delete_volumes: deleteVolumes });
      reloadSoon();
    } catch (e) {
      error.value = errorText(e);
    }
    return;
  }
  // an SSH key still on VMs: deleting it here leaves it there (and an agent's comes back)
  const row = slot.value?.items.find((r) => idOf(r) === id) as
    (Obj & { name?: string; deployed_on?: number; origin?: string }) | undefined;
  if (resource.value.table === 'virtualization_ssh_key' && row?.deployed_on) {
    const ok = await confirmDialog({
      title: 'Delete SSH key',
      message:
        `Delete "${row.name}" from paashup? It stays on the ${row.deployed_on} VM(s) it is deployed on: remove it from them on its page first.` +
        (row.origin === 'agent'
          ? '\n\nFound by an agent, it is listed again at the next sync of its cloud.'
          : ''),
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok) return;
    confirmed = true;
  }
  if (isVolume.value) {
    const volRow = slot.value?.items.find((r) => idOf(r) === id);
    const ok = await confirmDialog({
      title: 'Delete volume',
      message: `Delete "${String(volRow?.name ?? volRow?.display ?? `#${id}`)}"?\n\nThe real OpenStack volume will be detached (if needed) and deleted — this cannot be undone.`,
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok) return;
    confirmed = true;
  }
  if (dockerUsedByNoun.value) {
    const row = slot.value?.items.find((r) => idOf(r) === id) as
      (Obj & { used_by?: unknown[] }) | undefined;
    const usedBy = row?.used_by ?? [];
    const noun = dockerUsedByNoun.value;
    const ok = await confirmDialog({
      title: `Delete ${noun}`,
      message:
        `Delete "${String(row?.display ?? `#${id}`)}"?\n\nThe real ${noun} is removed from the host — this cannot be undone.` +
        (usedBy.length
          ? `\n\nStill used by ${usedBy.length} container(s): deletion will fail until they're removed or recreated with another ${noun}.`
          : ''),
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok) return;
    confirmed = true;
  }
  if (!confirmed) {
    const row = slot.value?.items.find((r) => idOf(r) === id) as
      (Obj & { name?: string; display?: string }) | undefined;
    const ok = await confirmDialog({
      title: 'Delete',
      message: `Delete "${String(row?.name ?? row?.display ?? `#${id}`)}"? This cannot be undone.`,
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok) return;
  }
  error.value = '';
  try {
    await objects.remove(resource.value.table, id);
  } catch (e) {
    error.value = errorText(e);
  }
}
/** The deletion / creation finishes in the background: refresh the list while it does. */
/** A VM was created on a cloud: open its page, which follows it until it is built. */
function onVmCreated(vmId?: number | null) {
  formOpen.value = false;
  if (vmId != null && resource.value) {
    applyRoute(ui, { view: 'detail', table: resource.value.table, id: vmId });
  } else {
    reloadSoon();
  }
}
/** A volume backup/restore completed: just close its popup — the Backups/Journal
 *  sections on the volume's own detail page are where the result is visible. */
function onVolumeBackedUp() {
  backupSource.value = null;
}
function onVolumeRestored() {
  restoreSource.value = null;
}
/** A volume was created: open its page, visible right away without waiting for a resync. */
function onVolumeCreated(diskId?: number) {
  formOpen.value = false;
  if (diskId != null && resource.value) {
    applyRoute(ui, { view: 'detail', table: resource.value.table, id: diskId });
  } else {
    reloadSoon();
  }
}
function reloadSoon() {
  for (const ms of [1500, 6000, 15000, 40000]) {
    setTimeout(() => {
      if (isVm.value) {
        load();
        loadVmServers();
      } else if (isVolume.value) {
        load();
      }
    }, ms);
  }
}
function errorText(e: unknown): string {
  const d = (e as { detail?: { detail?: unknown } }).detail;
  return typeof d?.detail === 'string' ? d.detail : String(e);
}
/** Toggle one container row's selection. */
function toggleSel(payload: { id: number; checked: boolean }) {
  const set = new Set(selectedIds.value);
  if (payload.checked) set.add(payload.id);
  else set.delete(payload.id);
  selectedIds.value = [...set];
}
/** Select / clear all currently-listed container rows. */
function toggleAllSel(checked: boolean) {
  selectedIds.value =
    checked && slot.value ? slot.value.items.map((r) => (r as { id: number }).id) : [];
}
/** Apply an operation to the selected rows (one confirm, one PATCH each). */
async function bulkOp(op: string) {
  if (!resource.value || !selectedIds.value.length) return;
  const ids = [...selectedIds.value];
  const noun = `${opNoun.value}${ids.length === 1 ? '' : 's'}`;
  const msg =
    op === 'refresh'
      ? `Refresh ${ids.length} selected ${noun}? This clears their discovered resources.`
      : `Run "${op}" on ${ids.length} selected ${noun}?`;
  const ok = await confirmDialog({
    title: op === 'refresh' ? 'Refresh' : `Run "${op}"`,
    message: msg,
    confirmLabel: op === 'refresh' ? 'Refresh' : 'Run',
    tone: DANGEROUS_OPS.has(op) ? 'danger' : 'primary',
  });
  if (!ok) return;
  error.value = '';
  try {
    for (const id of ids) await objects.update(resource.value.table, id, { operation: op });
  } catch (e) {
    error.value = String(e);
  }
}
function add() {
  editing.value = null;
  formOpen.value = true;
}
function edit(row: Obj) {
  editing.value = row;
  formOpen.value = true;
}
const idOf = (row: Obj): number => (row as { id: number }).id;
/** Name link: containers and hosts open their read-only detail view. */
function openTo(row: Obj): Route | null {
  return resource.value &&
    (isContainer.value || isHost.value || DETAIL_TABLES.has(resource.value.table))
    ? { view: 'detail', table: resource.value.table, id: idOf(row) }
    : null;
}
/** Per-row extra link: the child list pre-filtered to this row (Keycloak hierarchy, IP range). */
function actionTo(row: Obj): Route | null {
  const id = String(idOf(row));
  if (isKcServer.value)
    return { view: 'list', table: 'plugin_keycloak_realm', filters: { server: id } };
  if (isKcRealm.value)
    return { view: 'list', table: 'plugin_keycloak_client', filters: { realm: id } };
  if (isKcClient.value)
    return { view: 'list', table: 'plugin_keycloak_redirect_url', filters: { client: id } };
  return null;
}
/** Per-row extra buttons for the rows with no link: IP ranges open their addresses,
 *  Docker volumes open the Backup or Restore popup. */
function onAction({ row, label }: { row: Obj; label: string }) {
  if (isDockerVolume.value) {
    if (label === 'Backup') backupSource.value = row;
    else if (label === 'Restore') restoreSource.value = row;
    return;
  }
  addrRange.value = row;
}
/** The extra row buttons for the current table (Keycloak hierarchy, IP range addresses,
 *  Docker volume Backup/Restore) — at most one table's set applies at a time. */
const rowActions = computed(() => {
  if (isKcServer.value) return [{ label: 'Realms', to: actionTo }];
  if (isKcRealm.value) return [{ label: 'Clients', to: actionTo }];
  if (isKcClient.value) return [{ label: 'Redirect URLs', to: actionTo }];
  if (resource.value?.table === 'ipam_iprange') return [{ label: 'IPs' }];
  if (isDockerVolume.value) return [{ label: 'Backup' }, { label: 'Restore' }];
  return [];
});
/** The "Used by" count's route: the containers list, filtered to just the dependent ones.
 *  An image is a direct FK on the container (`?image=<id>`); a volume isn't (the link is
 *  through the mount child table), so it's filtered by the specific container ids instead
 *  (`?id__in=1,2,3`), built from the row's own `used_by` brief list. */
function usedByTo(row: Obj): Route | null {
  const usedBy = (row as { used_by?: unknown[] }).used_by ?? [];
  if (!Array.isArray(usedBy) || !usedBy.length) return null;
  if (isDockerImage.value) {
    return {
      view: 'list',
      table: 'plugin_docker_container',
      filters: { image: String(idOf(row)) },
    };
  }
  const ids = usedBy
    .map((c) => (c as { id?: unknown }).id)
    .filter((id): id is number => typeof id === 'number')
    .map(String);
  return ids.length
    ? { view: 'list', table: 'plugin_docker_container', filters: { id__in: ids.join(',') } }
    : null;
}
</script>

<template>
  <div v-if="resource" class="list">
    <div class="crumb muted">{{ resource.section.toUpperCase() }} › {{ resource.label }}</div>
    <div class="head">
      <h2>{{ resource.label }}</h2>
      <span v-if="slot" class="total muted">{{ slot.count }} records</span>
      <button
        v-if="Object.keys(filters).length"
        class="btn btn-ghost clear-filters"
        title="Clear all column filters"
        @click="clearFilters"
      >
        ✕ Clear filters ({{ Object.keys(filters).length }})
      </button>
      <span class="spacer" />
      <template v-if="isJournal">
        <button
          v-for="d in PURGE_DAYS"
          :key="d"
          class="btn btn-ghost purge-btn"
          :disabled="purging"
          :title="`Delete every journal entry older than ${d} days`"
          @click="purgeOlderThan(d)"
        >
          Purge &gt; {{ d }}d
        </button>
        <button class="btn btn-danger purge-btn" :disabled="purging" @click="purgeAllJournal">
          Delete all
        </button>
      </template>
      <button v-if="resource.writable" class="btn btn-ok" @click="add">+ Add</button>
    </div>

    <div class="toolbar card">
      <input
        class="search"
        type="search"
        v-model="search"
        placeholder="Search…"
        @keyup.enter="((offset = 0), load())"
      />
      <button class="btn btn-ghost" @click="((offset = 0), load())">Search</button>
      <span v-if="slot?.loading" class="muted">loading…</span>
      <template v-if="isJournal">
        <label class="muted journal-label">From <input type="date" v-model="dateFrom" /></label>
        <label class="muted journal-label">To <input type="date" v-model="dateTo" /></label>
      </template>
      <template v-if="opButtons.length && resource.writable">
        <span class="sel-count muted">{{ selectedIds.length }} selected</span>
        <button
          v-for="b in opButtons"
          :key="b.op"
          class="btn op-btn"
          :class="b.cls"
          :disabled="!selectedIds.length"
          :title="
            selectedIds.length
              ? `Run ${b.label} on ${selectedIds.length} selected ${opNoun}(s)`
              : `Select one or more ${opNoun}s first`
          "
          @click="bulkOp(b.op)"
        >
          {{ b.label }}
        </button>
      </template>
      <span class="spacer" />
      <a
        class="api-pill"
        :href="apiUrl"
        target="_blank"
        rel="noopener"
        title="Open this endpoint's JSON"
      >
        {&nbsp;} API ↗
      </a>
      <button class="btn btn-ghost copy" :title="apiUrl" @click="copyApi">
        {{ copied ? '✓ Copied' : 'Copy URL' }}
      </button>
    </div>

    <p v-if="error" class="error">{{ error }}</p>

    <div class="card table-wrap">
      <ObjectTable
        v-if="slot"
        :items="slot.items"
        :table="resource.table"
        :preferred="PREFERRED_COLUMNS[resource.table]"
        :hidden="HIDDEN_COLUMNS[resource.table]"
        :editable="resource.writable"
        :extra-actions="rowActions"
        :selectable="selectable"
        :selected="selectedIds"
        :filters="filters"
        :filter-options="tableFilterOptions"
        :expandable="EXPANDABLE_COLUMNS[resource.table]"
        :link-to="openTo"
        :used-by-to="usedByTo"
        @delete="del"
        @edit="edit"
        @action="onAction"
        @toggle="toggleSel"
        @toggle-all="toggleAllSel"
        @filter="setFilter"
      />
    </div>

    <div v-if="slot" class="pager">
      <button class="btn btn-ghost" :disabled="offset === 0" @click="go(-1)">‹ Prev</button>
      <span class="muted">{{ rangeFrom }}–{{ rangeTo }} of {{ slot.count }}</span>
      <button class="btn btn-ghost" :disabled="rangeTo >= slot.count" @click="go(1)">Next ›</button>
    </div>

    <AddVmForm
      v-if="formOpen && resource.model && isVm && !editing"
      :model="resource.model"
      :endpoint="resource.endpoint"
      @saved="onVmCreated"
      @cancel="formOpen = false"
    />
    <AddVolumeForm
      v-else-if="formOpen && resource.model && isVolume && !editing"
      :model="resource.model"
      :endpoint="resource.endpoint"
      @saved="onVolumeCreated"
      @cancel="formOpen = false"
    />
    <ObjectForm
      v-else-if="formOpen && resource.model"
      :model="resource.model"
      :endpoint="resource.endpoint"
      :object="editing"
      @saved="formOpen = false"
      @cancel="formOpen = false"
    />

    <IpRangeAddresses v-if="addrRange" :range="addrRange" @close="addrRange = null" />
    <BackupVolumeForm
      v-if="backupSource"
      :source="backupSource"
      @cancel="backupSource = null"
      @saved="onVolumeBackedUp"
    />
    <RestoreVolumeForm
      v-if="restoreSource"
      :target="restoreSource"
      @cancel="restoreSource = null"
      @saved="onVolumeRestored"
    />
  </div>
</template>

<style scoped>
.crumb {
  font-size: 0.78rem;
  margin-bottom: 4px;
}
.head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 14px;
}
.head h2 {
  margin: 0;
  font-size: 1.4rem;
}
.spacer {
  flex: 1;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  padding: 10px 12px;
  margin-bottom: 14px;
}
.search {
  flex: 1;
  max-width: 360px;
}
.sel-count {
  font-size: 0.82rem;
  white-space: nowrap;
}
.journal-label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.82rem;
  white-space: nowrap;
}
.purge-btn {
  font-size: 0.8rem;
  white-space: nowrap;
}
.clear-filters {
  font-size: 0.78rem;
  padding: 4px 10px;
}
.api-pill {
  font-family: ui-monospace, monospace;
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--primary-d);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 6px 10px;
  white-space: nowrap;
}
.api-pill:hover {
  background: var(--surface-2);
  border-color: var(--secondary);
}
.copy {
  white-space: nowrap;
}
.table-wrap {
  overflow-x: auto;
}
.pager {
  display: flex;
  align-items: center;
  gap: 14px;
  justify-content: flex-end;
  margin-top: 12px;
}
.error {
  color: var(--danger);
}
</style>
