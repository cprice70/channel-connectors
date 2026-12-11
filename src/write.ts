/**
 * The outcome of setting a listing's quantity on a marketplace.
 *
 * - `rejected`: the marketplace refused this value or this listing; repeating it won't help.
 * - `retryable`: throttled, a server error or no answer; the same call may succeed later.
 * - `auth`: the access token was refused; the caller needs a fresh grant.
 *
 * Setting an absolute quantity is safe to repeat, so write functions never retry themselves.
 */
export type QuantityWriteResult = { ok: true; listingState?: ListingStateChange } | { ok: false; kind: "rejected" | "retryable" | "auth"; message: string };

/**
 * What a write did to the listing itself, for marketplaces where a listing can be
 * taken off sale (Etsy): `active` (quantities set), `deactivated` (taken off sale
 * because every quantity would be 0), `reactivated` (put back on sale), `renewed`
 * (a sold-out listing renewed and put back on sale, for the marketplace's listing fee),
 * `inactive` (already off sale or sold out; nothing written), `gone` (the
 * marketplace no longer has the listing; nothing written).
 */
export type ListingStateChange = "active" | "deactivated" | "reactivated" | "renewed" | "inactive" | "gone";

export function classifyWriteStatus(status: number): "rejected" | "retryable" | "auth" {
  if (status === 401 || status === 403) return "auth";
  if (status === 429 || status >= 500) return "retryable";
  return "rejected";
}

/** A request that never got an answer (network error or timeout). */
export function unreachable(what: string, cause: unknown): QuantityWriteResult {
  return { ok: false, kind: "retryable", message: `Couldn't reach ${what}: ${cause instanceof Error ? cause.message : String(cause)}` };
}

export const WRITE_TIMEOUT_MS = 20_000;
