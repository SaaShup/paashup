<script setup lang="ts">
// Popup opened from a volume row's "Backup" button: triggers an agent-side backup of the
// volume. The result (available for restore, until it expires) shows up in the volume's own
// detail page (Backups + Journal sections) rather than here.
import { ref, computed } from 'vue';
import { useUiStore } from '../stores/ui.js';
import { api, type Obj } from '../api/client.js';
import { agentErrorMessage } from '../agentError.js';

const props = defineProps<{ source: Obj }>();
const emit = defineEmits<{ (e: 'saved'): void; (e: 'cancel'): void }>();

interface ContainerBrief {
  id: number;
  state: string;
}

const ui = useUiStore();
const volumeResource = computed(() => ui.resources.find((r) => r.table === 'plugin_docker_volume'));

const sourceName = computed(() => String((props.source as { name?: unknown }).name ?? ''));
const sourceId = computed(() => Number((props.source as { id: number }).id));
const sourceRunning = computed(() =>
  ((props.source as { used_by?: ContainerBrief[] }).used_by ?? []).some(
    (c) => c.state === 'running',
  ),
);

const busy = ref(false);
const error = ref('');

async function submit() {
  if (!volumeResource.value) return;
  busy.value = true;
  error.value = '';
  try {
    await api.post(`${volumeResource.value.endpoint}${sourceId.value}/backup/`);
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
      <h3>Backup volume "{{ sourceName }}"</h3>
      <p v-if="sourceRunning" class="notice warn">
        This volume is attached to a running container. Backing it up now may capture data
        mid-write — the backup will proceed, but double-check the result afterwards.
      </p>

      <p v-if="error" class="notice err">{{ error }}</p>

      <div class="actions">
        <button type="button" class="ghost" @click="emit('cancel')">Cancel</button>
        <button type="button" class="ok" :disabled="busy" @click="submit">
          {{ busy ? 'Backing up…' : 'Backup volume' }}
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
  width: 460px;
  max-width: 92vw;
  margin: auto 0;
}
h3 {
  margin-top: 0;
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
