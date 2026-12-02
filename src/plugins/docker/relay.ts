// In-memory, single-use tokens for the volume-backup relay: paasbox fetches the backup
// archive from the source agent over its own pinned connection and streams it straight
// through to whichever agent is restoring.
import { randomUUID } from 'node:crypto';

interface RelayEntry {
  url: string;
  ca?: string;
  username?: string;
  password?: string;
  expires: number;
}

const TTL_MS = 10 * 60 * 1000; // restore is one synchronous round trip; generous margin
const relays = new Map<string, RelayEntry>();

setInterval(() => {
  const now = Date.now();
  for (const [token, entry] of relays) if (entry.expires < now) relays.delete(token);
}, 60_000).unref();

export function registerRelay(
  url: string,
  ca: string | undefined,
  username: string | undefined,
  password: string | undefined,
): string {
  const token = randomUUID();
  relays.set(token, { url, ca, username, password, expires: Date.now() + TTL_MS });
  return token;
}

/** Single-use: gone whether or not it was found/still valid. */
export function takeRelay(token: string): RelayEntry | undefined {
  const entry = relays.get(token);
  relays.delete(token);
  if (!entry || entry.expires < Date.now()) return undefined;
  return entry;
}
