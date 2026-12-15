<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue';
import { useUiStore } from '../stores/ui.js';
import { useConnectionStore } from '../stores/connection.js';
import type { Route } from '../router.js';
import RouteLink from '../components/RouteLink.vue';
import type { Resource } from '../api/resources.js';
import { api, type Obj } from '../api/client.js';
import { scalarText } from './containerDetail.js';
import { maskSecret, pillFor } from '../format.js';
import StatusPill from '../components/StatusPill.vue';
import TagChips from '../components/TagChips.vue';
import ObjectTable from '../components/ObjectTable.vue';
import ObjectForm from '../components/ObjectForm.vue';
import { confirmDialog } from '../composables/confirm.js';
import { briefTarget } from './objectDetail.js';
import { PREFERRED_COLUMNS, HIDDEN_COLUMNS, EXPANDABLE_COLUMNS } from '../listColumns.js';
import type { FilterOptions } from '../api/columnFilters.js';
import { valueLabel } from '../format.js';
import BackupVolumeForm from '../components/BackupVolumeForm.vue';
import RestoreVolumeForm from '../components/RestoreVolumeForm.vue';

const VOLUME_TABLE = 'plugin_docker_volume';

// The host's sub-resources, shown one categorised section each. Containers come first
// (the primary thing operators look at), then images/volumes/networks; registries lead.
const CATEGORIES = [
  { table: 'plugin_docker_registry', title: 'Registries', empty: 'No registries' },
  { table: 'plugin_docker_container', title: 'Containers', empty: 'No containers' },
  { table: 'plugin_docker_image', title: 'Images', empty: 'No images' },
  { table: 'plugin_docker_volume', title: 'Volumes', empty: 'No volumes' },
  { table: 'plugin_docker_network', title: 'Networks', empty: 'No networks' },
] as const;
const CONTAINER_TABLE = 'plugin_docker_container';

// Container lifecycle ops — PATCH each selected container's `operation` (the agent acts).
const CONTAINER_OP_BTNS = [
  { op: 'start', label: 'Start', cls: 'op-start' },
  { op: 'restart', label: 'Restart', cls: 'op-restart' },
  { op: 'recreate', label: 'Recreate', cls: 'op-recreate' },
  { op: 'stop', label: 'Stop', cls: 'op-stop' },
  { op: 'kill', label: 'Kill', cls: 'op-kill' },
] as const;

const ui = useUiStore();
const connection = useConnectionStore();
const resource = computed(() => ui.selected); // the host resource

const JOURNAL_TABLE = 'extras_journalentry';
const HOST_OBJECT_TYPE = 'plugins.dockerhost';

const host = ref<Obj | null>(null);
const items = ref<Record<string, Obj[]>>({});
// Last time the live feed touched a row, keyed "table:id" — lets a category reload
// in flight at that moment avoid overwriting it with its own, now-stale snapshot.
const touchedAt = new Map<string, number>();
const idOfRow = (o: Obj): unknown => (o as { id?: unknown }).id;
const hostIdOf = (data: Record<string, unknown>): unknown => {
  const h = data.host;
  return h && typeof h === 'object' ? (h as { id?: unknown }).id : h;
};
const journal = ref<Obj[]>([]);
const journalFilters = ref<Record<string, string>>({});
const journalFilterOptions = ref<FilterOptions>({});
const selected = ref<number[]>([]); // checked container rows
const loading = ref(false);
const error = ref('');

// ---- tabs: Resources (containers/images/volumes/…) / Journal ----------------------------
// Split out so the journal (easy to want right away on a host with a lot of resources) is
// one click away instead of scrolled past every category section.
type Tab = 'resources' | 'journal';
const TABS: { id: Tab; label: string }[] = [
  { id: 'resources', label: 'Resources' },
  { id: 'journal', label: 'Journal' },
];
const tab = ref<Tab>('resources');
watch(() => ui.detailId, () => (tab.value = 'resources')); // another host: fresh start

// edit/create modal
const form = ref<{ resource: Resource; object: Obj | null; defaults: Obj | null } | null>(null);
const backupSource = ref<Obj | null>(null); // volume row being backed up
const restoreSource = ref<Obj | null>(null); // volume row being restored into

const get = (k: string): unknown => (host.value as Record<string, unknown> | null)?.[k];
const title = computed(() => scalarText(get('display') ?? get('name')));
const HEADER_FIELDS = [
  ['endpoint', 'Endpoint'],
  ['state', 'State'],
  ['operation', 'Operation'],
  ['agent_version', 'Agent version'],
  ['docker_api_version', 'Docker API'],
  ['netbox_base_url', 'paashup URL'],
] as const;
const scalars = computed(() =>
  HEADER_FIELDS.map(([k, label]) => ({
    label,
    value: maskSecret(k, get(k)) ?? scalarText(get(k)),
    pill: pillFor('plugin_docker_host', k, get(k)),
  })),
);
/** The machine the engine runs on, linked to its detail page when it has one. */
const machine = computed(() => {
  const v = get('virtual_machine') ?? get('device');
  if (!v) return null;
  const t = briefTarget(v, ui.resources);
  return {
    label: get('virtual_machine') ? 'Virtual machine' : 'Device',
    text: scalarText(v),
    to: t ? ({ view: 'detail', table: t.table, id: t.id } as Route) : null,
  };
});

/** Resolve each category to its catalogued Resource (endpoint/model/writable). */
const cats = computed(() =>
  CATEGORIES.map((c) => ({ ...c, resource: ui.resources.find((r) => r.table === c.table) })).filter(
    (c): c is typeof c & { resource: Resource } => !!c.resource,
  ),
);
const containerResource = computed(() => ui.resources.find((r) => r.table === CONTAINER_TABLE));
const journalResource = computed(() => ui.resources.find((r) => r.table === JOURNAL_TABLE));

async function loadCategory(r: Resource): Promise<void> {
  const hostId = ui.detailId;
  if (hostId == null) return;
  const requestedAt = Date.now();
  const page = await api.list(r.endpoint, { host: String(hostId), limit: 200 });
  // A row touched by the live feed after this request went out is more current than
  // this GET — keep the live version (or drop it if live-deleted since).
  const current = new Map((items.value[r.table] ?? []).map((o) => [idOfRow(o), o]));
  const results = page.results
    .map((row) => {
      const id = idOfRow(row);
      const t = touchedAt.get(`${r.table}:${String(id)}`);
      if (t === undefined || t < requestedAt) return row;
      return current.has(id) ? current.get(id)! : null;
    })
    .filter((row): row is Obj => row !== null);
  items.value = { ...items.value, [r.table]: results };
}

/** This host's own journal (TLS pin failures, refreshes…) — the same trail that would
 *  otherwise only be findable through the global Logs page, filtered by eye. */
async function loadJournal(): Promise<void> {
  const r = journalResource.value;
  const hostId = ui.detailId;
  if (!r || hostId == null) return;
  const page = await api.list(r.endpoint, {
    assigned_object_type: HOST_OBJECT_TYPE,
    assigned_object_id: String(hostId),
    ordering: '-id',
    limit: 50,
    ...journalFilters.value,
  });
  journal.value = page.results;
}

const kindValue = (v: unknown): string =>
  v && typeof v === 'object' ? String((v as { value?: unknown }).value ?? '') : String(v ?? '');

/**
 * This host's journal filter options, from a wider unfiltered scan (capped) — so picking a
 * severity doesn't also shrink what the object dropdown can offer, and vice versa. The
 * object filter is genuinely useful here even though every entry is this one host: a
 * renamed host's older entries keep their name snapshot (see assigned_object_name), so it
 * also doubles as a quick way to tell entries from before/after a rename apart.
 */
async function loadJournalFilterOptions(): Promise<void> {
  const r = journalResource.value;
  const hostId = ui.detailId;
  if (!r || hostId == null) return;
  const page = await api.list(r.endpoint, {
    assigned_object_type: HOST_OBJECT_TYPE,
    assigned_object_id: String(hostId),
    limit: 500,
  });
  const kinds = new Map<string, string>();
  const names = new Map<string, string>();
  for (const row of page.results) {
    const k = kindValue((row as Obj).kind);
    if (k) kinds.set(k, valueLabel(JOURNAL_TABLE, 'kind', k) ?? k);
    const n = (row as Obj).assigned_object_name;
    if (typeof n === 'string' && n) names.set(n, n);
  }
  journalFilterOptions.value = {
    kind: [...kinds].map(([value, label]) => ({ value, label })),
    assigned_object_name: [...names].map(([value, label]) => ({ value, label })),
  };
}

function setJournalFilter(payload: { field: string; value: string }): void {
  const next = { ...journalFilters.value };
  if (payload.value) next[payload.field] = payload.value;
  else delete next[payload.field];
  journalFilters.value = next;
  void loadJournal();
}

async function load(): Promise<void> {
  const r = resource.value;
  const id = ui.detailId;
  if (!r || id == null) return;
  loading.value = true;
  error.value = '';
  selected.value = [];
  try {
    host.value = await api.retrieve<Obj>(r.endpoint, id);
    journalFilters.value = {};
    await Promise.all([
      ...cats.value.map((c) => loadCategory(c.resource)),
      loadJournal(),
      loadJournalFilterOptions(),
    ]);
  } catch (e) {
    error.value = String(e);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

watch(
  () => connection.log[0],
  (e) => {
    if (!e) return;
    if (e.table === resource.value?.table) {
      // A new journal entry on the host (e.g. a failed CA pin) is announced as a host
      // "updated" event, not a journalentry one — the entry itself has no id to match on
      // the host's own row, so reload the journal section whenever the host changes.
      if (e.event === 'updated' && e.id === ui.detailId && e.data && host.value) {
        host.value = { ...host.value, ...e.data } as Obj;
        void loadJournal();
        void loadJournalFilterOptions();
      }
      return;
    }
    const list = items.value[e.table];
    if (!list) return;
    const idx = list.findIndex((o) => idOfRow(o) === e.id);
    let next = list;
    if (e.event === 'deleted') {
      if (idx >= 0) next = list.filter((_, i) => i !== idx);
      if (e.id !== undefined) touchedAt.set(`${e.table}:${String(e.id)}`, Date.now());
    } else if (e.data && hostIdOf(e.data) === ui.detailId) {
      // Appended, not prepended: matches the backend's oldest-first order, so a new
      // row lands at the bottom right away instead of jumping there after a reload.
      next =
        idx >= 0 ? list.map((o, i) => (i === idx ? (e.data as Obj) : o)) : [...list, e.data as Obj];
      touchedAt.set(`${e.table}:${String(e.id)}`, Date.now());
    }
    if (next !== list) items.value = { ...items.value, [e.table]: next };
  },
);
watch(() => ui.detailId, load); // re-fetch if another host is opened

const backTo = computed<Route | null>(() =>
  resource.value ? { view: 'list', table: resource.value.table } : null,
);

function add(r: Resource) {
  form.value = { resource: r, object: null, defaults: { host: ui.detailId } };
}
function edit(r: Resource, row: Obj) {
  form.value = { resource: r, object: row, defaults: null };
}
async function del(r: Resource, id: number) {
  const ok = await confirmDialog({
    title: 'Delete',
    message: 'Delete this item?',
    confirmLabel: 'Delete',
    tone: 'danger',
  });
  if (!ok) return;
  try {
    await api.remove(r.endpoint, id);
    await loadCategory(r);
  } catch (e) {
    error.value = String(e);
  }
}
async function onSaved() {
  const r = form.value?.resource;
  form.value = null;
  if (r) await loadCategory(r);
}

/** Name link in the Containers section → the read-only container detail. */
function containerTo(row: Obj): Route | null {
  return containerResource.value
    ? { view: 'detail', table: containerResource.value.table, id: (row as { id: number }).id }
    : null;
}
function volumeTo(row: Obj): Route | null {
  return { view: 'detail', table: VOLUME_TABLE, id: (row as { id: number }).id };
}
/** The "Used by" count's route in the Images/Volumes sections — same filtering as the
 *  top-level lists (see ResourceListView's `usedByTo`). */
function usedByTo(categoryTable: string, row: Obj): Route | null {
  const usedBy = (row as { used_by?: unknown[] }).used_by ?? [];
  if (!Array.isArray(usedBy) || !usedBy.length) return null;
  if (categoryTable === 'plugin_docker_image') {
    return {
      view: 'list',
      table: CONTAINER_TABLE,
      filters: { image: String((row as { id: number }).id) },
    };
  }
  const ids = usedBy
    .map((c) => (c as { id?: unknown }).id)
    .filter((id): id is number => typeof id === 'number')
    .map(String);
  return ids.length ? { view: 'list', table: CONTAINER_TABLE, filters: { id__in: ids.join(',') } } : null;
}
function onVolumeAction({ row, label }: { row: Obj; label: string }) {
  if (label === 'Backup') backupSource.value = row;
  else if (label === 'Restore') restoreSource.value = row;
}

// ---- container selection + bulk ops ----
function toggleSel(p: { id: number; checked: boolean }) {
  const set = new Set(selected.value);
  if (p.checked) set.add(p.id);
  else set.delete(p.id);
  selected.value = [...set];
}
function toggleAllSel(checked: boolean) {
  selected.value = checked
    ? (items.value[CONTAINER_TABLE] ?? []).map((r) => (r as Obj & { id: number }).id)
    : [];
}
async function bulkOp(op: string) {
  const r = containerResource.value;
  if (!r || !selected.value.length) return;
  const ids = [...selected.value];
  const ok = await confirmDialog({
    title: `Run "${op}"`,
    message: `Run "${op}" on ${ids.length} selected container${ids.length === 1 ? '' : 's'}?`,
    confirmLabel: 'Run',
    tone: ['stop', 'kill', 'recreate'].includes(op) ? 'danger' : 'primary',
  });
  if (!ok) return;
  error.value = '';
  try {
    for (const id of ids) await api.update(r.endpoint, id, { operation: op });
    await loadCategory(r);
  } catch (e) {
    error.value = String(e);
  }
}
</script>

<template>
  <div v-if="resource" class="detail">
    <div class="crumb muted">
      {{ resource.section.toUpperCase() }} › {{ resource.label }} › detail
    </div>
    <div class="head">
      <RouteLink v-if="backTo" class="btn btn-ghost" :to="backTo" back>‹ Back</RouteLink>
      <h2>{{ title || 'Host' }}</h2>
    </div>

    <p v-if="error" class="error">{{ error }}</p>
    <p v-if="loading" class="muted">Loading…</p>

    <template v-if="host && !loading">
      <!-- host properties -->
      <section class="card props">
        <div v-for="s in scalars" :key="s.label" class="prop">
          <span class="k">{{ s.label }}</span>
          <span class="v">
            <StatusPill v-if="s.pill" v-bind="s.pill" />
            <template v-else>{{ s.value }}</template>
          </span>
        </div>
        <div v-if="machine" class="prop">
          <span class="k">{{ machine.label }}</span>
          <span class="v">
            <RouteLink v-if="machine.to" class="vmlink" :to="machine.to">{{
              machine.text
            }}</RouteLink>
            <template v-else>{{ machine.text }}</template>
          </span>
        </div>
        <div class="prop">
          <span class="k">Tags</span>
          <span class="v"><TagChips :tags="get('tags') as any" /></span>
        </div>
      </section>

      <nav class="tabs" role="tablist">
        <button
          v-for="t in TABS"
          :key="t.id"
          role="tab"
          class="tab"
          :class="{ active: tab === t.id }"
          :aria-selected="tab === t.id"
          @click="tab = t.id"
        >
          {{ t.label }}
        </button>
      </nav>

      <!-- one section per attached category -->
      <template v-if="tab === 'resources'">
        <section v-for="c in cats" :key="c.table" class="cat card">
          <div class="cat-head">
            <h3>
              {{ c.title }}
              <span class="n">{{ (items[c.table] ?? []).length }}</span>
            </h3>
            <!-- container lifecycle actions act on the checked rows -->
            <template v-if="c.table === CONTAINER_TABLE && c.resource.writable">
              <span class="sel-count muted">{{ selected.length }} selected</span>
              <button
                v-for="b in CONTAINER_OP_BTNS"
                :key="b.op"
                class="btn op-btn"
                :class="b.cls"
                :disabled="!selected.length"
                @click="bulkOp(b.op)"
              >
                {{ b.label }}
              </button>
            </template>
            <span class="spacer" />
            <button
              v-if="c.resource.writable"
              class="btn btn-ok add"
              :title="`Add ${c.title.replace(/s$/, '')}`"
              @click="add(c.resource)"
            >
              +
            </button>
          </div>
          <p v-if="!(items[c.table] ?? []).length" class="muted empty">{{ c.empty }}</p>
          <div v-else class="table-wrap">
            <ObjectTable
              :items="items[c.table] ?? []"
              :table="c.table"
              :editable="c.resource.writable"
              :preferred="PREFERRED_COLUMNS[c.table]"
              :hidden="HIDDEN_COLUMNS[c.table]"
              :link-to="
                c.table === CONTAINER_TABLE ? containerTo : c.table === VOLUME_TABLE ? volumeTo : undefined
              "
              :used-by-to="(row) => usedByTo(c.table, row)"
              :selectable="c.table === CONTAINER_TABLE"
              :selected="selected"
              :extra-actions="c.table === VOLUME_TABLE ? [{ label: 'Backup' }, { label: 'Restore' }] : []"
              @edit="(row) => edit(c.resource, row)"
              @delete="(id) => del(c.resource, id)"
              @action="onVolumeAction"
              @toggle="toggleSel"
              @toggle-all="toggleAllSel"
            />
          </div>
        </section>
      </template>

      <!-- the host's own journal: TLS pin failures, refreshes… — its own tab so it's one
           click away instead of scrolled past every category section above. -->
      <section v-if="tab === 'journal'" class="cat card">
        <div class="cat-head">
          <h3>
            Journal
            <span class="n">{{ journal.length }}</span>
          </h3>
        </div>
        <p v-if="!journal.length" class="muted empty">No journal entries</p>
        <div v-else class="table-wrap">
          <ObjectTable
            :items="journal"
            :table="JOURNAL_TABLE"
            :preferred="PREFERRED_COLUMNS[JOURNAL_TABLE]"
            :hidden="HIDDEN_COLUMNS[JOURNAL_TABLE]"
            :expandable="EXPANDABLE_COLUMNS[JOURNAL_TABLE]"
            :filters="journalFilters"
            :filter-options="journalFilterOptions"
            @filter="setJournalFilter"
          />
        </div>
      </section>
    </template>

    <ObjectForm
      v-if="form && form.resource.model"
      :model="form.resource.model"
      :endpoint="form.resource.endpoint"
      :object="form.object"
      :defaults="form.defaults"
      @saved="onSaved"
      @cancel="form = null"
    />
    <BackupVolumeForm
      v-if="backupSource"
      :source="backupSource"
      @cancel="backupSource = null"
      @saved="backupSource = null"
    />
    <RestoreVolumeForm
      v-if="restoreSource"
      :target="restoreSource"
      @cancel="restoreSource = null"
      @saved="restoreSource = null"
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
  gap: 12px;
  margin-bottom: 14px;
}
.head h2 {
  margin: 0;
  font-size: 1.4rem;
}
.error {
  color: var(--danger);
}
.vmlink {
  color: var(--primary);
  font-weight: 600;
  text-decoration: underline;
}
.tabs {
  display: flex;
  gap: 2px;
  border-bottom: 1px solid var(--border);
  margin-bottom: 14px;
}
.tab {
  padding: 8px 14px;
  border: none;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  background: none;
  color: var(--muted);
  font: inherit;
  cursor: pointer;
}
.tab:hover {
  color: var(--text);
}
.tab.active {
  color: var(--primary-d);
  border-bottom-color: var(--primary);
  font-weight: 600;
}
.props {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px 24px;
  padding: 16px 18px;
  margin-bottom: 14px;
}
.prop {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.k {
  font-size: 0.72rem;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: var(--muted);
}
.v {
  overflow-wrap: anywhere;
}
.cat {
  padding: 14px 16px;
  margin-bottom: 14px;
}
.cat-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
}
.cat-head h3 {
  margin: 0;
  font-size: 1.05rem;
}
.cat-head .n {
  display: inline-block;
  margin-left: 6px;
  font-size: 0.8rem;
  color: var(--muted);
}
.spacer {
  flex: 1;
}
.add {
  font-weight: 700;
  padding: 4px 12px;
}
.sel-count {
  font-size: 0.8rem;
  white-space: nowrap;
}
.empty {
  margin: 4px 0 0;
}
.table-wrap {
  overflow-x: auto;
}
/* container op buttons — colour-coded by intent */
.op-btn {
  padding: 5px 10px;
  font-size: 0.82rem;
  color: #fff;
}
.op-start {
  background: var(--ok);
  border-color: var(--ok);
}
.op-restart {
  background: var(--warn);
  border-color: var(--warn);
}
.op-recreate {
  background: var(--primary);
  border-color: var(--primary);
}
.op-stop {
  background: var(--danger);
  border-color: var(--danger);
}
.op-kill {
  background: var(--danger-deep);
  border-color: var(--danger-deep);
}
</style>
