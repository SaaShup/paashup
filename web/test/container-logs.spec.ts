// ContainerLogs.vue: live-streams the agent's logs through the paashup proxy and renders
// them in a (faked) xterm.js pane. `Terminal`/`FitAddon` are ambient CDN globals — a fake is
// installed on `globalThis` for each test — and `ResizeObserver` is stubbed since jsdom
// doesn't implement it.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { api, ApiError } from '../src/api/client';
import ContainerLogs from '../src/components/ContainerLogs.vue';

class FakeTerm {
  written: string[] = [];
  disposed = false;
  scrolledToBottom = 0;
  loadAddon(_addon: unknown) {}
  write(data: string, cb?: () => void) {
    this.written.push(data);
    cb?.();
  }
  reset() {
    this.written = [];
  }
  scrollToBottom() {
    this.scrolledToBottom++;
  }
  dispose() {
    this.disposed = true;
  }
}
class FakeFit {
  fit() {}
}

let lastTerm: FakeTerm | null = null;
/** Records each constructed instance; called from the fake's constructor, not aliased. */
const captureTerm = (t: FakeTerm) => (lastTerm = t);
function installFakeXterm() {
  class FakeTerminal extends FakeTerm {
    open() {}
    constructor(..._args: unknown[]) {
      super();
      captureTerm(this);
    }
  }
  (globalThis as Record<string, unknown>).Terminal = FakeTerminal;
  (globalThis as Record<string, unknown>).FitAddon = { FitAddon: FakeFit };
}
function uninstallFakeXterm() {
  delete (globalThis as Record<string, unknown>).Terminal;
  delete (globalThis as Record<string, unknown>).FitAddon;
}

class FakeResizeObserver {
  observe() {}
  disconnect() {}
}

/** A fake fetch Response whose body a test can feed chunks into (and end, or have aborted)
 *  on demand, standing in for the agent's live log stream. */
function fakeStream(signal?: AbortSignal) {
  const queue: Uint8Array[] = [];
  let pending: ((r: { value?: Uint8Array; done: boolean }) => void) | null = null;
  let ended = false;
  const settle = (r: { value?: Uint8Array; done: boolean }) => {
    if (!pending) return;
    const resolve = pending;
    pending = null;
    resolve(r);
  };
  signal?.addEventListener('abort', () => settle({ done: true }));
  const reader = {
    read: () =>
      new Promise<{ value?: Uint8Array; done: boolean }>((resolve) => {
        if (signal?.aborted) return resolve({ done: true });
        if (queue.length) return resolve({ value: queue.shift(), done: false });
        if (ended) return resolve({ done: true });
        pending = resolve;
      }),
  };
  return {
    response: { body: { getReader: () => reader } } as unknown as Response,
    push: (text: string) => {
      const chunk = new TextEncoder().encode(text);
      if (pending) settle({ value: chunk, done: false });
      else queue.push(chunk);
    },
    end: () => {
      ended = true;
      settle({ done: true });
    },
  };
}

/** Installs `api.stream` as a controllable fake and returns it plus a getter for the
 *  AbortSignal passed on the most recent call. */
function installFakeApiStream() {
  let stream: ReturnType<typeof fakeStream> | undefined;
  let signal: AbortSignal | undefined;
  const spy = vi.spyOn(api, 'stream').mockImplementation(async (_path, sig) => {
    signal = sig;
    stream = fakeStream(sig);
    return stream.response;
  });
  return {
    spy,
    current: () => stream!,
    signal: () => signal,
  };
}

describe('ContainerLogs', () => {
  beforeEach(() => {
    installFakeXterm();
    lastTerm = null;
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  });
  afterEach(() => {
    uninstallFakeXterm();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows the "unavailable" message and never opens a stream when there is no ContainerID', async () => {
    const stream = vi.spyOn(api, 'stream');
    const w = mount(ContainerLogs, {
      props: { path: '/api/plugins/docker/containers/1/logs/', containerId: null },
    });
    await flushPromises();
    expect(w.text()).toContain('logs are unavailable');
    expect(stream).not.toHaveBeenCalled();
    expect(w.find('[data-testid="logs"]').isVisible()).toBe(false);
  });

  it('opens a live stream as soon as it is mounted (no click needed) and renders chunks as they arrive', async () => {
    const { spy, current } = installFakeApiStream();
    const w = mount(ContainerLogs, {
      props: { path: '/api/plugins/docker/containers/1/logs/', containerId: 'cid-1' },
    });
    await flushPromises();
    expect(spy).toHaveBeenCalledWith(
      '/api/plugins/docker/containers/1/logs/stream/',
      expect.anything(),
    );
    expect(w.text()).toContain('live');

    current().push('line one\n');
    await flushPromises();
    current().push('line two\n');
    await flushPromises();
    expect(lastTerm?.written.join('')).toBe('line one\nline two\n');
  });

  it('a failed stream shows the agent error text instead of the pane', async () => {
    vi.spyOn(api, 'stream').mockRejectedValue(new ApiError(502, 'connect ECONNREFUSED'));
    const w = mount(ContainerLogs, {
      props: { path: '/api/plugins/docker/containers/1/logs/', containerId: 'cid-1' },
    });
    await flushPromises();
    expect(w.text()).toContain('connect ECONNREFUSED');
    expect(w.find('[data-testid="logs"]').isVisible()).toBe(false);
  });

  it('Refresh reconnects the stream, replacing what was shown before', async () => {
    const { current } = installFakeApiStream();
    const w = mount(ContainerLogs, {
      props: { path: '/api/plugins/docker/containers/1/logs/', containerId: 'cid-1' },
    });
    await flushPromises();
    current().push('before\n');
    await flushPromises();
    expect(lastTerm?.written.join('')).toContain('before');

    await w.find('button').trigger('click'); // Refresh is the first button
    await flushPromises();
    current().push('after\n');
    await flushPromises();
    expect(lastTerm?.written.join('')).toBe('after\n'); // reset, not appended to the old content
  });

  it('disposes the terminal and aborts the live stream on unmount', async () => {
    const { signal } = installFakeApiStream();
    const w = mount(ContainerLogs, {
      props: { path: '/api/plugins/docker/containers/1/logs/', containerId: 'cid-1' },
    });
    await flushPromises();
    const term = lastTerm!;
    w.unmount();
    await flushPromises();
    expect(signal()?.aborted).toBe(true); // the agent connection was torn down
    expect(term.disposed).toBe(true);
  });

  it('shows a message when the xterm CDN library failed to load', async () => {
    uninstallFakeXterm(); // simulate the CDN being unreachable
    installFakeApiStream();
    const w = mount(ContainerLogs, {
      props: { path: '/api/plugins/docker/containers/1/logs/', containerId: 'cid-1' },
    });
    await flushPromises();
    expect(w.text()).toContain('could not be loaded');
  });
});
