import { describe, it, expect, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { api } from '../src/api/client';
import { useUiStore } from '../src/stores/ui';
import { useConnectionStore } from '../src/stores/connection';
import HostDetailView from '../src/views/HostDetailView.vue';
import ObjectForm from '../src/components/ObjectForm.vue';

function mountDetail() {
  setActivePinia(createPinia());
  const ui = useUiStore();
  ui.resources = [
    { endpoint: '/api/plugins/docker/hosts/', table: 'plugin_docker_host', section: 'docker', label: 'Hosts', writable: true, order: 0 },
    { endpoint: '/api/plugins/docker/registries/', table: 'plugin_docker_registry', section: 'docker', label: 'Registries', writable: true, order: 0 },
    { endpoint: '/api/plugins/docker/containers/', table: 'plugin_docker_container', section: 'docker', label: 'Containers', model: 'DockerContainer', writable: true, order: 0 },
    { endpoint: '/api/plugins/docker/images/', table: 'plugin_docker_image', section: 'docker', label: 'Images', writable: true, order: 0 },
    { endpoint: '/api/plugins/docker/volumes/', table: 'plugin_docker_volume', section: 'docker', label: 'Volumes', writable: true, order: 0 },
    {
      endpoint: '/api/plugins/docker/networks/',
      table: 'plugin_docker_network',
      section: 'docker',
      label: 'Networks',
      model: 'DockerNetwork',
      writable: true,
      order: 0,
    },
    { endpoint: '/api/extras/journal-entries/', table: 'extras_journalentry', section: 'extras', label: 'Journal', writable: true, order: 0 },
  ] as never;
  ui.openDetail(
    {
      endpoint: '/api/plugins/docker/hosts/',
      table: 'plugin_docker_host',
      section: 'docker',
      label: 'Hosts',
      writable: true,
      order: 0,
    } as never,
    1,
  );
  return mount(HostDetailView);
}

describe('HostDetailView — Networks section live update', () => {
  it('a plain live update (no reload racing it) is applied straight away', async () => {
    vi.spyOn(api, 'retrieve').mockResolvedValue({
      id: 1,
      name: 'pc',
      display: 'pc',
      endpoint: 'http://x',
      state: 'created',
    } as never);
    vi.spyOn(api, 'list').mockResolvedValue({ results: [], count: 0 } as never);
    const w = mountDetail();
    await flushPromises();

    const connection = useConnectionStore();
    const network = {
      id: 31,
      display: 'ethth',
      driver: 'bridge',
      host: { id: 1, display: 'pc' },
      subnet: null,
      state: 'creating',
      used_by: [],
    };
    connection.record({
      type: 'change',
      event: 'created',
      object_type: 'plugins.dockernetwork',
      table: 'plugin_docker_network',
      id: 31,
      data: network,
    });
    await flushPromises();
    expect(w.text()).toContain('Creating');

    const updated = { ...network, NetworkID: 'fake', subnet: '172.29.0.0/16', state: 'created' };
    connection.record({
      type: 'change',
      event: 'updated',
      object_type: 'plugins.dockernetwork',
      table: 'plugin_docker_network',
      id: 31,
      data: updated,
    });
    await flushPromises();
    expect(w.text()).toContain('172.29.0.0/16');
    expect(w.text()).toContain('Created');
  });

  it('a save-triggered category reload that resolves late must not clobber a live update that already landed', async () => {
    // Real-world sequence that left a network stuck on "Creating": the "+" form's POST
    // returns immediately, its `@saved` handler re-GETs the category, and if the agent's
    // live update lands before that GET resolves, the GET's stale snapshot clobbers it.
    vi.spyOn(api, 'retrieve').mockResolvedValue({
      id: 1,
      name: 'pc',
      display: 'pc',
      endpoint: 'http://x',
      state: 'created',
    } as never);
    vi.spyOn(api, 'schema').mockResolvedValue({
      paths: {},
      components: {
        schemas: {
          DockerNetworkRequest: {
            required: ['host', 'name'],
            properties: { host: { type: 'integer' }, name: { type: 'string' } },
          },
        },
      },
    } as never);
    let reloadResolve: (v: unknown) => void = () => {};
    let stallNextCategoryReload = false;
    vi.spyOn(api, 'list').mockImplementation(((
      endpoint: string,
      params?: Record<string, unknown>,
    ) => {
      const isCategoryReload = endpoint === '/api/plugins/docker/networks/' && params?.limit === 200;
      if (isCategoryReload && stallNextCategoryReload) {
        stallNextCategoryReload = false;
        return new Promise((resolve) => {
          reloadResolve = resolve;
        });
      }
      return Promise.resolve({ results: [], count: 0 });
    }) as never);
    const w = mountDetail();
    await flushPromises();

    const connection = useConnectionStore();
    const network = {
      id: 31,
      display: 'ethth',
      driver: 'bridge',
      host: { id: 1, display: 'pc' },
      subnet: null,
      state: 'creating',
      used_by: [],
    };
    connection.record({
      type: 'change',
      event: 'created',
      object_type: 'plugins.dockernetwork',
      table: 'plugin_docker_network',
      id: 31,
      data: network,
    });
    await flushPromises();

    // Open the add form and fire its `saved` event, as ObjectForm does right after its own
    // POST resolves — this is what triggers onSaved()'s category reload.
    stallNextCategoryReload = true;
    const addBtn = w.findAll('button.add').find((b) => b.attributes('title') === 'Add Network');
    await addBtn?.trigger('click');
    await flushPromises();
    w.findComponent(ObjectForm).vm.$emit('saved');
    await flushPromises(); // the reload's GET is now in flight, stalled

    const updated = { ...network, NetworkID: 'fake', subnet: '172.29.0.0/16', state: 'created' };
    connection.record({
      type: 'change',
      event: 'updated',
      object_type: 'plugins.dockernetwork',
      table: 'plugin_docker_network',
      id: 31,
      data: updated,
    });
    await flushPromises();
    expect(w.text()).toContain('172.29.0.0/16'); // live update applied correctly

    // The stale reload (started before the agent finished) finally resolves.
    reloadResolve({ results: [{ ...network }], count: 1 });
    await flushPromises();

    expect(w.text()).toContain('172.29.0.0/16');
    expect(w.text()).toContain('Created');
    expect(w.text()).not.toContain('Creating');
  });
});
