// Host write routes. Hosts mostly ride generic CRUD, but three things need custom
// handling that the generic path can't express:
//  - POST: mint a static API token for the host's agent and attach it, so the
//    "[Docker] Add host" webhook can transmit it. The token is included only in the
//    create response/webhook (never on plain reads). Also seeds the default registry.
//  - PUT/PATCH (single id, and bulk on the bare collection — the agent uses both): a
//    refresh (operation="refresh") marks the host "refreshing". Like NetBox, the agent
//    then clears the stale resources itself (bulk DELETE) and re-sends its inventory.
//    The generic bulk-CRUD path doesn't know either of these, so both shapes are
//    handled here, sharing updateOneHost().
//  - DELETE: revoke the host's token so it can't outlive the host.
import type { Db } from '../../../db/types.js';
import type { PluginRoute } from '../../../plugins/types.js';
import { Repository } from '../../../repository/repository.js';
import { getTable } from '../../../model/registry.js';
import { fireHooks } from '../../../plugins/runtime.js';
import { broadcast } from '../../../realtime.js';
import { dispatchWebhooks, type DeliveryResult } from '../../../webhooks.js';
import { createToken } from '../../../auth.js';
import { applyOriginDefaults } from '../../../api/origin.js';
import { META, T } from '../meta.js';
import { serializeHost } from '../serialize.js';
import { journalHost } from '../journal.js';
import { pinAgentCa } from '../tls.js';
import { ValidationError } from '../../../errors.js';

type Row = Record<string, unknown>;
type Obj = Record<string, unknown>;
const ident = (name: string): string => '`' + name.replace(/`/g, '``') + '`';

/** Username that owns auto-minted host tokens (a non-interactive service account). */
const SERVICE_USER = process.env.PB_DOCKER_AGENT_USER || 'docker-agent';

/** Emit a host change to the realtime feed, fire-and-forget. */
function emitHost(db: Db, event: 'created' | 'updated' | 'deleted', id: number, data: Obj): void {
  broadcast({ type: 'change', event, object_type: META.host.objectType, table: T.host, id, data });
  void dispatchWebhooks(db, META.host, event, id, data);
}
async function registerWithAgent(
  db: Db,
  webhookEvent: 'created' | 'updated',
  broadcastEvent: 'created' | 'updated',
  id: number,
  data: Obj,
  opts: { broadcastOnUnreachable?: boolean } = {},
): Promise<{ authRequired: boolean; unreachable: boolean; state?: string }> {
  const results = await dispatchWebhooks(db, META.host, webhookEvent, id, data);
  // Diagnostics: exactly what each matching webhook got back, so a retry that still doesn't
  // flip the host's state is visible in the journal instead of looking like nothing happened.
  const summary = results.length
    ? results
        .map(
          (r: DeliveryResult) =>
            `HTTP ${r.status ?? '(no response)'}${r.error ? ` — ${r.error}` : ''}`,
        )
        .join('; ')
    : 'no "Add host"/"Modify host" webhook matched this event';
  const authRequired = results.some((r: DeliveryResult) => r.status === 401 || r.status === 403);
  const registered = results.length > 0 && results.every((r: DeliveryResult) => r.success);
  const unreachable = results.length > 0 && !authRequired && !registered;
  let state: string | undefined;
  if (authRequired) {
    state = 'error';
    await db.execute(`UPDATE ${ident(T.host)} SET state = 'error' WHERE id = ?`, [id]);
    await journalHost(
      db,
      id,
      'danger',
      `Agent rejected the credentials while registering the host: ${summary}. Edit the host and re-enter them.`,
    );
  } else if (registered && data.state === 'error') {
    state = 'created';
    await db.execute(
      `UPDATE ${ident(T.host)} SET state = 'created' WHERE id = ? AND state = 'error'`,
      [id],
    );
    await journalHost(
      db,
      id,
      'success',
      `Agent accepted the credentials; host registered (${summary}).`,
    );
  } else if (data.state === 'error') {
    await journalHost(db, id, 'warning', `Registration retry did not succeed either: ${summary}.`);
  }
  if (!unreachable || opts.broadcastOnUnreachable !== false) {
    const { token: _token, ...broadcastData } = data;
    broadcast({
      type: 'change',
      event: broadcastEvent,
      object_type: META.host.objectType,
      table: T.host,
      id,
      data: state ? { ...broadcastData, state } : broadcastData,
    });
  }
  return state ? { authRequired, unreachable, state } : { authRequired, unreachable };
}

/** Find or create the service user that owns host tokens. Null if users aren't available. */
async function serviceUserId(db: Db): Promise<number | null> {
  try {
    const row = await db.get<{ id: number }>('SELECT id FROM users_user WHERE username = ?', [
      SERVICE_USER,
    ]);
    if (row) return Number(row.id);
    const res = await db.execute(
      `INSERT INTO users_user (username, email, first_name, last_name, is_active, date_joined)
       VALUES (?, '', '', '', 1, ?)`,
      [SERVICE_USER, new Date().toISOString()],
    );
    return res.insertId;
  } catch {
    return null; // users table unavailable
  }
}

/**
 * Mint a static, write-enabled API token for the host's agent and attach it (token_id).
 * Best-effort: on a minimal deploy without the auth_token/users tables the host is
 * simply created without a token.
 */
async function attachHostToken(db: Db, hostId: number, name: string): Promise<void> {
  const userId = await serviceUserId(db);
  if (userId == null) return;
  try {
    const { id } = await createToken(db, {
      userId,
      writeEnabled: true,
      description: `Docker host: ${name}`,
    });
    await db.execute(`UPDATE ${ident(T.host)} SET token_id = ? WHERE id = ?`, [id, hostId]);
  } catch {
    /* auth_token table absent → host has no token */
  }
}

/** Create one host: persist it, mint+attach its agent token, seed the default registry. */
async function createOneHost(db: Db, body: Row, origin: string): Promise<Obj> {
  const meta = getTable(T.host)!;
  applyOriginDefaults(meta, body, origin); // default netbox_base_url from the request (issue #33)
  const repo = new Repository<Row>(db, meta);
  const created = await repo.create(body);
  const id = Number((created as { id: number }).id);
  const { authRequired: caAuthRequired } = await pinAgentCa(
    db,
    id,
    String((created as { endpoint?: unknown }).endpoint ?? ''),
  );
  await attachHostToken(db, id, String((created as { name?: unknown }).name ?? ''));
  await fireHooks(db, T.host, 'created', id, created); // seeds the default "dockerhub" registry
  const out = await serializeHost(db, (await repo.retrieve(id))!, { withToken: true });
  const { authRequired, unreachable, state } = await registerWithAgent(
    db,
    'created',
    'created',
    id,
    out,
    {
      broadcastOnUnreachable: false,
    },
  );
  if (unreachable && !caAuthRequired) {
    await deleteHost(db, id);
    throw new ValidationError('Host unreachable', {
      endpoint: ["Could not reach the agent at this address. Check the URL and that it's running."],
    });
  }
  if (state) out.state = state;
  return authRequired || caAuthRequired ? { ...out, authRequired: true } : out;
}

/**
 * Purge a host's discovered resources in dependency order. Containers go first:
 * deleting them cascades their child rows (mounts/network_settings), releasing the
 * ON DELETE RESTRICT references that would otherwise block deleting volumes and
 * networks. Images follow once no container references them. Registries are kept.
 */
async function purgeHostResources(tx: Db, hostId: number): Promise<void> {
  for (const table of [T.container, T.image, T.volume, T.network]) {
    await tx.execute(`DELETE FROM ${ident(table)} WHERE host_id = ?`, [hostId]);
  }
}

const createRoute: PluginRoute = {
  method: 'POST',
  path: META.host.endpoint,
  handler: async ({ db, body, origin }) => {
    if (Array.isArray(body)) {
      const out: Obj[] = [];
      for (const item of body) out.push(await createOneHost(db, (item ?? {}) as Row, origin));
      return { status: 201, body: out };
    }
    return { status: 201, body: await createOneHost(db, (body ?? {}) as Row, origin) };
  },
};

/**
 * Apply one update to a host: translate operation="refresh" into state="refreshing"
 * (the resources it discovered are kept — the agent receives them in the webhook and
 * deletes them itself, like on NetBox), re-pin the CA on a changed endpoint, then tell
 * the realtime feed and the webhooks. Undefined when there is no such host.
 */
async function updateOneHost(
  db: Db,
  id: number,
  data: Row,
  opts: { fromAgentReport?: boolean } = {},
): Promise<Obj | undefined> {
  const repo = new Repository<Row>(db, getTable(T.host)!);
  const existing = await repo.retrieve(id);
  if (!existing) return undefined;
  if (data.operation === 'refresh') data.state = 'refreshing';
  // Whether this update is the user (re)setting the endpoint — e.g. retrying with corrected
  // credentials after an auth failure, or deliberately resubmitting the same URL to force a
  // re-pin after the agent's CA rotated — as opposed to the agent's own bulk heartbeat/report
  // (state, inventory…), which echoes the same endpoint back on every refresh/restart and
  // must not be mistaken for a change (that re-pinned the CA, and journaled it, on every
  // single report — see issue with runaway extras_journalentry growth). Only the latter
  // compares against the stored value; a single-host edit always honors an explicit endpoint.
  const endpointChanged =
    typeof data.endpoint === 'string' &&
    (!opts.fromAgentReport || data.endpoint !== existing.endpoint);
  await repo.update(id, data);
  // A changed endpoint re-pins the CA (trust-on-first-use again) — or clears it for http.
  let caAuthRequired = false;
  if (endpointChanged) {
    caAuthRequired = (await pinAgentCa(db, id, data.endpoint as string)).authRequired;
  }

  const out = await serializeHost(db, (await repo.retrieve(id))!);
  let authRequired = false;
  if (endpointChanged) {
    const forAgent = await serializeHost(db, (await repo.retrieve(id))!, { withToken: true });
    const r = await registerWithAgent(db, 'created', 'updated', id, forAgent);
    authRequired = r.authRequired;
    if (r.state) out.state = r.state;
  } else {
    emitHost(db, 'updated', id, out);
  }
  await fireHooks(db, T.host, 'updated', id, out); // like the generic CRUD (e.g. VM linking)
  return authRequired || caAuthRequired ? { ...out, authRequired: true } : out;
}

const updateRoutes: PluginRoute[] = (['PUT', 'PATCH'] as const).map((method): PluginRoute => ({
  method,
  path: `${META.host.endpoint}{id}/`,
  handler: async ({ db, params, body }) => {
    const id = Number(params.id);
    const out = await updateOneHost(db, id, { ...((body ?? {}) as Row) });
    return out ? { status: 200, body: out } : { status: 404, body: { detail: 'Not found' } };
  },
}));

/**
 * Bulk PUT/PATCH on the host collection (NetBox-style: an array of objects, each
 * carrying its own id — this is how the Docker agent reports back after a refresh,
 * and how it announces its own version on restart). The generic bulk-CRUD path
 * doesn't know about "refresh" or the agent's TLS pin, so hosts need their own.
 */
const bulkUpdateRoutes: PluginRoute[] = (['PUT', 'PATCH'] as const).map((method): PluginRoute => ({
  method,
  path: META.host.endpoint,
  handler: async ({ db, body }) => {
    if (!Array.isArray(body)) {
      return {
        status: 400,
        body: { detail: 'Bulk update expects a list of objects (each with an id).' },
      };
    }
    const out: Obj[] = [];
    for (const item of body as Row[]) {
      const id = Number(item.id);
      if (!Number.isFinite(id)) {
        return { status: 400, body: { detail: 'Each item must include "id".' } };
      }
      const data: Row = { ...item };
      delete data.id;
      const updated = await updateOneHost(db, id, data, { fromAgentReport: true });
      if (updated) out.push(updated);
    }
    return { status: 200, body: out };
  },
}));

/**
 * Delete a host with what it discovered, revoke its token and tell the realtime feed and
 * the webhooks. False when there is no such host.
 */
export async function deleteHost(db: Db, id: number): Promise<boolean> {
  const repo = new Repository<Row>(db, getTable(T.host)!);
  const existing = await repo.retrieve(id);
  if (!existing) return false;
  // token_id isn't a serialized column — read it directly so we can revoke it.
  const tok = await db.get<{ token_id: number | null }>(
    `SELECT token_id FROM ${ident(T.host)} WHERE id = ?`,
    [id],
  );
  const prechange = await serializeHost(db, existing); // for the "[Docker] Delete host" webhook
  await db.transaction(async (tx) => {
    await purgeHostResources(tx, id);
    await new Repository<Row>(tx, getTable(T.host)!).destroy(id);
  });
  if (tok?.token_id) {
    try {
      await db.execute('DELETE FROM auth_token WHERE id = ?', [tok.token_id]);
    } catch {
      /* auth_token table absent → nothing to revoke */
    }
  }
  await fireHooks(db, T.host, 'deleted', id);
  emitHost(db, 'deleted', id, prechange);
  return true;
}

const deleteRoute: PluginRoute = {
  method: 'DELETE',
  path: `${META.host.endpoint}{id}/`,
  handler: async ({ db, params }) =>
    (await deleteHost(db, Number(params.id)))
      ? { status: 204 }
      : { status: 404, body: { detail: 'Not found' } },
};

export const hostWriteRoutes: PluginRoute[] = [
  createRoute,
  ...updateRoutes,
  ...bulkUpdateRoutes,
  deleteRoute,
];
