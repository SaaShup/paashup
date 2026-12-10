<script setup lang="ts">
// The volume detail page's "Files" tab: live directory/file browser + current disk usage,
// both always fetched fresh from the agent (see src/plugins/docker/routes/actions.ts'
// GET /volumes/{id}/files/) since size and content change too often to trust `usage_bytes`,
// the value cached from the last sync.
import { ref, computed, watch, onBeforeUnmount } from 'vue';
import { useUiStore } from '../stores/ui.js';
import { api, type Obj } from '../api/client.js';
import { agentErrorMessage } from '../agentError.js';
import { bytesToHuman } from '../format.js';
import VolumeFileIcon from './VolumeFileIcon.vue';

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'bmp',
  'ico',
  'avif',
]);
const isImage = (name: string): boolean => {
  const ext = name.split('.').pop()?.toLowerCase();
  return !!ext && IMAGE_EXTENSIONS.has(ext);
};

const PREVIEW_MAX_BYTES = 1024 * 1024;

const props = defineProps<{ volume: Obj | null; active: boolean }>();

interface Entry {
  name: string;
  type: 'directory' | 'file' | 'symlink' | 'other';
  /** Bytes; only set for a regular file (see volume-browser.js). */
  size?: number;
}
interface Listing {
  type: 'directory' | 'file';
  entries?: Entry[];
  truncated?: boolean;
  content?: string;
  path: string;
  usage_bytes: number | null;
  max_size: number | null;
}

const ui = useUiStore();
const volumeResource = computed(() => ui.resources.find((r) => r.table === 'plugin_docker_volume'));
const volumeId = computed(() => Number((props.volume as { id?: number } | null)?.id));

const currentPath = ref('');
const listing = ref<Listing | null>(null);
const loading = ref(false);
const error = ref('');
// Set right before a failed preview, so the error can still offer a direct download (e.g. a
// binary file the agent refuses to preview, see volume-browser.js's 1 MiB/binary checks).
const failedDownload = ref<{ path: string; name: string } | null>(null);
const imagePreview = ref<{ url: string; name: string } | null>(null);

const VIEW_MODE_LS_KEY = 'pb_volume_files_view';
const storedViewMode = (): 'grid' | 'list' =>
  localStorage.getItem(VIEW_MODE_LS_KEY) === 'list' ? 'list' : 'grid';
const viewMode = ref<'grid' | 'list'>(storedViewMode());
watch(viewMode, (mode) => localStorage.setItem(VIEW_MODE_LS_KEY, mode));

function clearImagePreview(): void {
  if (imagePreview.value) URL.revokeObjectURL(imagePreview.value.url);
  imagePreview.value = null;
}
onBeforeUnmount(clearImagePreview);

const breadcrumb = computed(() => {
  const parts = currentPath.value ? currentPath.value.split('/') : [];
  return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/') }));
});

async function load(path = currentPath.value): Promise<void> {
  if (!volumeResource.value || !Number.isFinite(volumeId.value)) return;
  clearImagePreview();
  loading.value = true;
  error.value = '';
  try {
    const result = await api.get<Listing>(
      `${volumeResource.value.endpoint}${volumeId.value}/files/?path=${encodeURIComponent(path)}`,
    );
    listing.value = result;
    currentPath.value = path;
    failedDownload.value = null;
  } catch (e) {
    error.value = agentErrorMessage(e);
  } finally {
    loading.value = false;
  }
}

/** Fetches an image file as a blob (the agent's text preview always refuses binary
 *  content) and shows it over a throwaway object URL, replacing the directory grid. */
async function previewImage(path: string, name: string): Promise<void> {
  if (!volumeResource.value || !Number.isFinite(volumeId.value)) return;
  loading.value = true;
  error.value = '';
  failedDownload.value = { path, name };
  try {
    const resp = await api.stream(
      `${volumeResource.value.endpoint}${volumeId.value}/file/?path=${encodeURIComponent(path)}`,
    );
    const blob = await resp.blob();
    clearImagePreview();
    imagePreview.value = { url: URL.createObjectURL(blob), name };
    listing.value = null;
    currentPath.value = path;
  } catch (e) {
    error.value = agentErrorMessage(e);
  } finally {
    loading.value = false;
  }
}

/** A click opens a directory (navigates into it), previews an image inline, or previews a
 *  text file's content; the breadcrumb above still lets you step back out either way. A
 *  file too large for the agent to handle surfaces as a normal error (agent 413), with a
 *  download button offered the same way as any other failed preview. */
function open(entry: Entry): void {
  const path = currentPath.value ? `${currentPath.value}/${entry.name}` : entry.name;
  if (entry.type === 'directory') { load(path); return; }
  if (typeof entry.size === 'number' && entry.size > PREVIEW_MAX_BYTES) {
    clearImagePreview();
    listing.value = null;
    currentPath.value = path;
    failedDownload.value = { path, name: entry.name };
    error.value = `"${entry.name}" is ${bytesToHuman(entry.size)} — too large to preview. Download it instead.`;
    return;
  }
  if (isImage(entry.name)) { previewImage(path, entry.name); return; }
  failedDownload.value = { path, name: entry.name };
  load(path);
}

/** Fetches the file through paashup (carrying our auth header, unlike a plain link) and
 *  saves it via a throwaway object URL — the standard workaround for triggering a real
 *  browser download from an authenticated fetch(). */
async function download(path: string, filename: string): Promise<void> {
  if (!volumeResource.value || !Number.isFinite(volumeId.value)) return;
  error.value = '';
  try {
    const resp = await api.stream(
      `${volumeResource.value.endpoint}${volumeId.value}/file/?path=${encodeURIComponent(path)}`,
    );
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    error.value = agentErrorMessage(e);
  }
}

function downloadEntry(entry: Entry): void {
  download(currentPath.value ? `${currentPath.value}/${entry.name}` : entry.name, entry.name);
}

function downloadCurrent(): void {
  download(currentPath.value, currentPath.value.split('/').pop() || currentPath.value);
}

watch(
  () => props.active,
  (active) => {
    if (active && !listing.value && !loading.value) load('');
  },
  { immediate: true },
);

watch(
  () => volumeId.value,
  () => {
    currentPath.value = '';
    listing.value = null;
    error.value = '';
    clearImagePreview();
    if (props.active) load('');
  },
);
</script>

<template>
  <div class="volume-files">
    <div class="toolbar">
      <div class="view-toggle" role="group" aria-label="View as">
        <button
          type="button"
          class="view-btn"
          :class="{ active: viewMode === 'grid' }"
          title="Icons"
          @click="viewMode = 'grid'"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3" y="3" width="7.5" height="7.5" rx="1.5" />
            <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5" />
            <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5" />
            <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5" />
          </svg>
        </button>
        <button
          type="button"
          class="view-btn"
          :class="{ active: viewMode === 'list' }"
          title="List"
          @click="viewMode = 'list'"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3" y="5" width="18" height="2.6" rx="1" />
            <rect x="3" y="10.7" width="18" height="2.6" rx="1" />
            <rect x="3" y="16.4" width="18" height="2.6" rx="1" />
          </svg>
        </button>
      </div>
      <span class="spacer" />
    </div>

    <nav class="breadcrumb">
      <button class="crumb" :disabled="!currentPath" @click="load('')">volume root</button>
      <template v-for="c in breadcrumb" :key="c.path">
        <span class="sep">/</span>
        <button class="crumb" :disabled="c.path === currentPath" @click="load(c.path)">
          {{ c.name }}
        </button>
      </template>
    </nav>

    <div v-if="error" class="notice err">
      <p>{{ error }}</p>
      <button v-if="failedDownload" class="btn" @click="download(failedDownload.path, failedDownload.name)">
        Download "{{ failedDownload.name }}" instead
      </button>
    </div>
    <p v-else-if="loading && !listing && !imagePreview" class="muted">Loading…</p>
    <template v-else-if="imagePreview">
      <div class="file-toolbar">
        <span class="filename">{{ imagePreview.name }}</span>
        <button class="btn" @click="downloadCurrent">Download</button>
      </div>
      <div class="image-preview">
        <img :src="imagePreview.url" :alt="imagePreview.name" />
      </div>
    </template>
    <template v-else-if="listing?.type === 'directory'">
      <p v-if="!listing.entries?.length" class="muted">Empty directory</p>
      <div v-else-if="viewMode === 'grid'" class="grid">
        <div
          v-for="entry in listing.entries"
          :key="entry.name"
          class="tile"
          role="button"
          tabindex="0"
          :title="`${entry.name} (${entry.type})`"
          @click="open(entry)"
          @keydown.enter="open(entry)"
          @keydown.space.prevent="open(entry)"
        >
          <button
            v-if="entry.type !== 'directory'"
            type="button"
            class="dl"
            title="Download"
            @click.stop="downloadEntry(entry)"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M12 3v10.5m0 0 4-4m-4 4-4-4M5 18h14"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>
          <VolumeFileIcon :type="entry.type" class="icon" />
          <span class="name">{{ entry.name }}</span>
        </div>
      </div>
      <table v-else class="list">
        <thead>
          <tr>
            <th>Name</th>
            <th>Type</th>
            <th>Size</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="entry in listing.entries"
            :key="entry.name"
            tabindex="0"
            @click="open(entry)"
            @keydown.enter="open(entry)"
          >
            <td class="name-cell">
              <VolumeFileIcon :type="entry.type" class="icon-sm" />
              <span>{{ entry.name }}</span>
            </td>
            <td class="muted">{{ entry.type }}</td>
            <td class="muted">{{ entry.size != null ? bytesToHuman(entry.size) : '—' }}</td>
            <td class="actions-cell">
              <button
                v-if="entry.type !== 'directory'"
                type="button"
                class="dl-inline"
                title="Download"
                @click.stop="downloadEntry(entry)"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    d="M12 3v10.5m0 0 4-4m-4 4-4-4M5 18h14"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
              </button>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-if="listing.truncated" class="muted">Listing truncated — too many entries.</p>
    </template>
    <template v-else-if="listing?.type === 'file'">
      <div class="file-toolbar">
        <span class="filename">{{ currentPath.split('/').pop() }}</span>
        <button class="btn" @click="downloadCurrent">Download</button>
      </div>
      <pre class="file-content">{{ listing.content }}</pre>
    </template>
  </div>
</template>

<style scoped>
.volume-files {
  padding-top: 4px;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}
.spacer {
  flex: 1;
}
.view-toggle {
  display: flex;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}
.view-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 6px;
  border: none;
  background: var(--bg);
  color: var(--text-muted, #888);
  cursor: pointer;
}
.view-btn + .view-btn {
  border-left: 1px solid var(--border);
}
.view-btn svg {
  width: 100%;
  height: 100%;
  fill: currentColor;
}
.view-btn.active {
  background: var(--row-hover, rgba(127, 127, 127, 0.12));
  color: var(--primary);
}
.breadcrumb {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 16px;
  padding: 4px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface-2);
  font-size: 0.9rem;
}
.crumb {
  background: none;
  border: none;
  color: var(--primary);
  cursor: pointer;
  padding: 2px 4px;
}
.crumb:disabled {
  color: var(--text);
  cursor: default;
}
.sep {
  color: var(--text-muted, #888);
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(104px, 1fr));
  gap: 8px;
}
.tile {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 14px 6px 10px;
  border: 1px solid transparent;
  border-radius: 10px;
  background: none;
  color: var(--text);
  cursor: pointer;
  font: inherit;
}
.tile:hover,
.tile:focus-visible {
  background: var(--row-hover, rgba(127, 127, 127, 0.08));
  border-color: var(--border);
}
.tile:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}
.tile .icon {
  width: 60px;
  height: 60px;
  filter: drop-shadow(0 1px 1px rgba(0, 0, 0, 0.15));
}
.tile .dl {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 22px;
  height: 22px;
  padding: 3px;
  border: none;
  border-radius: 50%;
  background: var(--bg);
  color: var(--text-muted, #888);
  opacity: 0.6;
  cursor: pointer;
}
.tile .dl:hover {
  opacity: 1;
  color: var(--primary);
  background: var(--row-hover, rgba(127, 127, 127, 0.15));
}
.tile .dl svg {
  width: 100%;
  height: 100%;
}
.file-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
}
.file-toolbar .filename {
  font-weight: 600;
  flex: 1;
}
.tile .name {
  font-size: 0.8rem;
  text-align: center;
  word-break: break-word;
  max-width: 100%;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.list {
  width: 100%;
  border-collapse: collapse;
}
.list th {
  text-align: left;
  font-weight: 600;
  font-size: 0.8rem;
  color: var(--text-muted, #888);
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
}
.list td {
  padding: 7px 10px;
  border-bottom: 1px solid var(--border);
}
.list tbody tr {
  cursor: pointer;
}
.list tbody tr:hover,
.list tbody tr:focus-visible {
  background: var(--row-hover, rgba(127, 127, 127, 0.08));
}
.name-cell {
  display: flex;
  align-items: center;
  gap: 8px;
}
.icon-sm {
  width: 22px;
  height: 22px;
  flex: none;
}
.actions-cell {
  width: 1%;
  white-space: nowrap;
}
.dl-inline {
  width: 24px;
  height: 24px;
  padding: 4px;
  border: none;
  border-radius: 50%;
  background: none;
  color: var(--text-muted, #888);
  cursor: pointer;
}
.dl-inline:hover {
  color: var(--primary);
  background: var(--row-hover, rgba(127, 127, 127, 0.15));
}
.dl-inline svg {
  width: 100%;
  height: 100%;
}
.image-preview {
  display: flex;
  justify-content: center;
  background: var(--row-hover, rgba(127, 127, 127, 0.05));
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 12px;
}
.image-preview img {
  max-width: 100%;
  max-height: 60vh;
  object-fit: contain;
}
.file-content {
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--row-hover, rgba(127, 127, 127, 0.05));
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 12px;
  max-height: 60vh;
  overflow: auto;
}
.notice {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--row-hover, rgba(127, 127, 127, 0.08));
}
.notice.err {
  background: var(--danger-soft-bg);
  color: var(--danger-soft-fg);
}
.notice p {
  margin: 0 0 8px;
}
.notice p:last-child {
  margin-bottom: 0;
}
</style>
