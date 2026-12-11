import { createHmac, timingSafeEqual } from "node:crypto";

/** The order topics Etsy publishes, registered in the Developer Portal's webhook section. */
export const ETSY_WEBHOOK_TOPICS = ["order.paid", "order.canceled", "order.shipped", "order.delivered"] as const;
export type EtsyWebhookTopic = (typeof ETSY_WEBHOOK_TOPICS)[number];

/** Etsy signs a timestamp with every delivery and expects it refused outside 300 seconds. */
export const ETSY_WEBHOOK_MAX_SKEW_MS = 300_000;

export interface EtsyWebhookHeaders {
  /** `webhook-id`: the same id on each of Etsy's 8 retries. */
  id: string | null;
  /** `webhook-timestamp`: Unix seconds. */
  timestamp: string | null;
  /** `webhook-signature`: space-separated `v1,<base64>` entries. */
  signature: string | null;
}

/** The portal displays the signing secret with a `whsec_` prefix; the key is the base64 after it. */
function signingKey(secret: string): Buffer {
  return Buffer.from(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret, "base64");
}

/** Every `v1` signature the header offers, decoded. Other versions are ignored; a bare base64 value is accepted. */
function offeredSignatures(header: string): Buffer[] {
  const signatures: Buffer[] = [];
  for (const part of header.split(" ")) {
    const entry = part.trim();
    if (!entry) continue;
    const comma = entry.indexOf(",");
    if (comma >= 0 && entry.slice(0, comma) !== "v1") continue;
    const decoded = Buffer.from(comma >= 0 ? entry.slice(comma + 1) : entry, "base64");
    if (decoded.length > 0) signatures.push(decoded);
  }
  return signatures;
}

/**
 * Verify one Etsy webhook delivery: HMAC-SHA256 of `{webhook-id}.{webhook-timestamp}.{raw body}`
 * keyed with the base64-decoded signing secret, and a timestamp inside 300 seconds.
 *
 * Must run on the raw body, before it is parsed — the signature covers those
 * exact bytes, and the id and timestamp are inside the signed string, so a
 * delivery can't be replayed later or rewritten to look like another one. The
 * secret never appears in a return value, an error or a log line.
 */
export function verifyEtsyWebhook(raw: string, headers: EtsyWebhookHeaders, secret: string, now: Date = new Date()): boolean {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !secret) return false;

  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds)) return false;
  if (Math.abs(now.getTime() - seconds * 1000) > ETSY_WEBHOOK_MAX_SKEW_MS) return false;

  const key = signingKey(secret);
  if (key.length === 0) return false;
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${raw}`).digest();

  // Every candidate is compared with timingSafeEqual and the loop never exits
  // early, so the time taken doesn't depend on which entry matched.
  let matched = false;
  for (const candidate of offeredSignatures(signature)) {
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) matched = true;
  }
  return matched;
}
