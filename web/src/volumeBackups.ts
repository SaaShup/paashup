// Shared helpers for listing/labelling the backups available to restore from (used by the
// Restore popup and by the "restore into it" step on volume creation).
import { api } from './api/client.js';

export interface Brief {
  id: number;
  display?: string;
}
export interface BackupRow {
  id: number;
  host?: Brief;
  // Not a FK brief: a host refresh deletes and recreates every volume (new id each time),
  // so backups are keyed by name instead, which stays stable across refreshes.
  volume_name: string;
  created_at: string;
  expires_at: string;
}

/** Non-expired backups, newest first. Expiry is checked client-side against `expires_at` —
 *  no per-row network call needed (unlike the old "is this volume empty" check). */
export async function loadAvailableBackups(endpoint: string): Promise<BackupRow[]> {
  const page = await api.list<BackupRow>(endpoint, { ordering: '-id', limit: 500 });
  const now = Date.now();
  return page.results.filter((b) => Date.parse(b.expires_at) > now);
}

function timeOf(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? '?'
    : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function expiresInMinutes(iso: string): number {
  return Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60000));
}

export function backupLabel(b: BackupRow): string {
  const host = b.host?.display ?? 'unknown host';
  return `${b.volume_name} · ${host} · created ${timeOf(b.created_at)} · expires in ${expiresInMinutes(b.expires_at)}m`;
}
