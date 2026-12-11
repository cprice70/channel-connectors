import { AMAZON_LISTINGS_API_VERSION, AMAZON_ORDERS_API_VERSION, AMAZON_US_MARKETPLACE_ID } from "./constants.js";
import { LwaError, type LwaTokenProvider } from "./lwa.js";
import { SpApiError, type SpApiClient } from "./sp-api.js";

export type CheckName = "credentials" | "listings" | "orders";

export interface CheckResult {
  name: CheckName;
  ok: boolean;
  message: string;
}

export interface VerifyResult {
  ok: boolean;
  checks: CheckResult[];
  /** Listings count Amazon reports for the marketplace, when the listings check passes. */
  listingCount: number | null;
}

/** Merchant tokens are uppercase letters and digits, e.g. A2EXAMPLE1234. */
export function isValidSellerId(value: string): boolean {
  return /^[A-Z0-9]{8,20}$/.test(value);
}

function describe(error: unknown, role: string): string {
  if (error instanceof SpApiError) {
    if (error.status === 403) {
      return `Amazon denied access (403). Make sure the app has the ${role} role and the refresh token was created for this seller account.`;
    }
    if (error.status === 400 || error.status === 404) {
      return `Amazon rejected the request (${error.status}): ${error.message}. Check the Seller ID.`;
    }
    if (error.status === 429) return "Amazon is rate limiting this app right now. Try again in a few minutes.";
    return `Amazon returned ${error.status}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Proves a connection can do what version 1 needs, with one cheap call per role:
 * a token exchange, a one-item listings search (Product Listing), and a
 * one-order search (Inventory and Order Tracking).
 */
export async function verifyAmazonConnection(deps: {
  tokens: LwaTokenProvider;
  client: SpApiClient;
  sellerId: string;
  marketplaceId?: string;
  now?: () => Date;
}): Promise<VerifyResult> {
  const marketplaceId = deps.marketplaceId ?? AMAZON_US_MARKETPLACE_ID;
  const checks: CheckResult[] = [];

  try {
    await deps.tokens.getAccessToken();
    checks.push({ name: "credentials", ok: true, message: "Login with Amazon accepted the credentials" });
  } catch (error) {
    checks.push({ name: "credentials", ok: false, message: error instanceof LwaError ? error.message : describe(error, "") });
    return { ok: false, checks, listingCount: null };
  }

  let listingCount: number | null = null;
  try {
    const result = await deps.client.get<{ numberOfResults?: number }>(
      `/listings/${AMAZON_LISTINGS_API_VERSION}/items/${encodeURIComponent(deps.sellerId)}`,
      { marketplaceIds: marketplaceId, pageSize: 1 },
    );
    listingCount = result.numberOfResults ?? null;
    checks.push({
      name: "listings",
      ok: true,
      message: listingCount === null ? "Listings are readable" : `Found ${listingCount} listings in the US store`,
    });
  } catch (error) {
    checks.push({ name: "listings", ok: false, message: describe(error, "Product Listing") });
  }

  try {
    const now = deps.now?.() ?? new Date();
    await deps.client.get(`/orders/${AMAZON_ORDERS_API_VERSION}/orders`, {
      marketplaceIds: marketplaceId,
      createdAfter: new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(),
      maxResultsPerPage: 1,
    });
    checks.push({ name: "orders", ok: true, message: "Orders are readable" });
  } catch (error) {
    checks.push({ name: "orders", ok: false, message: describe(error, "Inventory and Order Tracking") });
  }

  return { ok: checks.every((c) => c.ok), checks, listingCount };
}
