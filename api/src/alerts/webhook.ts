import { createHmac } from 'node:crypto';
import type { AlertEvent } from './alert-event.js';

/** `docs/alerts-contract.md`: a receiver which takes longer has failed. */
export const WEBHOOK_TIMEOUT_MS = 5000;

export interface WebhookTarget {
  url: string;
  secret: string;
  timeoutMs?: number;
}

/**
 * Sends one event as `docs/alerts-contract.md` says. Returns `null` once the
 * receiver accepts it, and otherwise why not, safe to log: never an error
 * message, which may quote the address.
 */
export async function postWebhook(
  { url, secret, timeoutMs = WEBHOOK_TIMEOUT_MS }: WebhookTarget,
  event: AlertEvent & { id: string },
  at: Date,
): Promise<string | null> {
  const { id, type, severity, source, occurredAt, message, details } = event;
  const body = JSON.stringify({
    id,
    type,
    severity,
    source,
    occurredAt,
    message,
    details,
  });
  const timestamp = Math.floor(at.getTime() / 1000);
  const signature = createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex');

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Event-Id': id,
        'X-Timestamp': String(timestamp),
        'X-Signature': `sha256=${signature}`,
      },
      body,
      // The signed body goes to the configured address only.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
    return response.ok ? null : `HTTP ${response.status}`;
  } catch (error) {
    const { name, cause } = error as Error & { cause?: { code?: string } };
    return cause?.code ?? name;
  }
}
