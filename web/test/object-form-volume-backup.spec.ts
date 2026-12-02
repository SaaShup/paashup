// Creating a Docker volume offers an extra, optional "restore backup" field (see
// ObjectForm.vue's isDockerVolumeCreate) — not shown in edit mode, not shown for any other
// model, and when a backup is picked, submitting creates the volume then restores into it.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { api } from '../src/api/client';
import { useUiStore } from '../src/stores/ui';
import ObjectForm from '../src/components/ObjectForm.vue';

const VOLUME_ENDPOINT = '/api/plugins/docker/volumes/';
const VOLUME_TABLE = 'plugin_docker_volume';
const BACKUP_ENDPOINT = '/api/plugins/docker/volume-backups/';

// `host`/`max_size` as plain integers (not FK refs) — sidesteps the unrelated FK-options
// loading machinery; this test is only about the backup field ObjectForm adds on top.
const SCHEMA_DOC = {
  paths: {},
  components: {
    schemas: {
      DockerVolumeRequest: {
        required: ['host', 'name'],
        properties: {
          host: { type: 'integer' },
          name: { type: 'string' },
          max_size: { type: 'integer' },
        },
      },
      DockerVolume: {
        properties: {
          host: { type: 'integer' },
          name: { type: 'string' },
          max_size: { type: 'integer' },
        },
      },
    },
  },
};

const BACKUPS = [
  {
    id: 11,
    host: { id: 1, display: 'host-a' },
    volume_name: 'source-vol',
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  },
];

function mountForm(object: Record<string, unknown> | null) {
  setActivePinia(createPinia());
  const ui = useUiStore();
  ui.resources = [
    {
      endpoint: VOLUME_ENDPOINT,
      table: VOLUME_TABLE,
      section: 'plugins',
      label: 'Docker volumes',
      model: 'DockerVolume',
      writable: true,
      order: 0,
    },
    {
      endpoint: BACKUP_ENDPOINT,
      table: 'plugin_docker_volume_backup',
      section: 'plugins',
      label: 'Docker volume backups',
      model: 'DockerVolumeBackup',
      writable: false,
      order: 0,
    },
  ] as never;
  return mount(ObjectForm, {
    props: { model: 'DockerVolume', endpoint: VOLUME_ENDPOINT, object },
    attachTo: document.body,
  });
}

function rowFor(w: VueWrapper, field: string) {
  return w.findAll('.row').find((r) => r.find('label').text().startsWith(field));
}

describe('ObjectForm: restore-a-backup field on Docker volume creation', () => {
  beforeEach(() => {
    vi.spyOn(api, 'schema').mockResolvedValue(SCHEMA_DOC as never);
    vi.spyOn(api, 'list').mockImplementation(async (endpoint) =>
      endpoint === BACKUP_ENDPOINT
        ? ({ count: 1, next: null, previous: null, results: BACKUPS } as never)
        : ({ count: 0, next: null, previous: null, results: [] } as never),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('shows the field on create, with the available backup listed', async () => {
    const w = mountForm(null);
    await flushPromises();

    const row = rowFor(w, 'restore backup');
    expect(row).toBeTruthy();
    const options = row!.findAll('option');
    expect(options.some((o) => o.text().includes('source-vol'))).toBe(true);
  });

  it('does not show the field when editing an existing volume', async () => {
    const w = mountForm({ id: 1, host: 1, name: 'vol1', max_size: 0 });
    await flushPromises();

    expect(rowFor(w, 'restore backup')).toBeUndefined();
  });

  it('creates the volume and restores the chosen backup into it', async () => {
    const create = vi.spyOn(api, 'create').mockResolvedValue({ id: 42, name: 'vol1' } as never);
    const post = vi.spyOn(api, 'post').mockResolvedValue({} as never);
    const w = mountForm(null);
    await flushPromises();

    await rowFor(w, 'name')!.find('input').setValue('vol1');
    await rowFor(w, 'host')!.find('input').setValue('1');
    await rowFor(w, 'restore backup')!.find('select').setValue('11');

    await w.find('form').trigger('submit');
    await flushPromises();

    expect(create).toHaveBeenCalledWith(VOLUME_ENDPOINT, expect.objectContaining({ name: 'vol1' }));
    expect(post).toHaveBeenCalledWith(`${VOLUME_ENDPOINT}42/restore/`, { backup_id: 11 });
    expect(w.emitted('saved')).toBeTruthy();
  });

  it('leaving it on "None" only creates the volume, no restore call', async () => {
    const create = vi.spyOn(api, 'create').mockResolvedValue({ id: 42 } as never);
    const post = vi.spyOn(api, 'post').mockResolvedValue({} as never);
    const w = mountForm(null);
    await flushPromises();

    await rowFor(w, 'name')!.find('input').setValue('vol1');
    await rowFor(w, 'host')!.find('input').setValue('1');

    await w.find('form').trigger('submit');
    await flushPromises();

    expect(create).toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(w.emitted('saved')).toBeTruthy();
  });

  it('a failed restore surfaces the error and does not emit saved', async () => {
    vi.spyOn(api, 'create').mockResolvedValue({ id: 42 } as never);
    vi.spyOn(api, 'post').mockRejectedValue(new Error('boom'));
    const w = mountForm(null);
    await flushPromises();

    await rowFor(w, 'name')!.find('input').setValue('vol1');
    await rowFor(w, 'host')!.find('input').setValue('1');
    await rowFor(w, 'restore backup')!.find('select').setValue('11');

    await w.find('form').trigger('submit');
    await flushPromises();

    expect(w.text()).toContain('boom');
    expect(w.emitted('saved')).toBeFalsy();
  });
});
