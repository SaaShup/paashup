<script setup lang="ts">
// Container logs panel, rendered in a read-only xterm.js so ANSI colours show like in a
// terminal. Logs live-stream from the agent through paashup (GET …/containers/{id}/logs/
// stream/, the agent's `docker logs --follow` relayed chunk by chunk) as soon as the panel
// is shown; Refresh just reconnects the stream. The section can go browser-fullscreen.
import { ref, nextTick, onMounted, onUnmounted } from 'vue';
import { api } from '../api/client.js';
import { failureText } from '../views/containerDetail.js';
import {
  hasXterm,
  openTerminal,
  safeFit,
  fullscreenSupported,
  isFullscreen,
  toggleFullscreen,
} from '../xterm.js';

const props = defineProps<{
  /** paashup proxy path, e.g. /api/plugins/docker/containers/1/logs/ (null → no container). */
  path: string | null;
  /** Docker ContainerID; null until the agent has created the container. */
  containerId: string | null;
}>();

const root = ref<HTMLElement | null>(null);
const pane = ref<HTMLElement | null>(null);
const loaded = ref(false);
const connecting = ref(false);
const streaming = ref(false);
const error = ref('');
const fullscreen = ref(false);
const xtermMissing = ref(false);
let streamAbort: AbortController | null = null;
let term: XTerminal | null = null;
let fit: XFitAddon | null = null;
let observer: ResizeObserver | null = null;

function ensureTerminal() {
  if (term || !pane.value) return;
  if (!hasXterm()) {
    xtermMissing.value = true;
    return;
  }
  ({ term, fit } = openTerminal(pane.value, {
    disableStdin: true,
    convertEol: true,
    scrollback: 20000,
    cursorInactiveStyle: 'none',
    cursorStyle: 'bar',
  }));
  observer = new ResizeObserver(() => fit && safeFit(fit));
  observer.observe(pane.value);
}

function stopStream() {
  streamAbort?.abort();
  streamAbort = null;
  streaming.value = false;
}

async function startStream() {
  if (!props.path || !props.containerId) return;
  stopStream();
  ensureTerminal();
  if (!term) return; // xterm failed to load — nothing to stream into
  const controller = new AbortController();
  streamAbort = controller;
  error.value = '';
  connecting.value = true;
  try {
    const resp = await api.stream(`${props.path}stream/`, controller.signal);
    if (controller.signal.aborted) return;
    term.reset();
    loaded.value = true;
    connecting.value = false;
    streaming.value = true;
    const reader = resp.body!.getReader();
    const decoder = new TextDecoder();
    let receivedAny = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (controller.signal.aborted) break;
      if (value) {
        term.write(decoder.decode(value, { stream: !done }));
        receivedAny = true;
      }
      if (done) break;
    }
    if (!controller.signal.aborted && !receivedAny) {
      error.value = 'The log stream ended without any output — the host or container may be unreachable.';
    }
  } catch (e) {
    if (controller.signal.aborted) return; // stopped on purpose (Refresh / unmount)
    error.value = failureText(e);
  } finally {
    connecting.value = false;
    if (streamAbort === controller) {
      streamAbort = null;
      streaming.value = false;
    }
  }
}

async function onFullscreen() {
  if (!root.value) return;
  await toggleFullscreen(root.value);
}
function onFullscreenChange() {
  fullscreen.value = !!root.value && isFullscreen(root.value);
  void nextTick(() => {
    if (fit) safeFit(fit);
    term?.scrollToBottom();
  });
}

onMounted(() => {
  document.addEventListener('fullscreenchange', onFullscreenChange);
  void startStream();
});
onUnmounted(() => {
  stopStream();
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  observer?.disconnect();
  term?.dispose();
  term = null;
});
</script>

<template>
  <section ref="root" class="console" :class="{ fullscreen }">
    <h4>
      Logs
      <span v-if="streaming" class="status live">live</span>
      <span v-else-if="connecting" class="status">connecting…</span>
      <span class="spacer" />
      <button
        class="btn btn-ghost sm"
        :disabled="!containerId || connecting"
        @click="startStream"
      >
        Refresh
      </button>
      <button
        v-if="fullscreenSupported()"
        class="btn btn-ghost sm"
        :title="fullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen'"
        @click="onFullscreen"
      >
        {{ fullscreen ? '⤡ Exit' : '⤢' }}
      </button>
    </h4>
    <p v-if="!containerId" class="empty">
      Not created on the host yet (no container ID) — logs are unavailable.
    </p>
    <p v-else-if="error" class="error">{{ error }}</p>
    <p v-else-if="xtermMissing" class="error">
      The terminal library (xterm.js) could not be loaded from the CDN.
    </p>
    <p v-else-if="!loaded" class="empty">Connecting to logs…</p>
    <div
      v-show="containerId && !error && !xtermMissing"
      ref="pane"
      class="pane"
      :class="{ pending: !loaded }"
      data-testid="logs"
    />
  </section>
</template>

<style scoped>
.console {
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px 14px;
  margin-bottom: 14px;
}
.console.fullscreen {
  padding: 10px 14px;
  border: none;
  border-radius: 0;
  background: var(--terminal-bg);
}
.console.fullscreen h4 {
  color: var(--terminal-fg);
}
h4 {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 10px;
}
.status {
  font-size: 0.75rem;
  font-weight: normal;
  color: var(--muted);
}
.status.live {
  color: var(--ok);
}
.spacer {
  flex: 1;
}
.btn.sm {
  padding: 3px 9px;
  font-size: 0.8rem;
}
.empty {
  color: var(--muted);
  margin: 4px 0 0;
}
.error {
  color: var(--danger);
  margin: 4px 0 0;
}
.pane {
  height: 60vh;
  min-height: 240px;
  padding: 6px;
  background: var(--terminal-bg);
  border-radius: 6px;
  overflow: hidden;
}
.pane.pending {
  height: 0;
  min-height: 0;
  padding: 0;
}
.fullscreen .pane {
  flex: 1;
  height: auto;
}
</style>
