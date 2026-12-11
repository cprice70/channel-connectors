import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verify `X-Shopify-Hmac-Sha256`: base64 HMAC-SHA256 of the raw request body,
 * keyed with the app's client secret. Must run on the raw bytes, before JSON parsing.
 */
export function verifyShopifyWebhook(rawBody: string | Buffer, hmacHeader: string | null, clientSecret: string): boolean {
  if (!hmacHeader || !clientSecret) return false;
  const expected = createHmac("sha256", clientSecret).update(rawBody).digest();
  const received = Buffer.from(hmacHeader, "base64");
  return received.length === expected.length && timingSafeEqual(received, expected);
}
