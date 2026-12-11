import { EtsyApiError, type EtsyClient } from "./client.js";
import { EtsyAuthError } from "./oauth.js";

export type EtsyCheckName = "credentials" | "shop" | "listings" | "orders";

export interface EtsyCheckResult {
  name: EtsyCheckName;
  ok: boolean;
  message: string;
}

export interface EtsyVerifyResult {
  ok: boolean;
  checks: EtsyCheckResult[];
  /** "temporary" when Etsy was busy or unreachable and a retry may pass; null when every check passed. */
  failure: "definite" | "temporary" | null;
  shopName: string | null;
  listingCount: number | null;
}

/**
 * Rate limits, Etsy server errors, network failures, timeouts and anything
 * else this check doesn't recognize. Only the specific Etsy error shapes below
 * are definite; an unrecognized error is assumed transient so a shop isn't
 * marked as needing attention over something that might just be a bug or a
 * one-off failure on this check's end.
 */
export function isTemporaryEtsyFailure(error: unknown): boolean {
  if (error instanceof EtsyAuthError) return error.reason === "unreachable" || error.reason === "unexpected";
  if (error instanceof EtsyApiError) return error.status === 429 || error.status >= 500;
  return true;
}

const isKnownNetworkFailure = (error: unknown): boolean =>
  error instanceof Error && (error.name === "TypeError" || error.name === "TimeoutError" || error.name === "AbortError");

/**
 * Never returns an unrecognized error's raw message: that text can come from
 * anywhere this check calls out (including a database error surfaced through
 * `getAccessToken`) and is stored in `last_error`, which the browser shows.
 */
function describeFailure(error: unknown, access: string): string {
  if (error instanceof EtsyAuthError) return error.message;
  if (error instanceof EtsyApiError) {
    if (error.status === 401) return "Etsy rejected this connection's access (401). Reconnect the shop.";
    if (error.status === 403) return `Etsy denied access to ${access} (403). Reconnect the shop and approve all requested access.`;
    if (error.status === 404) return "Etsy couldn't find this shop (404). It may have been closed.";
    if (error.status === 429) return "Etsy is rate limiting these requests right now; will retry.";
    if (error.status >= 500) return `Etsy returned ${error.status}; will retry.`;
    return `Etsy returned ${error.status}: ${error.message}`;
  }
  if (isKnownNetworkFailure(error)) return "Etsy didn't respond; will retry.";
  return "The check couldn't finish; will retry.";
}

/**
 * Proves a stored Etsy connection still has what this check needs, one call per
 * scope: the token (refreshing if due), the shop (shops_r), one active listing
 * (listings_r) and one receipt (transactions_r, status only).
 */
export async function verifyEtsyConnection(deps: {
  client: EtsyClient;
  getAccessToken: () => Promise<string>;
  shopId: string;
  userId: string;
}): Promise<EtsyVerifyResult> {
  const checks: EtsyCheckResult[] = [];
  let shopName: string | null = null;
  let listingCount: number | null = null;
  const shopPath = `/shops/${encodeURIComponent(deps.shopId)}`;

  const failed = (name: EtsyCheckName, message: string, failure: "definite" | "temporary"): EtsyVerifyResult => {
    checks.push({ name, ok: false, message });
    return { ok: false, checks, failure, shopName, listingCount };
  };
  const threw = (name: EtsyCheckName, error: unknown, access: string) =>
    failed(name, describeFailure(error, access), isTemporaryEtsyFailure(error) ? "temporary" : "definite");

  try {
    await deps.getAccessToken();
    checks.push({ name: "credentials", ok: true, message: "Etsy accepted this connection's access" });
  } catch (error) {
    return threw("credentials", error, "the shop");
  }

  try {
    const shop = await deps.client.get<{ shop_name: string; user_id: number }>(shopPath);
    if (String(shop.user_id) !== deps.userId) {
      return failed("shop", "This Etsy shop now belongs to a different Etsy account. Reconnect with the shop owner's account.", "definite");
    }
    shopName = shop.shop_name;
    checks.push({ name: "shop", ok: true, message: `Shop ${shop.shop_name} is readable` });
  } catch (error) {
    return threw("shop", error, "the shop");
  }

  try {
    const listings = await deps.client.get<{ count: number }>(`${shopPath}/listings`, { state: "active", limit: 1 });
    listingCount = listings.count;
    checks.push({ name: "listings", ok: true, message: `Found ${listings.count} active listings` });
  } catch (error) {
    return threw("listings", error, "listings");
  }

  try {
    await deps.client.probe(`${shopPath}/receipts`, { limit: 1 });
    checks.push({ name: "orders", ok: true, message: "Orders are readable" });
  } catch (error) {
    return threw("orders", error, "orders");
  }

  return { ok: true, checks, failure: null, shopName, listingCount };
}
