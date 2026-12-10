<script setup lang="ts">
import { onMounted, ref, computed, watch } from 'vue';
import { loadResources } from './api/resources.js';
import { discoverPluginMenus } from './api/pluginMenus.js';
import { useUiStore } from './stores/ui.js';
import { startRouteSync } from './router.js';
import {
  loadOidcConfig,
  handleRedirectCallback,
  ensureValidToken,
  startAutoRefresh,
  currentUsername,
  isAuthenticated,
  authTick,
  canWrite,
  login,
  logout,
} from './auth/oidc.js';
import StatusBadge from './components/StatusBadge.vue';
import Sidebar from './components/Sidebar.vue';
import DashboardView from './views/DashboardView.vue';
import ResourceListView from './views/ResourceListView.vue';
import ContainerDetailView from './views/ContainerDetailView.vue';
import HostDetailView from './views/HostDetailView.vue';
import ObjectDetailView from './views/ObjectDetailView.vue';
import { DETAIL_TABLES } from './views/objectDetail.js';
import DocsView from './views/DocsView.vue';
import ApiKeysView from './views/ApiKeysView.vue';
import ConfigView from './views/ConfigView.vue';
import PluginPageView from './views/PluginPageView.vue';
import LoginView from './views/LoginView.vue';
import ConfirmDialog from './components/ConfirmDialog.vue';
import { withBase } from './base.js';

// Public files are served under the mount base (e.g. /datacenter), like the API.
const markSrc = withBase('/paashup-mark.svg');
const markBg = `url('${markSrc}')`;

const ui = useUiStore();
const ssoEnabled = ref(false);
const loginRequired = ref(false);
const authed = ref(false);
const username = ref<string | null>(null);
// `ui.view` defaults to "dashboard" until the real route is applied below (after the OIDC
// + resources bootstrap) — without this guard, a refresh on any other page would flash the
// Dashboard for a frame before the actual view takes over.
const ready = ref(false);

// Mobile: the sidebar is an off-canvas drawer. Close it whenever the active
// view / resource / plugin page changes (i.e. after the user picks something).
const sidebarOpen = ref(false);

// Dismissible for the current session only — reset on sign-out so a later read-only
// sign-in (possibly a different, still-restricted account) shows the banner again.
const readonlyBarDismissed = ref(false);
watch(authed, (v) => {
  if (!v) readonlyBarDismissed.value = false;
});
watch(
  () => `${ui.view}:${ui.selected?.table ?? ''}:${ui.pluginPage?.url ?? ''}`,
  () => {
    sidebarOpen.value = false;
  },
);

// Show the dedicated login page only when SSO is required and the user isn't signed in.
const showLogin = computed(() => ssoEnabled.value && loginRequired.value && !authed.value);

// The API client drops the session on a 403 that means it's no longer valid (expired,
// revoked, …); isAuthenticated() itself does the same once the token's `expires` has
// passed. Either way authTick is bumped — re-read the session here so a required login
// gate reappears, or the "Sign in" button comes back, instead of leaving a dead session
// behind and the user looking at 403s (issue: logout/expiry UX).
watch(authTick, () => {
  if (!ssoEnabled.value) return;
  authed.value = isAuthenticated();
  username.value = currentUsername();
});

onMounted(async () => {
  // OIDC/SSO: finish any redirect login, then keep the token fresh, before loading data.
  const cfg = await loadOidcConfig();
  ssoEnabled.value = cfg.enabled;
  loginRequired.value = !!cfg.login_required;
  if (cfg.enabled) {
    await handleRedirectCallback();
    await ensureValidToken();
    startAutoRefresh();
    authed.value = isAuthenticated();
    username.value = currentUsername();
  }
  if (showLogin.value) return; // don't bother loading data behind a required login
  try {
    const resources = await loadResources();
    ui.setResources(resources);
    ui.setPluginMenus(await discoverPluginMenus(resources)); // plugin-contributed sidebar pages
    await ui.loadSettings(); // admin-hidden sections
  } catch {
    /* backend not up yet */
  }
  // URL routing
  startRouteSync(ui, watch);
  ready.value = true;
});
</script>

<template>
  <ConfirmDialog />
  <LoginView v-if="showLogin" />
  <div v-else class="app">
    <header class="topbar">
      <button
        class="hamburger"
        type="button"
        aria-label="Toggle navigation"
        :aria-expanded="sidebarOpen"
        @click="sidebarOpen = !sidebarOpen"
      >
        ☰
      </button>
      <div class="brand">
        <img class="brand-mark" :src="markSrc" alt="" />
        <span class="brand-text">paashup</span>
      </div>
      <span class="spacer" />
      <div v-if="ssoEnabled" class="sso">
        <template v-if="username">
          <span class="who" :title="`Signed in as ${username}`">{{ username }}</span>
          <button class="sso-btn" @click="logout()">Sign out</button>
        </template>
        <button v-else class="sso-btn" @click="login()">Sign in</button>
      </div>
      <StatusBadge class="live" />
    </header>
    <div v-if="authed && !canWrite && !readonlyBarDismissed" class="readonly-bar">
      <span>You are connected in read-only mode, ask your administrator to grant you write access.</span>
      <button
        class="readonly-bar-close"
        type="button"
        aria-label="Dismiss"
        @click="readonlyBarDismissed = true"
      >
        &times;
      </button>
    </div>
    <div class="body">
      <div class="sidebar-host" :class="{ open: sidebarOpen }"><Sidebar /></div>
      <div v-if="sidebarOpen" class="scrim" @click="sidebarOpen = false" />
      <main class="content">
        <div class="page-watermark" aria-hidden="true" />
        <template v-if="ready">
          <DashboardView v-if="ui.view === 'dashboard'" />
          <DocsView v-else-if="ui.view === 'docs'" />
          <ApiKeysView v-else-if="ui.view === 'api-keys'" />
          <ConfigView v-else-if="ui.view === 'config'" />
          <PluginPageView v-else-if="ui.view === 'plugin-page'" />
          <HostDetailView
            v-else-if="ui.view === 'detail' && ui.selected?.table === 'plugin_docker_host'"
          />
          <ObjectDetailView
            v-else-if="ui.view === 'detail' && DETAIL_TABLES.has(ui.selected?.table ?? '')"
          />
          <ContainerDetailView v-else-if="ui.view === 'detail'" />
          <ResourceListView v-else />
        </template>
      </main>
    </div>
  </div>
</template>

<style scoped>
.app {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.topbar {
  height: var(--topbar-h);
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 0 20px;
  position: relative;
  z-index: 50;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  color: var(--text);
}
.readonly-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 7px 20px;
  text-align: center;
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--warn-soft-fg);
  background: var(--warn-soft-bg);
  border-bottom: 1px solid var(--border);
}
.readonly-bar-close {
  flex: 0 0 auto;
  border: none;
  background: transparent;
  color: inherit;
  font-size: 1.1rem;
  line-height: 1;
  cursor: pointer;
  padding: 0 2px;
  opacity: 0.75;
}
.readonly-bar-close:hover {
  opacity: 1;
}
.brand {
  font-weight: 750;
  font-size: 1.1rem;
  letter-spacing: -0.02em;
  color: var(--brand-ink);
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: calc(var(--sidebar-w) - 38px);
}
.brand-mark {
  width: 30px;
  height: auto;
}
.spacer {
  flex: 1;
}
.sso {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.who {
  color: var(--muted);
  font-size: 0.85rem;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sso-btn {
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 999px;
  padding: 5px 12px;
  font: inherit;
  font-size: 0.82rem;
  font-weight: 500;
  white-space: nowrap;
  flex: none;
  cursor: pointer;
  transition:
    background-color 0.15s ease,
    border-color 0.15s ease;
}
.sso-btn:hover {
  background: var(--surface);
}
.body {
  flex: 1;
  display: flex;
  min-height: 0;
}
.content {
  flex: 1;
  overflow: auto;
  padding: 26px 32px;
  background: var(--bg);
  position: relative;
}
/* faint logo watermark behind every page — never intercepts clicks, never hides content */
.page-watermark {
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  opacity: var(--watermark-opacity);
  background-image: v-bind(markBg);
  background-repeat: no-repeat;
  background-position: center;
  background-attachment: fixed;
  background-size: min(560px, 55vw);
}
/* keep real page content above the watermark */
.content > :not(.page-watermark) {
  position: relative;
  z-index: 1;
}

/* sidebar host: in-flow on desktop, an off-canvas drawer on small screens */
.sidebar-host {
  display: flex;
  flex: 0 0 auto;
  min-height: 0;
}
.sidebar-host :deep(.sidebar) {
  height: 100%;
}
.hamburger {
  display: none; /* desktop: sidebar is always visible */
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  margin-left: -6px;
  border: none;
  background: transparent;
  color: var(--text);
  font-size: 1.3rem;
  line-height: 1;
  cursor: pointer;
  border-radius: 6px;
}
.hamburger:hover {
  background: var(--surface);
}
.scrim {
  display: none;
}

/* ---- tablet / mobile: sidebar becomes a toggleable drawer ---- */
@media (max-width: 900px) {
  .hamburger {
    display: inline-flex;
  }
  .sidebar-host {
    position: fixed;
    top: var(--topbar-h);
    bottom: 0;
    left: 0;
    z-index: 40;
    transform: translateX(-100%);
    transition: transform 0.2s ease;
    box-shadow: var(--shadow-lg);
  }
  .sidebar-host.open {
    transform: translateX(0);
  }
  .scrim {
    display: block;
    position: fixed;
    inset: var(--topbar-h) 0 0 0;
    z-index: 30;
    background: rgba(17, 24, 39, 0.35);
    backdrop-filter: blur(2px);
  }
}
@media (max-width: 700px) {
  .topbar {
    gap: 10px;
    padding: 0 12px;
  }
  .who {
    max-width: 84px;
  }
  .brand {
    min-width: 0;
  }
  .live {
    display: none; /* the connection status is not worth the room on a phone */
  }
  .content {
    padding: 16px 14px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .sidebar-host {
    transition: none;
  }
}
</style>
