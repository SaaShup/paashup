// Minimal NetBox-compatible journal entries (/api/extras/journal-entries/). The
// Docker agent (and other NetBox clients) POST journal entries after operations;
// this registers a permissive entity so those writes succeed. Table is created by
// migration 0008. Registered at import — server.ts imports this module for the side effect.
import type { Db } from './db/types.js';
import type { TableMeta } from './model/meta-types.js';
import { allTables, getTable, registerEntity, registryVersion } from './model/registry.js';
import { registerRoute } from './plugins/runtime.js';
import { broadcast } from './realtime.js';

export const JOURNAL_TABLE = 'extras_journalentry';

const ident = (name: string): string => '`' + name.replace(/`/g, '``') + '`';

/** The current `name` of a row, to snapshot into a journal entry at write time. Null if the
 *  row (or its table) is gone, or has no `name` column. */
export async function nameOf(db: Db, table: string, id: number): Promise<string | null> {
  try {
    const row = await db.get<{ name?: unknown }>(`SELECT name FROM ${ident(table)} WHERE id = ?`, [
      id,
    ]);
    return row?.name == null ? null : String(row.name);
  } catch {
    return null;
  }
}

// `assigned_object_type` -> table, rebuilt whenever a plugin registers an entity (same
// cache-invalidation pattern as the serializer's own objectType lookup).
let objectTypeToTable: Record<string, string> = {};
let lookupsVersion = -1;
function tableForObjectType(objectType: string): string | undefined {
  if (lookupsVersion !== registryVersion()) {
    objectTypeToTable = {};
    for (const meta of allTables()) {
      objectTypeToTable[meta.objectType] = meta.table;
      for (const alias of meta.objectTypeAliases ?? []) objectTypeToTable[alias] = meta.table;
    }
    lookupsVersion = registryVersion();
  }
  return objectTypeToTable[objectType];
}

export async function snapshotJournalEntryName(
  db: Db,
  table: string,
  row: Record<string, unknown>,
): Promise<void> {
  if (table !== JOURNAL_TABLE || row.assigned_object_name != null) return;
  const objectType = row.assigned_object_type;
  const objectId = row.assigned_object_id;
  if (typeof objectType !== 'string' || typeof objectId !== 'number') return;
  const objectTable = tableForObjectType(objectType);
  if (!objectTable || !getTable(objectTable)) return;
  const name = await nameOf(db, objectTable, objectId);
  if (name == null) return;
  await db.execute(`UPDATE ${ident(JOURNAL_TABLE)} SET assigned_object_name = ? WHERE id = ?`, [
    name,
    Number(row.id),
  ]);
  row.assigned_object_name = name; // keep the response/broadcast payload in sync with storage
}

const col = (
  name: string,
  tsKind: 'string' | 'number',
  writable = true,
): TableMeta['columns'][number] => ({
  name,
  column: name,
  tsKind,
  nullable: true,
  writable,
  required: false,
});

const journalMeta: TableMeta = {
  model: 'JournalEntry',
  table: JOURNAL_TABLE,
  section: 'extras',
  endpoint: '/api/extras/journal-entries/',
  origin: 'core',
  pk: 'id',
  pkKind: 'number',
  objectType: 'extras.journalentry',
  readOnly: false,
  relations: [],
  counts: [],
  columns: [
    // `genericRel` lets the serializer resolve a nested `assigned_object` brief (the
    // actual VM / container / cloud name), instead of the UI only ever showing the raw
    // type + id pair.
    { ...col('assigned_object_type', 'string'), genericRel: 'assigned_object' },
    { ...col('assigned_object_id', 'number'), genericRel: 'assigned_object' },
    col('assigned_object_name', 'string'),
    // `kind` is a NetBox choice: clients (and the Docker agent) send a plain string, but
    // NetBox's own API returns `{value, label}`. Modelling it as an enum lets both shapes
    // validate (the migration's transform extracts `.value`) and serializes it as a choice.
    {
      name: 'kind',
      column: 'kind',
      tsKind: 'string',
      nullable: true,
      writable: true,
      required: false,
      enum: ['info', 'success', 'warning', 'danger'],
      enumLabels: { info: 'Info', success: 'Success', warning: 'Warning', danger: 'Danger' },
    },
    col('comments', 'string'),
    col('created', 'string', false),
    col('last_updated', 'string', false),
  ],
};

registerEntity(journalMeta);

// ---- bulk purge -----------------------------------------------------------------

registerRoute({
  method: 'DELETE',
  path: '/api/extras/journal-entries/purge/',
  handler: async ({ db, query }) => {
    const cutoff = query.get('created__lt');
    const where = cutoff ? ` WHERE created < ?` : '';
    const params = cutoff ? [cutoff] : [];
    const { affectedRows: count } = await db.execute(
      `DELETE FROM ${ident(JOURNAL_TABLE)}${where}`,
      params,
    );
    if (count > 0) {
      broadcast({
        type: 'change',
        event: 'purged',
        object_type: journalMeta.objectType,
        table: JOURNAL_TABLE,
        data: { count },
      });
    }
    return { status: 200, body: { count } };
  },
});
