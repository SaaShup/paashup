// The agent's PATCH-back after creating a network with no range carries only
// `NetworkID`/`state`, not the subnet Docker auto-assigned — so fetch it from the
// agent's network list as soon as that PATCH lands, instead of waiting for the next
// full host sync.
import type { Db } from '../../../db/types.js';
import { Repository } from '../../../repository/repository.js';
import { getTable } from '../../../model/registry.js';
import { broadcast } from '../../../realtime.js';
import { dispatchWebhooks } from '../../../webhooks.js';
import { META, T } from '../meta.js';
import { serializeNetwork } from '../serialize.js';
import { hostAgent, agentFetch } from './actions.js';

type Row = Record<string, unknown>;

interface AgentNetwork {
  Id?: string;
  IPAM?: { Config?: { Subnet?: string }[] };
}

/** Best-effort: a failure here just means the subnet shows up at the next host sync
 *  instead, same as before this existed — never worth failing the triggering write over. */
export async function fetchAssignedSubnet(db: Db, networkId: number): Promise<void> {
  try {
    const repo = new Repository<Row>(db, getTable(T.network)!);
    const network = await repo.retrieve(networkId);
    if (!network || network.subnet != null || !network.NetworkID) return;
    const agent = await hostAgent(db, network.host);
    if (!agent) return;
    const resp = await agentFetch(`${agent.endpoint}/api/networks`, {}, agent.ca);
    if (!resp.ok) return;
    const list = (await resp.json()) as AgentNetwork[];
    const subnet = list.find((n) => n.Id === network.NetworkID)?.IPAM?.Config?.[0]?.Subnet;
    if (!subnet) return;
    const updated = await repo.update(networkId, { subnet });
    if (!updated) return;
    const data = await serializeNetwork(db, updated);
    broadcast({
      type: 'change',
      event: 'updated',
      object_type: META.network.objectType,
      table: T.network,
      id: networkId,
      data,
    });
    void dispatchWebhooks(db, META.network, 'updated', networkId, data);
  } catch {
    /* the next host sync re-POSTs every network with its real subnet anyway */
  }
}
