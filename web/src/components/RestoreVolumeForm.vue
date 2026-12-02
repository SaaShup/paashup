<script setup lang="ts">
// Popup opened from a volume row's "Restore" button: picks one of the backups paasbox has
// recorded (any volume, any host, not yet expired) and restores it into this volume.
import { ref, computed, onMounted } from 'vue';
import { useUiStore } from '../stores/ui.js';
import { api, type Obj } from '../api/client.js';
import { agentErrorMessage } from '../agentError.js';
import { loadAvailableBackups, backupLabel, type BackupRow } from '../volumeBackups.js';

const props = defineProps<{ target: Obj }>();
const emit = defineEmits<{ (e: 'saved'): void; (e: 'cancel'): void }>();

const ui = useUiStore();
const volumeResource = computed(() => ui.resources.find((r) => r.table === 'plugin_docker_volume'));
const backupResource = computed(() =>
  ui.resources.find((r) => r.table === 'plugin_docker_volume_backup'),
);

const targetName = computed(() => String((props.target as { name?: unknown }).name ?? ''));
const targetId = computed(() => Number((props.target as { id: number }).id));

const targetEmpty = ref<boolean | null>(null); // null = still checking
async function checkTargetEmpty() {
  if (!volumeResource.value) return;
  try {
    const r = await api.get<{ empty: boolean }>(
      `${volumeResource.value.endpoint}${targetId.value}/empty/`,
    );
    targetEmpty.value = r.empty;
  } catch {
    targetEmpty.value = null; // couldn't tell — don't block, let the agent's own check decide
  }
}

const backups = ref<BackupRow[]>([]);
const backupsLoading = ref(true);
async function loadBackups() {
  backupsLoading.value = true;
  try {
    if (!backupResource.value) return;
    backups.value = await loadAvailableBackups(backupResource.value.endpoint);
  } finally {
    backupsLoading.value = false;
  }
}
onMounted(() => {
  checkTargetEmpty();
  loadBackups();
});

const backupId = ref<number | null>(null);
const canSubmit = computed(() => backupId.value != null);

const busy = ref(false);
const error = ref('');

async function submit() {
  if (!volumeResource.value || backupId.value == null) return;
  busy.value = true;
  error.value = '';
  try {
    await api.post(`${volumeResource.value.endpoint}${targetId.value}/restore/`, {
      backup_id: backupId.value,
    });
    emit('saved');
  } catch (e) {
    error.value = agentErrorMessage(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="overlay" @click.self="emit('cancel')">
    <div class="panel">
      <h3>Restore volume "{{ targetName }}"</h3>
      <p v-if="targetEmpty === false" class="notice warn">
        This volume is not empty — the agent will refuse the restore unless it's emptied first.
      </p>

      <div class="row">
        <label class="req">Backup</label>
        <select v-model.number="backupId" :disabled="backupsLoading" autofocus>
          <option :value="null" disabled>
            {{ backupsLoading ? 'Loading backups…' : 'Select a backup…' }}
          </option>
          <option v-for="b in backups" :key="b.id" :value="b.id">{{ backupLabel(b) }}</option>
        </select>
      </div>
      <p v-if="!backupsLoading && !backups.length" class="notice warn">
        No backup available to restore from.
      </p>

      <p v-if="error" class="notice err">{{ error }}</p>

      <div class="actions">
        <button type="button" class="ghost" @click="emit('cancel')">Cancel</button>
        <button type="button" class="ok" :disabled="!canSubmit || busy" @click="submit">
          {{ busy ? 'Restoring…' : 'Restore volume' }}
        </button>
      </div>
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
  width: 560px;
  max-width: 92vw;
  margin: auto 0;
}
h3 {
  margin-top: 0;
}
.row {
  display: grid;
  grid-template-columns: 100px 1fr;
  gap: 10px;
  align-items: start;
  margin-bottom: 10px;
}
@media (max-width: 560px) {
  .row {
    grid-template-columns: 1fr;
    gap: 2px;
  }
}
label {
  font-size: 0.85rem;
  color: var(--muted);
  padding-top: 6px;
}
label.req::after {
  content: ' *';
  color: var(--danger);
}
select {
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font: inherit;
  width: 100%;
  box-sizing: border-box;
}
.notice {
  padding: 10px 12px;
  border-radius: 8px;
  margin: 0 0 12px;
  font-size: 0.85rem;
}
.notice.warn {
  background: var(--warn-soft-bg);
  color: var(--warn-soft-fg);
}
.notice.err {
  background: var(--danger-soft-bg);
  color: var(--danger-soft-fg);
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
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  cursor: pointer;
}
button.ok {
  border-color: var(--primary);
  background: var(--primary);
  color: white;
}
button.ok:hover:not(:disabled) {
  background: var(--primary-d);
}
button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
</style>
