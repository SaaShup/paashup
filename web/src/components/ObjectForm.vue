<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue';
import { api, ApiError, type Obj } from '../api/client.js';
import { currentUsername } from '../auth/oidc.js';
import { formLabel, isSecretField, fkOptionLabel } from '../format.js';
import { parseVariables } from '../initScript.js';
import { useUiStore } from '../stores/ui.js';
import { formFields, modelEndpoints, getSchemaDoc, type FieldDef } from '../api/schema.js';
import {
  CONTAINER_LIMIT_PRESETS,
  VOLUME_LIMIT_PRESETS,
  type LimitPreset,
} from '../views/containerDetail.js';
import {
  SUBNET_PRESETS,
  isValidSubnet,
  subnetFamily,
  type SubnetPreset,
} from '../views/networkDetail.js';
import { BASE } from '../base.js';
import { agentErrorMessage } from '../agentError.js';
import { loadAvailableBackups, backupLabel, type BackupRow } from '../volumeBackups.js';

const props = defineProps<{
  model: string;
  endpoint: string;
  object?: Obj | null;
  /** Create-mode initial field values (e.g. { host: 14 } when adding from a host page). */
  defaults?: Obj | null;
}>();
const emit = defineEmits<{
  (e: 'saved', created?: Obj): void;
  (e: 'cancel'): void;
}>();

const ui = useUiStore();
// the table of the model being edited: tells which unit a field is in (memory → MB)
const table = computed(() => ui.resources.find((r) => r.model === props.model)?.table);
const fields = ref<FieldDef[]>([]);
const values = ref<Record<string, any>>({});
const options = ref<Record<string, { id: number; display: string }[]>>({});
const errors = ref<Record<string, unknown>>({});
const general = ref('');
const busy = ref(false);
const isEdit = !!props.object;

// Creating a Docker volume: offer an extra, optional "restore a backup into it right away" field.
const isDockerVolumeCreate = computed(() => !isEdit && table.value === 'plugin_docker_volume');
const backups = ref<BackupRow[]>([]);
const backupsLoading = ref(true);
const backupId = ref<number | null>(null);
onMounted(async () => {
  if (!isDockerVolumeCreate.value) return;
  const endpoint = ui.resources.find((r) => r.table === 'plugin_docker_volume_backup')?.endpoint;
  try {
    if (endpoint) backups.value = await loadAvailableBackups(endpoint);
  } finally {
    backupsLoading.value = false;
  }
});

// An init script: the variables found in its text as it is typed, and which of them must be
// shown first in the VM creation form.
const isScript = props.model === 'InitScript';
const scriptVars = computed(() =>
  isScript ? parseVariables(String(values.value.content ?? '')) : [],
);
const featured = ref<string[]>(
  Array.isArray((props.object as { featured_variables?: unknown } | null)?.featured_variables)
    ? [...((props.object as { featured_variables: string[] }).featured_variables ?? [])]
    : [],
);
const secret = ref<string[]>(
  Array.isArray((props.object as { secret_variables?: unknown } | null)?.secret_variables)
    ? [...((props.object as { secret_variables: string[] }).secret_variables ?? [])]
    : [],
);
// Resource-limit fields (container memory_limit/cpu_limit): a select of common presets
// (incl. "Unlimited") plus a "Custom…" option that reveals a free-entry number input.
const CUSTOM = '__custom__';
const limitPreset = ref<Record<string, string>>({});
function limitPresets(f: FieldDef): LimitPreset[] | undefined {
  if (table.value === 'plugin_docker_container') return CONTAINER_LIMIT_PRESETS[f.name];
  if (table.value === 'plugin_docker_volume') return VOLUME_LIMIT_PRESETS[f.name];
  return undefined;
}
function presetValueOf(f: FieldDef): string {
  const list = limitPresets(f) ?? [];
  const v = values.value[f.name];
  const n = v === '' || v === null || v === undefined ? NaN : Number(v);
  return list.some((p) => p.value === n) ? String(n) : CUSTOM;
}
function initLimit(f: FieldDef) {
  if (
    values.value[f.name] === '' ||
    values.value[f.name] === null ||
    values.value[f.name] === undefined
  ) {
    values.value[f.name] = 0; // default to "Unlimited" rather than leaving the field blank
  }
  limitPreset.value[f.name] = presetValueOf(f);
}
function onPresetChange(f: FieldDef, raw: string) {
  limitPreset.value[f.name] = raw;
  if (raw !== CUSTOM) values.value[f.name] = Number(raw);
}
function customDisplay(f: FieldDef): string {
  const v = values.value[f.name];
  return v === '' || v === null || v === undefined ? '' : String(v);
}
function onCustomInput(f: FieldDef, raw: string) {
  values.value[f.name] = raw.trim() === '' ? '' : Number(raw);
}
function customHint(f: FieldDef): string {
  if (f.name === 'memory_limit') return 'In bytes — 0 or at least 6291456 (6 MiB).';
  if (f.name === 'max_size') return 'In MiB — 0 for unlimited, or a whole number of MiB.';
  return 'In CPU cores — 0 or a positive number (fractions allowed, e.g. 0.3).';
}

/**
 * A network's `subnet`: a select of popular private ranges (filtered to those not already
 * used by another network on the same host) plus "Other (IPv4)…" / "Other (IPv6)…", which
 * reveal a free-entry text input shaped (placeholder, validation) to the chosen family —
 * Docker itself doesn't care about the format beyond "a valid CIDR", so this is purely a
 * form-side convenience/guardrail, not a server-enforced rule.
 */
const CUSTOM_V4 = '__custom_v4__';
const CUSTOM_V6 = '__custom_v6__';
const subnetMode = ref<Record<string, string>>({});
function isSubnetField(f: FieldDef): boolean {
  return table.value === 'plugin_docker_network' && f.name === 'subnet';
}
// `host`/`none` networks share the host's stack or have none at all — Docker never
// assigns them an IPAM subnet, so asking for one is meaningless.
const NO_SUBNET_DRIVERS = new Set(['host', 'none']);
function shouldShowField(f: FieldDef): boolean {
  return !isSubnetField(f) || !NO_SUBNET_DRIVERS.has(String(values.value.driver ?? ''));
}
function initSubnetMode(f: FieldDef) {
  const v = String(values.value[f.name] ?? '').trim();
  if (!v) {
    subnetMode.value[f.name] = '';
  } else if (SUBNET_PRESETS.some((p) => p.value === v)) {
    subnetMode.value[f.name] = v;
  } else {
    subnetMode.value[f.name] = subnetFamily(v) === 6 ? CUSTOM_V6 : CUSTOM_V4;
  }
}
function onSubnetModeChange(f: FieldDef, raw: string) {
  subnetMode.value[f.name] = raw;
  if (raw === CUSTOM_V4 || raw === CUSTOM_V6) {
    const fam = raw === CUSTOM_V6 ? 6 : 4;
    if (subnetFamily(String(values.value[f.name] ?? '')) !== fam) values.value[f.name] = '';
  } else {
    values.value[f.name] = raw; // '' ("let Docker choose") or a preset CIDR
  }
}
function subnetCustomDisplay(f: FieldDef): string {
  return String(values.value[f.name] ?? '');
}
function onSubnetCustomInput(f: FieldDef, raw: string) {
  values.value[f.name] = raw;
}
/** This host's networks' subnets, excluding this one — both to grey out used presets and
 *  to catch a free-typed duplicate before it round-trips just to bounce off Docker. */
const siblingNetworkSubnets = ref<string[]>([]);
async function loadSiblingNetworkSubnets(): Promise<void> {
  if (table.value !== 'plugin_docker_network') return;
  const host = values.value.host;
  if (host === '' || host === null || host === undefined) {
    siblingNetworkSubnets.value = [];
    return;
  }
  const selfId = isEdit ? (props.object as { id?: number } | null)?.id : undefined;
  const page = await api.list(props.endpoint, { host_id: String(host), limit: 500 });
  siblingNetworkSubnets.value = page.results
    .filter((o) => (o as { id?: number }).id !== selfId)
    .map((o) => String((o as { subnet?: unknown }).subnet ?? '').trim())
    .filter(Boolean);
}
function availableSubnetPresets(): SubnetPreset[] {
  return SUBNET_PRESETS.filter((p) => !siblingNetworkSubnets.value.includes(p.value));
}
function subnetFormatError(f: FieldDef): string | null {
  if (!isSubnetField(f)) return null;
  const mode = subnetMode.value[f.name];
  if (mode !== CUSTOM_V4 && mode !== CUSTOM_V6) return null; // a preset is always valid
  const v = String(values.value[f.name] ?? '').trim();
  if (!v) return null;
  const fam = mode === CUSTOM_V6 ? 6 : 4;
  if (!isValidSubnet(v) || subnetFamily(v) !== fam) {
    return `Must be a valid IPv${fam} network address (CIDR) with no host bits set, e.g. ${fam === 6 ? 'fd00:1::/64' : '172.30.0.0/16'} — not ${fam === 6 ? 'fd00:1::1/64' : '172.30.0.1/16'}.`;
  }
  return null;
}
function liveSubnetFormatError(f: FieldDef): string | null {
  return subnetFormatError(f);
}
function subnetDuplicateError(f: FieldDef): string | null {
  if (!isSubnetField(f)) return null;
  const v = String(values.value[f.name] ?? '').trim();
  return v && siblingNetworkSubnets.value.includes(v)
    ? 'This subnet is already used by another network on this host.'
    : null;
}
function liveSubnetDuplicateError(f: FieldDef): string | null {
  return subnetDuplicateError(f);
}
/**
 * Mirrors the agent's own `resourceLimits()` check (mapping.js) so a bad value is caught
 * here instead of silently failing the (fire-and-forget) webhook later: memory_limit must
 * be a whole number of bytes (0, or ≥ 6 MiB — Docker/cgroups don't do fractional bytes),
 * cpu_limit any non-negative number of cores (fractions allowed).
 */
function limitError(f: FieldDef, v: unknown): string | null {
  if (!limitPresets(f) || v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 'Must be 0 or a positive number.';
  if (f.name === 'memory_limit' && n !== 0 && (!Number.isInteger(n) || n < 6291456)) {
    return 'Must be 0 (unlimited) or a whole number of bytes, at least 6291456 (6 MiB).';
  }
  if (f.name === 'max_size' && !Number.isInteger(n)) {
    return 'Must be 0 (unlimited) or a whole number of MiB.';
  }
  return null;
}
/**
 * Live version of the same check, read straight from the current (reactive) value —
 * shown as the user types, not only after they click Save. The HTML `min`/`step` on the
 * input are cosmetic only (the form submits via `@submit.prevent`, so the browser never
 * runs its own constraint validation); this is the actual, authoritative check.
 */
function liveLimitError(f: FieldDef): string | null {
  return limitError(f, values.value[f.name]);
}

/**
 * A Volume's size can only grow on OpenStack: shrinking it here would silently be reverted a
 * moment later once the plugin's hook notices (see its 'updated' hook on
 * virtualization_virtual_disk) — checked here first so nothing is even sent.
 */
function sizeShrinkError(f: FieldDef, v: unknown): string | null {
  if (table.value !== 'virtualization_virtual_disk' || f.name !== 'size' || !isEdit) return null;
  const current = Number((props.object as { size?: number } | null)?.size);
  const next = Number(v);
  if (!Number.isFinite(current) || !Number.isFinite(next)) return null;
  return next < current
    ? `A volume on OpenStack can only grow: must be at least ${current} GB.`
    : null;
}
function liveSizeShrinkError(f: FieldDef): string | null {
  return sizeShrinkError(f, values.value[f.name]);
}

/**
 * A Docker volume's name is unique per host — checked live against that host's other volumes
 * (fetched once per host, see `loadSiblingVolumeNames`) so a doomed submit never round-trips
 * to the server just to bounce back as a generic "Server error (400)".
 */
const siblingVolumeNames = ref<string[]>([]);
async function loadSiblingVolumeNames(): Promise<void> {
  if (table.value !== 'plugin_docker_volume') return;
  const host = values.value.host;
  if (host === '' || host === null || host === undefined) {
    siblingVolumeNames.value = [];
    return;
  }
  const selfId = isEdit ? (props.object as { id?: number } | null)?.id : undefined;
  const page = await api.list(props.endpoint, { host_id: String(host), limit: 500 });
  siblingVolumeNames.value = page.results
    .filter((o) => (o as { id?: number }).id !== selfId)
    .map((o) => String((o as { name?: unknown }).name ?? ''));
}
function nameDuplicateError(f: FieldDef, v: unknown): string | null {
  if (table.value !== 'plugin_docker_volume' || f.name !== 'name') return null;
  const name = String(v ?? '').trim();
  return name && siblingVolumeNames.value.includes(name)
    ? 'A volume with this name already exists on this host.'
    : null;
}
function liveNameDuplicateError(f: FieldDef): string | null {
  return nameDuplicateError(f, values.value[f.name]);
}

/** A Docker host's endpoint must be a real `http(s)://host[:port]` URL the agent lives at
 *  — caught here instead of silently registering a host nothing can ever reach. */
function endpointFormatError(f: FieldDef, v: unknown): string | null {
  if (table.value !== 'plugin_docker_host' || f.name !== 'endpoint') return null;
  const raw = String(v ?? '').trim();
  if (!raw) return null; // required-ness is reported by the backend/schema already
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'Must be a valid URL, e.g. https://docker-host:2376.';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return 'Must use http:// or https://.';
  }
  if (!u.hostname) return 'Must be a valid URL, e.g. https://docker-host:2376.';
  return null;
}
function liveEndpointFormatError(f: FieldDef): string | null {
  return endpointFormatError(f, values.value[f.name]);
}

const fileInput = ref<HTMLInputElement | null>(null);
/** Put an uploaded file's text in the script field (and name the script after it if unnamed). */
async function loadFile(e: Event): Promise<void> {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  values.value.content = await file.text();
  if (!String(values.value.name ?? '').trim()) {
    values.value.name = file.name.replace(/\.[^.]+$/, '');
  }
  (e.target as HTMLInputElement).value = ''; // the same file can be chosen again
}

/** Readable tag name from a serialized json */
function tagName(t: unknown): string {
  if (t && typeof t === 'object') {
    const o = t as Record<string, unknown>;
    return String(o.name ?? o.display ?? o.id ?? '');
  }
  return String(t ?? '');
}

function initValue(f: FieldDef): unknown {
  const v = props.object?.[f.name];
  // On create, seed caller-provided defaults (e.g. host=<id> when adding from a host
  // page). For an FK field the default is the related id; the user can still change it.
  if (!isEdit) {
    const dv = props.defaults?.[f.name];
    if (dv !== undefined && dv !== null && dv !== '') {
      if (f.kind === 'tags') return Array.isArray(dv) ? dv.map(tagName) : [];
      return f.kind === 'multiselect' ? (Array.isArray(dv) ? [...dv] : []) : dv;
    }
    // prefill an origin-defaulted field (e.g. a host's netbox_base_url, shown as "paashup
    // URL") with the current browser origin plus the mount-path prefix paashup is served
    // under behind a reverse proxy (e.g. /datacenter) — the user can still override it.
    if (f.defaultOrigin && (v === undefined || v === null || v === '')) {
      return window.location.origin + BASE;
    }
    // prefill a fixed default (e.g. a volume's driver, preselected to "local") — the user
    // can still change it unless the field is also read-only.
    if (f.formDefault !== undefined && (v === undefined || v === null || v === '')) {
      return f.formDefault;
    }
  }
  if (f.kind === 'tags') return Array.isArray(v) ? v.map(tagName).filter(Boolean) : [];
  if (f.kind === 'multiselect') return Array.isArray(v) ? [...v] : [];
  if (v === undefined || v === null) return f.kind === 'boolean' ? false : '';
  if (f.kind === 'fk') return (v as { id?: number }).id ?? '';
  if (f.kind === 'select') return (v as { value?: unknown }).value ?? v;
  if (f.kind === 'iplist') return Array.isArray(v) ? v.join('\n') : String(v ?? '');
  if (f.kind === 'json') return JSON.stringify(v, null, 2);
  return v;
}

// FK pickers can depend on sibling FK fields: when this form has a *required* FK field
// (e.g. host) that also exists on an option's target model (e.g. DockerImage.host), the
// options are filtered by its current value — so a container's image picker only offers
// the chosen host's images, and re-loads when the host changes.
const fkDeps = ref<Record<string, string[]>>({});
const endpoints = ref<Record<string, string>>({});

async function loadOptions(f: FieldDef): Promise<void> {
  const ep = f.targetModel ? endpoints.value[f.targetModel] : undefined;
  if (!ep) return;
  const params: Record<string, string | number> = { limit: 200 };
  for (const dep of fkDeps.value[f.name] ?? []) {
    const v = values.value[dep];
    if (v === '' || v === null || v === undefined) {
      options.value[f.name] = []; // wait for the dependency (e.g. pick the host first)
      return;
    }
    params[dep] = String(v);
  }
  const page = await api.list(ep, params);
  options.value[f.name] = page.results
    .map((o) => ({
      id: (o as { id: number }).id,
      display: fkOptionLabel(o as Obj),
    }))
    // group same-named rows together (e.g. every "nginx" version next to each other)
    // instead of whatever order the API returned them in.
    .sort((a, b) => a.display.localeCompare(b.display));
  // drop a selection that fell out of the (re-)filtered list
  const sel = values.value[f.name];
  if (sel !== '' && sel != null && !options.value[f.name]!.some((o) => o.id === Number(sel))) {
    values.value[f.name] = '';
  }
}

/** Placeholder for an FK select: names the sibling field to pick first when empty. */
function fkPlaceholder(f: FieldDef): string {
  for (const dep of fkDeps.value[f.name] ?? []) {
    const v = values.value[dep];
    if (v === '' || v === null || v === undefined) return `—`;
  }
  return '—';
}

onMounted(async () => {
  fields.value = await formFields(props.model);
  for (const f of fields.value) values.value[f.name] = initValue(f);
  for (const f of fields.value) if (limitPresets(f)) initLimit(f);
  for (const f of fields.value) if (isSubnetField(f)) initSubnetMode(f);
  // load FK picker options (dependent ones filtered by their sibling's value)
  endpoints.value = await modelEndpoints();
  const doc = await getSchemaDoc();
  const fks = fields.value.filter((f) => f.kind === 'fk' && f.targetModel);
  for (const f of fks) {
    fkDeps.value[f.name] = fks
      .filter(
        (g) =>
          g.name !== f.name &&
          g.required &&
          doc.components?.schemas?.[`${f.targetModel}Request`]?.properties?.[g.name],
      )
      .map((g) => g.name);
  }
  await Promise.all(fks.map((f) => loadOptions(f)));
  // a new SSH key belongs to the signed-in user by default (still editable)
  if (!isEdit && props.model === 'SshKey' && !values.value.owner) {
    const me = currentUsername()?.toLowerCase();
    const mine = options.value.owner?.find((o) => o.display.toLowerCase() === me);
    if (mine) values.value.owner = mine.id;
  }
  // re-filter dependent pickers when the field they depend on changes
  for (const f of fks) {
    if (!fkDeps.value[f.name]?.length) continue;
    watch(
      () => fkDeps.value[f.name]!.map((d) => values.value[d]).join('|'),
      () => void loadOptions(f),
    );
  }
  if (table.value === 'plugin_docker_volume') {
    await loadSiblingVolumeNames();
    watch(() => values.value.host, () => void loadSiblingVolumeNames());
  }
  if (table.value === 'plugin_docker_network') {
    await loadSiblingNetworkSubnets();
    watch(() => values.value.host, () => void loadSiblingNetworkSubnets());
    // switching to a driver that can't have a subnet clears any value already entered,
    // so a hidden, stale subnet never gets silently submitted
    watch(
      () => values.value.driver,
      (driver) => {
        if (NO_SUBNET_DRIVERS.has(String(driver ?? ''))) {
          values.value.subnet = '';
          subnetMode.value.subnet = '';
        }
      },
    );
  }
});

// tags chips editor
const tagDraft = ref<Record<string, string>>({});

function addTag(name: string) {
  const t = (tagDraft.value[name] ?? '').trim().replace(/,+$/, '');
  tagDraft.value[name] = '';
  if (!t) return;
  const list = values.value[name] as string[];
  if (!list.includes(t)) list.push(t);
}
function removeTag(name: string, i: number) {
  (values.value[name] as string[]).splice(i, 1);
}
function onTagKeydown(e: KeyboardEvent, name: string) {
  if (e.key !== 'Enter' && e.key !== ',') return;
  e.preventDefault(); // Enter adds the chip instead of submitting the form
  addTag(name);
}

/** Display text for a read-only field (shown as plain text, not an input/select). */
function readOnlyText(f: FieldDef): string {
  const v = values.value[f.name];
  return v === '' || v === null || v === undefined ? '—' : String(v);
}

function fieldErr(name: string): string {
  const e = errors.value[name];
  if (!e) return '';
  return Array.isArray(e) ? e.join(' ') : JSON.stringify(e);
}

function buildPayload(): Obj | null {
  const out: Obj = {};
  for (const f of fields.value) {
    const v = values.value[f.name];
    switch (f.kind) {
      case 'boolean':
        out[f.name] = !!v;
        break;
      case 'number':
      case 'fk': {
        // already shown live, next to the field (liveLimitError / liveSizeShrinkError) —
        // just block the submit
        if (limitError(f, v) || sizeShrinkError(f, v)) return null;
        if (v === '' || v === null) {
          if (f.nullable) out[f.name] = null;
        } else out[f.name] = Number(v);
        break;
      }
      case 'select':
        if (v !== '') out[f.name] = v;
        else if (f.nullable) out[f.name] = null;
        break;
      case 'multiselect':
        out[f.name] = Array.isArray(v) ? v : [];
        break;
      case 'tags':
        out[f.name] = (Array.isArray(v) ? (v as string[]) : []).map((name) => ({ name }));
        break;
      case 'iplist': {
        const list = String(v)
          .split(/[\n,]/)
          .map((s) => s.trim())
          .filter(Boolean);
        out[f.name] = list.length ? list : f.nullable ? null : [];
        break;
      }
      case 'json':
        if (String(v).trim() !== '') {
          try {
            out[f.name] = JSON.parse(v);
          } catch {
            errors.value = { ...errors.value, [f.name]: ['Invalid JSON.'] };
            return null;
          }
        }
        break;
      default:
        // already shown live, next to the field (liveNameDuplicateError/liveSubnetFormatError/
        // liveSubnetDuplicateError/liveEndpointFormatError) — just block the submit
        if (nameDuplicateError(f, v)) return null;
        if (subnetFormatError(f) || subnetDuplicateError(f)) return null;
        if (endpointFormatError(f, v)) return null;
        // e.g. subnet left on "let Docker choose": send null, not "".
        out[f.name] = v === '' && f.nullable ? null : v;
    }
  }
  if (isScript) {
    const names = scriptVars.value.map((v) => v.name);
    out.featured_variables = featured.value.filter((n) => names.includes(n));
    out.secret_variables = secret.value.filter((n) => names.includes(n));
  }
  return out;
}

// ---- Docker host: ask for Basic auth credentials only when the agent rejects the save ----
// The backend actually registers the host with its agent synchronously (the one call that's
// really authenticated) and reports back `authRequired: true` on a 401/403 — rather than
// guessing upfront, the save is attempted first (as before), and the credentials are only
// asked for if the agent itself turns out to need them.
const isDockerHost = computed(() => table.value === 'plugin_docker_host');
const credState = ref<{ raw: string; hostId: number } | null>(null);
const credUser = ref('');
const credPass = ref('');
const credError = ref('');
const credBusy = ref(false);

/** `scheme://host/...` + credentials -> `scheme://user:pass@host/...`, same format the
 *  endpoint field already accepts when typed in by hand. */
function withCredentials(raw: string, user: string, pass: string): string {
  try {
    const u = new URL(raw);
    u.username = user;
    u.password = pass;
    const result = u.toString();
    // `URL#toString()` normalizes an empty path to "/" — if the original endpoint had none
    // (the usual case: just `scheme://host:port`), undo that. Webhook templates concatenate
    // "{{ data.endpoint }}/api/engine/..." without inserting their own slash, so a stray one
    // here doubles up and 404s on the agent (its router matches the literal path).
    return u.pathname === '/' && !raw.endsWith('/') ? result.replace(/\/$/, '') : result;
  } catch {
    return raw;
  }
}

function openCredentials(raw: string, hostId: number) {
  credUser.value = '';
  credPass.value = '';
  credError.value = '';
  credState.value = { raw, hostId };
}

async function confirmCredentials() {
  if (!credState.value) return;
  const { raw, hostId } = credState.value;
  credBusy.value = true;
  credError.value = '';
  try {
    const candidate = withCredentials(raw, credUser.value, credPass.value);
    const updated = await api.update<Obj & { authRequired?: boolean }>(props.endpoint, hostId, {
      endpoint: candidate,
    });
    if (updated.authRequired) {
      credError.value = 'Invalid credentials.';
      return;
    }
    credState.value = null;
    emit('saved');
  } catch (e) {
    credError.value = agentErrorMessage(e);
  } finally {
    credBusy.value = false;
  }
}
function cancelCredentials() {
  // The host already exists (created) or was already updated — just close out; credentials
  // can still be fixed later by editing the host again.
  credState.value = null;
  emit('saved');
}

async function submit() {
  errors.value = {};
  general.value = '';
  for (const f of fields.value) if (f.kind === 'tags') addTag(f.name);
  const payload = buildPayload();
  if (!payload) return;
  busy.value = true;
  try {
    if (isEdit) {
      const id = (props.object as { id: number }).id;
      const updated = await api.update<Obj & { authRequired?: boolean }>(
        props.endpoint,
        id,
        payload,
      );
      if (isDockerHost.value && updated.authRequired) {
        openCredentials(String(payload.endpoint ?? ''), id);
        return;
      }
      emit('saved'); // the WebSocket event updates the list
    } else {
      const created = await api.create<{ id: number; authRequired?: boolean }>(
        props.endpoint,
        payload,
      );
      if (isDockerHost.value && created.authRequired) {
        openCredentials(String(payload.endpoint ?? ''), created.id);
        return;
      }
      if (isDockerVolumeCreate.value && backupId.value != null) {
        try {
          await api.post(`${props.endpoint}${created.id}/restore/`, { backup_id: backupId.value });
        } catch (e) {
          general.value = agentErrorMessage(e); // volume was created; the restore itself failed
          return;
        }
      }
      emit('saved', created);
    }
  } catch (e) {
    if (e instanceof ApiError && e.detail && typeof e.detail === 'object') {
      const d = e.detail as Record<string, unknown>;
      if ('detail' in d) general.value = String(d.detail);
      errors.value = d;
    } else {
      general.value = String(e);
    }
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div v-if="!credState" class="overlay" @click.self="emit('cancel')">
    <div class="panel" :class="{ wide: isScript }">
      <h3>{{ isEdit ? 'Edit' : 'Add' }} {{ model }}</h3>
      <p v-if="general" class="general">{{ general }}</p>
      <form @submit.prevent="submit">
        <div v-for="f in fields" v-show="shouldShowField(f)" :key="f.name" class="row">
          <label :class="{ req: f.required }">{{ formLabel(table, f.name) }}</label>
          <div class="control">
            <span v-if="f.readOnly" class="readonly-value">{{ readOnlyText(f) }}</span>
            <input v-else-if="f.kind === 'boolean'" type="checkbox" v-model="values[f.name]" />
            <select v-else-if="f.kind === 'select'" v-model="values[f.name]">
              <option value="">—</option>
              <option v-for="c in f.choices" :key="String(c)" :value="c">{{ c }}</option>
            </select>
            <select
              v-else-if="f.kind === 'multiselect'"
              v-model="values[f.name]"
              multiple
              :size="Math.min(10, (f.choices?.length ?? 0) || 1)"
            >
              <option v-for="c in f.choices" :key="String(c)" :value="c">{{ c }}</option>
            </select>
            <select v-else-if="f.kind === 'fk'" v-model="values[f.name]">
              <option value="">{{ fkPlaceholder(f) }}</option>
              <option v-for="o in options[f.name] ?? []" :key="o.id" :value="o.id">
                {{ o.display }}
              </option>
            </select>
            <div v-else-if="f.kind === 'tags'" class="tags">
              <span v-for="(t, i) in values[f.name]" :key="t" class="chip">
                {{ t }}
                <button
                  type="button"
                  class="chip-x"
                  :aria-label="`Remove tag ${t}`"
                  @click="removeTag(f.name, i)"
                >
                  ✕
                </button>
              </span>
              <input
                class="tag-input"
                v-model="tagDraft[f.name]"
                placeholder="add tag…"
                @keydown="onTagKeydown($event, f.name)"
                @blur="addTag(f.name)"
              />
            </div>
            <textarea
              v-else-if="f.kind === 'iplist'"
              v-model="values[f.name]"
              rows="3"
              placeholder="one IP per line"
            />
            <textarea
              v-else-if="f.kind === 'json'"
              v-model="values[f.name]"
              rows="3"
              placeholder="{ }"
            />
            <template v-else-if="f.kind === 'textarea' && isScript && f.name === 'content'">
              <div class="upload">
                <input ref="fileInput" type="file" hidden @change="loadFile" />
                <button type="button" class="ghost" @click="fileInput?.click()">
                  Upload a file…
                </button>
                <span class="hint">or type / paste the script below</span>
              </div>
              <textarea
                v-model="values[f.name]"
                class="script"
                rows="22"
                spellcheck="false"
                placeholder="#!/bin/bash"
              />
            </template>
            <textarea
              v-else-if="f.kind === 'textarea'"
              v-model="values[f.name]"
              class="long-text"
              rows="6"
              spellcheck="false"
            />
            <div v-else-if="f.kind === 'number' && limitPresets(f)" class="limit">
              <select
                :value="limitPreset[f.name]"
                @change="onPresetChange(f, ($event.target as HTMLSelectElement).value)"
              >
                <option v-for="p in limitPresets(f)" :key="p.value" :value="p.value">
                  {{ p.label }}
                </option>
                <option :value="CUSTOM">Custom…</option>
              </select>
              <template v-if="limitPreset[f.name] === CUSTOM">
                <input
                  type="number"
                  :step="f.name === 'memory_limit' ? '1' : 'any'"
                  min="0"
                  :class="{ invalid: liveLimitError(f) }"
                  :value="customDisplay(f)"
                  @input="onCustomInput(f, ($event.target as HTMLInputElement).value)"
                  :placeholder="f.name === 'memory_limit' ? 'Bytes' : 'CPU cores'"
                />
                <span v-if="liveLimitError(f)" class="err">{{ liveLimitError(f) }}</span>
                <span v-else class="hint">{{ customHint(f) }}</span>
              </template>
            </div>
            <div v-else-if="isSubnetField(f)" class="limit">
              <select
                :value="subnetMode[f.name]"
                @change="onSubnetModeChange(f, ($event.target as HTMLSelectElement).value)"
              >
                <option value="">Auto</option>
                <option v-for="p in availableSubnetPresets()" :key="p.value" :value="p.value">
                  {{ p.value }} (IPv{{ p.family }})
                </option>
                <option :value="CUSTOM_V4">Other (IPv4)…</option>
                <option :value="CUSTOM_V6">Other (IPv6)…</option>
              </select>
              <input
                v-if="subnetMode[f.name] === CUSTOM_V4 || subnetMode[f.name] === CUSTOM_V6"
                type="text"
                :class="{ invalid: liveSubnetFormatError(f) || liveSubnetDuplicateError(f) }"
                :value="subnetCustomDisplay(f)"
                @input="onSubnetCustomInput(f, ($event.target as HTMLInputElement).value)"
                :placeholder="subnetMode[f.name] === CUSTOM_V6 ? 'fd00:1::/64' : '172.30.0.0/16'"
              />
            </div>
            <input
              v-else
              :type="f.kind === 'number' ? 'number' : isSecretField(f.name) ? 'password' : 'text'"
              v-model="values[f.name]"
              :maxlength="f.maxLength"
              :class="{ invalid: liveEndpointFormatError(f) }"
            />
            <span v-if="liveNameDuplicateError(f)" class="err">{{ liveNameDuplicateError(f) }}</span>
            <span v-else-if="liveSizeShrinkError(f)" class="err">{{ liveSizeShrinkError(f) }}</span>
            <span v-else-if="liveSubnetFormatError(f)" class="err">{{ liveSubnetFormatError(f) }}</span>
            <span v-else-if="liveSubnetDuplicateError(f)" class="err">{{ liveSubnetDuplicateError(f) }}</span>
            <span v-else-if="liveEndpointFormatError(f)" class="err">{{ liveEndpointFormatError(f) }}</span>
            <span v-else-if="fieldErr(f.name)" class="err">{{ fieldErr(f.name) }}</span>
            <span
              v-else-if="isSubnetField(f) && (subnetMode[f.name] === CUSTOM_V4 || subnetMode[f.name] === CUSTOM_V6)"
              class="hint"
            >
              {{ subnetMode[f.name] === CUSTOM_V6 ? 'An IPv6 CIDR, e.g. fd00:1::/64.' : 'An IPv4 CIDR, e.g. 172.30.0.0/16.' }}
            </span>
          </div>
        </div>
        <div v-if="isScript" class="row">
          <label>variables</label>
          <div class="control">
            <span v-if="!scriptVars.length" class="hint">
              None yet. A variable is written <code>${NAME:-default}</code> in the script.
            </span>
            <template v-else>
              <span class="hint">
                "First" shows a variable at the top of the VM creation form (the others are folded
                under "Other variables"). "Secret" masks its value (***) in the VM's journal.
              </span>
              <div class="vars">
                <span class="vh">variable</span>
                <span class="vh">first</span>
                <span class="vh">secret</span>
                <template v-for="v in scriptVars" :key="v.name">
                  <span class="check-name" :title="`default: ${v.default}`">{{ v.name }}</span>
                  <input v-model="featured" type="checkbox" :value="v.name" />
                  <input v-model="secret" type="checkbox" :value="v.name" />
                </template>
              </div>
            </template>
          </div>
        </div>
        <div v-if="isDockerVolumeCreate" class="row">
          <label>restore backup</label>
          <div class="control">
            <select v-model.number="backupId" :disabled="backupsLoading">
              <option :value="null">
                {{ backupsLoading ? 'Loading backups…' : '-' }}
              </option>
              <option v-for="b in backups" :key="b.id" :value="b.id">{{ backupLabel(b) }}</option>
            </select>
          </div>
        </div>
        <div class="actions">
          <button type="button" class="ghost" @click="emit('cancel')">Cancel</button>
          <button type="submit" :disabled="busy">{{ busy ? 'Saving…' : 'Save' }}</button>
        </div>
      </form>
    </div>
  </div>

  <!-- the agent at this endpoint answered 401: ask for Basic auth credentials, test them,
       and only once they work save the endpoint with them embedded (as if typed by hand).
       Replaces the form above rather than stacking on top of it. -->
  <div v-if="credState" class="overlay" @click.self="cancelCredentials">
    <div class="panel">
      <h3>Agent credentials required</h3>
      <p v-if="credError" class="general">{{ credError }}</p>
      <form @submit.prevent="confirmCredentials">
        <div class="row">
          <label>Username</label>
          <div class="control">
            <input v-model="credUser" type="text" autocomplete="username" />
          </div>
        </div>
        <div class="row">
          <label>Password</label>
          <div class="control">
            <input v-model="credPass" type="password" autocomplete="current-password" />
          </div>
        </div>
        <div class="actions">
          <button type="button" class="ghost" @click="cancelCredentials">Cancel</button>
          <button type="submit" :disabled="credBusy">
            {{ credBusy ? 'Checking…' : 'Connect' }}
          </button>
        </div>
      </form>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 5vh 0;
  overflow: auto;
}
.panel {
  background: var(--bg);
  border-radius: 10px;
  padding: 20px 24px;
  width: 520px;
  max-width: 92vw;
  margin: auto 0; /* vertically centred; top-aligned (and scrollable) when taller than the screen */
}
h3 {
  margin-top: 0;
}
.row {
  display: grid;
  /* `minmax(0, 1fr)`, not a bare `1fr`: a grid track's implicit min-width is its content's
   * min-content size, so a long unbroken value (a container id, a digest…) would keep
   * forcing this column — and the whole form — wider than the panel otherwise. */
  grid-template-columns: 160px minmax(0, 1fr);
  gap: 10px;
  align-items: start;
  margin-bottom: 8px;
}
/* narrow screens: stack the label above its control */
@media (max-width: 560px) {
  .row {
    grid-template-columns: 1fr;
    gap: 2px;
  }
  label {
    padding-top: 0;
  }
}
label {
  font-size: 0.85rem;
  color: var(--muted);
  padding-top: 6px;
  overflow-wrap: anywhere;
}
label.req::after {
  content: ' *';
  color: var(--danger);
}
.control {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
input,
select,
textarea {
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font: inherit;
  width: 100%;
  box-sizing: border-box;
}
input:focus,
select:focus,
textarea:focus {
  outline: none;
  border-color: var(--primary);
  box-shadow: var(--ring);
}
textarea.long-text {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.85rem;
  word-break: break-all;
  resize: vertical;
}
input[type='checkbox'] {
  width: auto;
}
.err {
  color: var(--danger);
  font-size: 0.78rem;
}
input.invalid {
  border-color: var(--danger);
}
.tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
}
.tags:focus-within {
  border-color: var(--primary);
  box-shadow: var(--ring);
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: var(--surface-2, #eef2f7);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 2px 6px 2px 10px;
  font-size: 0.82rem;
  line-height: 1.4;
}
.chip-x {
  border: none;
  background: none;
  color: var(--muted, #64748b);
  padding: 0 2px;
  font-size: 0.72rem;
  line-height: 1;
  cursor: pointer;
}
.chip-x:hover {
  color: var(--danger);
  background: none;
}
.tag-input {
  flex: 1;
  min-width: 90px;
  border: none;
  padding: 3px 2px;
  width: auto;
  background: var(--bg);
  color: var(--text);
}
.tag-input:focus {
  border: none;
  box-shadow: none;
}
.general {
  color: var(--danger);
  font-size: 0.85rem;
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}
button {
  padding: 7px 14px;
  border-radius: 6px;
  border: 1px solid var(--primary);
  background: var(--primary);
  color: white;
  cursor: pointer;
}
button:hover {
  background: var(--primary-d);
}
button.ghost {
  background: var(--bg);
  color: var(--text);
  border-color: var(--border);
}
.check {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 2px 0;
  color: var(--text);
  font-size: 0.9rem;
  cursor: pointer;
}
.check input {
  width: auto;
  flex: none;
}
.hint {
  color: var(--muted);
  font-size: 0.78rem;
}
.readonly-value {
  color: var(--muted);
  padding: 6px 0;
  font-size: 0.9rem;
  overflow-wrap: anywhere;
}
.panel.wide {
  width: 860px;
}
.limit {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.upload {
  display: flex;
  align-items: center;
  gap: 10px;
}
textarea.script {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.82rem;
  line-height: 1.45;
  min-height: 380px;
  white-space: pre;
  overflow: auto;
}
.vars {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 56px 56px;
  align-items: center;
  gap: 4px 8px;
  margin-top: 4px;
}
.vars .vh {
  font-size: 0.72rem;
  text-transform: uppercase;
  color: var(--muted);
}
.vars .check-name {
  overflow-wrap: anywhere;
  font-size: 0.85rem;
}
.vars input[type='checkbox'] {
  width: auto;
  justify-self: start;
}
</style>
