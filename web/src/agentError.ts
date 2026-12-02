// The Docker-agent proxy routes (backup/restore/copy) report an upstream agent failure as
// { success: false, payload: <raw agent response text> } rather than the plain string
// api/client.ts normally expects under `.detail` — unwrap that shape so the agent's actual
// message reaches the user instead of a bare "API 502".
import { ApiError } from './api/client.js';

export function agentErrorMessage(e: unknown): string {
  if (!(e instanceof ApiError)) return String(e);
  const detail = e.detail;
  if (typeof detail === 'string') return detail;
  if (detail && typeof detail === 'object' && 'payload' in detail) {
    const payload = (detail as { payload?: unknown }).payload;
    if (typeof payload === 'string') {
      try {
        const parsed = JSON.parse(payload) as { message?: unknown };
        if (typeof parsed.message === 'string') return parsed.message;
      } catch {
        /* payload wasn't JSON — fall through to the raw text */
      }
      return payload;
    }
  }
  return JSON.stringify(detail);
}
