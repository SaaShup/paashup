// Docker-agent proxy actions, ported from the source DRF @action endpoints. Each
// proxies an HTTP call to the owning host's agent (`host.endpoint` + /api/engine/...)
// and maps an upstream failure to 502. Note: paashup's plugin response layer is
// JSON-only, so `logs` text is returned JSON-encoded (the source used text/html).

import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { Db } from '../../../db/types.js';
import type { PluginRoute, PluginRouteResult } from '../../../plugins/types.js';
import { Repository } from '../../../repository/repository.js';
import { getTable } from '../../../model/registry.js';
import { ValidationError } from '../../../errors.js';
import { splitCredentials } from '../../../webhooks.js';
import { withAgentDispatcher, dispatchedFetch } from '../tls.js';
import { T } from '../meta.js';
import { serializeImage } from '../serialize.js';
import { journalVolume } from '../journal.js';
import { registerRelay, takeRelay } from '../relay.js';

type Row = Record<string, unknown>;

const notFound: PluginRouteResult = { status: 404, body: { detail: 'Not found' } };
const badGateway = (payload: unknown): PluginRouteResult => ({
  status: 502,
  body: { success: false, payload },
});

/**
 * fetch() against the agent, with URL-embedded credentials turned into Basic auth. An https
 * URL is pinned to `ca` (the CA trusted on first use when the host was added) — without it,
 * an https call is refused by the platform's default trust store, since the agent's CA is
 * self-signed.
 */
export async function agentFetch(
  rawUrl: string,
  init: RequestInit = {},
  ca?: string,
): Promise<Response> {
  const { url, authHeader } = splitCredentials(rawUrl);
  const headers: Record<string, string> = {
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  if (authHeader && !headers.Authorization) headers.Authorization = authHeader;
  const opts = await withAgentDispatcher({ ...init, headers }, url, ca);
  return dispatchedFetch(url, opts);
}

/** A host's agent endpoint, its pinned CA (undefined for a plain http endpoint), and the
 *  paasbox base URL that host's agent was told to call back on. */
export async function hostAgent(
  db: Db,
  hostId: unknown,
): Promise<{ endpoint: string; ca?: string; netboxBaseUrl: string } | undefined> {
  const row = await db.get<{ endpoint: string; ca_pem: string | null; netbox_base_url: string }>(
    `SELECT endpoint, ca_pem, netbox_base_url FROM ${T.host} WHERE id = ?`,
    [Number(hostId)],
  );
  return row
    ? { endpoint: row.endpoint, ca: row.ca_pem ?? undefined, netboxBaseUrl: row.netbox_base_url }
    : undefined;
}

export const actionRoutes: PluginRoute[] = [
  {
    // POST /api/plugins/docker/images/{id}/force_pull/
    method: 'POST',
    path: '/api/plugins/docker/images/{id}/force_pull/',
    handler: async ({ db, params }) => {
      const repo = new Repository<Row>(db, getTable(T.image)!);
      const image = await repo.retrieve(Number(params.id));
      if (!image) return notFound;
      const agent = await hostAgent(db, (image as Row).host);
      if (!agent) return notFound;
      const data = { ...(await serializeImage(db, image as Row)), force: true };
      try {
        const resp = await agentFetch(
          `${agent.endpoint}/api/engine/images`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ data }),
          },
          agent.ca,
        );
        const text = await resp.text();
        if (!resp.ok) return badGateway(text);
        return { status: 200, body: { success: true, payload: text ? JSON.parse(text) : null } };
      } catch (err) {
        return badGateway(err instanceof Error ? err.message : String(err));
      }
    },
  },
  {
    // GET /api/plugins/docker/containers/{id}/logs/stream/ — live `docker logs --follow`,
    // relayed from the agent as a never-ending chunked response (already frame-decoded on
    // its side).
    method: 'GET',
    path: '/api/plugins/docker/containers/{id}/logs/stream/',
    handler: async ({ db, params }) => {
      const repo = new Repository<Row>(db, getTable(T.container)!);
      const container = await repo.retrieve(Number(params.id));
      if (!container) return notFound;
      const agent = await hostAgent(db, (container as Row).host);
      const cid = (container as Row).ContainerID;
      if (!agent) return notFound;
      try {
        const resp = await agentFetch(
          `${agent.endpoint}/api/engine/containers/${cid}/logs/stream`,
          {},
          agent.ca,
        );
        if (!resp.ok || !resp.body) {
          const text = await resp.text().catch(() => '');
          return resp.status === 404 ? notFound : badGateway(text);
        }
        return {
          status: 200,
          stream: {
            data: Readable.fromWeb(resp.body as WebReadableStream<Uint8Array>),
            contentType: resp.headers.get('content-type') ?? 'text/plain; charset=utf-8',
          },
        };
      } catch (err) {
        return badGateway(err instanceof Error ? err.message : String(err));
      }
    },
  },
  {
    // POST /api/plugins/docker/containers/{id}/exec/
    method: 'POST',
    path: '/api/plugins/docker/containers/{id}/exec/',
    handler: async ({ db, params, body }) => {
      const cmd = (body as { cmd?: unknown } | null)?.cmd;
      if (!Array.isArray(cmd) || !cmd.every((c) => typeof c === 'string')) {
        throw new ValidationError('invalid cmd', { cmd: ['Expected a list of strings.'] });
      }
      const repo = new Repository<Row>(db, getTable(T.container)!);
      const container = await repo.retrieve(Number(params.id));
      if (!container) return notFound;
      const agent = await hostAgent(db, (container as Row).host);
      const cid = (container as Row).ContainerID;
      if (!agent) return notFound;
      try {
        const resp = await agentFetch(
          `${agent.endpoint}/api/engine/containers/${cid}/exec`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cmd }),
          },
          agent.ca,
        );
        const text = await resp.text();
        if (!resp.ok) return { status: 502, body: text };
        return { status: 200, body: text ? JSON.parse(text) : null };
      } catch (err) {
        return { status: 502, body: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  {
    // POST /api/plugins/docker/volumes/{id}/backup/ — backs up the volume on its own
    // host's agent and records the result (the agent has no listing route of its own,
    // so paasbox is the source of truth for "which backups exist").
    method: 'POST',
    path: '/api/plugins/docker/volumes/{id}/backup/',
    handler: async ({ db, params }) => {
      const repo = new Repository<Row>(db, getTable(T.volume)!);
      const volume = await repo.retrieve(Number(params.id));
      if (!volume) return notFound;
      const agent = await hostAgent(db, (volume as Row).host);
      if (!agent) return notFound;
      try {
        const resp = await agentFetch(
          `${agent.endpoint}/api/engine/volumes/backup`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ data: { name: (volume as Row).name } }),
          },
          agent.ca,
        );
        const text = await resp.text();
        if (!resp.ok) {
          await journalVolume(db, Number(params.id), 'danger', `Backup failed: ${text}`);
          return badGateway(text);
        }
        const result = JSON.parse(text) as { url: string; backup_id: string; created_at: string };
        const expiresAt = new Date(Date.parse(result.created_at) + 60 * 60 * 1000).toISOString();
        const backupRepo = new Repository<Row>(db, getTable(T.volumeBackup)!);
        const row = await backupRepo.create({
          host: (volume as Row).host,
          volume_name: (volume as Row).name,
          backup_id: result.backup_id,
          url: result.url,
          created_at: result.created_at,
          expires_at: expiresAt,
        });
        await journalVolume(
          db,
          Number(params.id),
          'success',
          `Backup created, expires at ${expiresAt}`,
        );
        return { status: 200, body: row };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await journalVolume(db, Number(params.id), 'danger', `Backup failed: ${message}`);
        return badGateway(message);
      }
    },
  },
  {
    // POST /api/plugins/docker/volumes/{id}/restore/ — restores a previously-created
    // backup (by our own row id, not the agent's string backup id) into this volume.
    method: 'POST',
    path: '/api/plugins/docker/volumes/{id}/restore/',
    handler: async ({ db, params, body }) => {
      const backupRowId = (body as { backup_id?: unknown } | null)?.backup_id;
      if (typeof backupRowId !== 'number') {
        throw new ValidationError('invalid backup_id', {
          backup_id: ['This field is required and must be a number.'],
        });
      }
      const repo = new Repository<Row>(db, getTable(T.volume)!);
      const volume = await repo.retrieve(Number(params.id));
      if (!volume) return notFound;
      const destAgent = await hostAgent(db, (volume as Row).host);
      if (!destAgent) return notFound;

      const backupRepo = new Repository<Row>(db, getTable(T.volumeBackup)!);
      const backup = await backupRepo.retrieve(backupRowId);
      if (!backup) return notFound;
      const sourceAgent = await hostAgent(db, (backup as Row).host);
      if (!sourceAgent) return notFound;

      let sourceUsername: string | undefined;
      let sourcePassword: string | undefined;
      try {
        const parsed = new URL(sourceAgent.endpoint);
        sourceUsername = parsed.username ? decodeURIComponent(parsed.username) : undefined;
        sourcePassword = parsed.password ? decodeURIComponent(parsed.password) : undefined;
      } catch {
        // endpoint isn't a parseable URL with embedded creds — proceed without auth.
      }

      // The destination agent never talks to the source agent directly — it has no way
      // to trust its certificate or pass its ACL. Instead it fetches the archive through
      // this one-time relay: paasbox, which already trusts the source agent, streams the
      // archive straight through (no buffering) on the one GET this token allows.
      const relayToken = registerRelay(
        (backup as Row).url as string,
        sourceAgent.ca,
        sourceUsername,
        sourcePassword,
      );
      const relayUrl = `${destAgent.netboxBaseUrl.replace(/\/+$/, '')}/api/plugins/docker/volume-relay/${relayToken}/`;

      try {
        const resp = await agentFetch(
          `${destAgent.endpoint}/api/engine/volumes/restore`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              data: {
                name: (volume as Row).name,
                source_url: relayUrl,
              },
            }),
          },
          destAgent.ca,
        );
        const text = await resp.text();
        if (!resp.ok) {
          await journalVolume(db, Number(params.id), 'danger', `Restore failed: ${text}`);
          return badGateway(text);
        }
        await journalVolume(
          db,
          Number(params.id),
          'success',
          `Restored from backup (${(backup as Row).volume_name}, created ${(backup as Row).created_at})`,
        );
        return { status: 200, body: { success: true, payload: text ? JSON.parse(text) : null } };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await journalVolume(db, Number(params.id), 'danger', `Restore failed: ${message}`);
        return badGateway(message);
      }
    },
  },
  {
    // GET /api/plugins/docker/volume-relay/{token}/ — public (no paasbox auth: the agent
    // calling it has no paasbox token), secured instead by the single-use token minted in
    // the restore route above. Fetches the backup archive from the source agent through
    // paasbox's own pinned connection and streams it straight through, so the agent that's
    // restoring never has to trust (or be allow-listed by) the source agent directly.
    method: 'GET',
    path: '/api/plugins/docker/volume-relay/{token}/',
    handler: async ({ params }) => {
      const entry = params.token ? takeRelay(params.token) : undefined;
      if (!entry) return notFound;
      try {
        // The backup URL itself carries no credentials (see relay.ts) — embed the source
        // agent's own, same as agentFetch() would extract from a `host.endpoint` string.
        let fetchUrl = entry.url;
        if (entry.username !== undefined || entry.password !== undefined) {
          const parsed = new URL(entry.url);
          if (entry.username !== undefined) parsed.username = encodeURIComponent(entry.username);
          if (entry.password !== undefined) parsed.password = encodeURIComponent(entry.password);
          fetchUrl = parsed.toString();
        }
        const resp = await agentFetch(fetchUrl, {}, entry.ca);
        if (!resp.ok || !resp.body) {
          const text = await resp.text().catch(() => '');
          return badGateway(text);
        }
        const contentLength = resp.headers.get('content-length');
        return {
          status: 200,
          stream: {
            data: Readable.fromWeb(resp.body as WebReadableStream<Uint8Array>),
            contentType: resp.headers.get('content-type') ?? undefined,
            contentLength: contentLength ? Number(contentLength) : undefined,
          },
        };
      } catch (err) {
        return badGateway(err instanceof Error ? err.message : String(err));
      }
    },
  },
  {
    // GET /api/plugins/docker/volumes/{id}/empty/ — whether the volume's root has no
    // entries, used by the frontend to only offer empty volumes as a copy destination
    // (restoring into a non-empty volume is refused by the agent anyway).
    method: 'GET',
    path: '/api/plugins/docker/volumes/{id}/empty/',
    handler: async ({ db, params }) => {
      const repo = new Repository<Row>(db, getTable(T.volume)!);
      const volume = await repo.retrieve(Number(params.id));
      if (!volume) return notFound;
      const agent = await hostAgent(db, (volume as Row).host);
      if (!agent) return notFound;
      try {
        const resp = await agentFetch(
          `${agent.endpoint}/api/volumes/${encodeURIComponent((volume as Row).name as string)}/browse?path=`,
          {},
          agent.ca,
        );
        const text = await resp.text();
        if (!resp.ok) return badGateway(text);
        const listing = text ? JSON.parse(text) : null;
        const empty = Array.isArray(listing?.entries) && listing.entries.length === 0;
        return { status: 200, body: { empty } };
      } catch (err) {
        return badGateway(err instanceof Error ? err.message : String(err));
      }
    },
  },
];
