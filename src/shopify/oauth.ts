import { createHmac, timingSafeEqual } from "node:crypto";

type Fetch = typeof fetch;

/** Version 1 needs to read the catalog and locations, and to adjust stock when a marketplace sells. */
export const SHOPIFY_SCOPES = ["read_products", "read_inventory", "write_inventory", "read_locations"] as const;

const SHOP_DOMAIN = /^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/;

/** Accepts "acme", "acme.myshopify.com" or a pasted admin URL; returns the canonical domain or null. */
export function normalizeShopDomain(input: string): string | null {
  let value = input.trim().toLowerCase();
  if (!value) return null;
  value = value.replace(/^https?:\/\//, "").split("/")[0]!;
  if (!value.includes(".")) value = `${value}.myshopify.com`;
  return SHOP_DOMAIN.test(value) ? value : null;
}

export function isValidShopDomain(value: string): boolean {
  return SHOP_DOMAIN.test(value);
}

export function buildAuthorizeUrl(input: {
  shop: string;
  clientId: string;
  redirectUri: string;
  state: string;
  scopes?: readonly string[];
}): string {
  if (!isValidShopDomain(input.shop)) throw new Error(`Invalid Shopify shop domain: ${input.shop}`);
  const url = new URL(`https://${input.shop}/admin/oauth/authorize`);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("scope", (input.scopes ?? SHOPIFY_SCOPES).join(","));
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  return url.toString();
}

/**
 * Verify the hmac Shopify adds to the OAuth callback: HMAC-SHA256 over every
 * other query parameter, sorted by name and joined as key=value&key=value.
 */
export function verifyOAuthCallback(params: URLSearchParams, clientSecret: string): boolean {
  const hmac = params.get("hmac");
  if (!hmac || !clientSecret) return false;
  const message = [...params.entries()]
    .filter(([key]) => key !== "hmac" && key !== "signature")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  const expected = createHmac("sha256", clientSecret).update(message).digest("hex");
  const received = Buffer.from(hmac, "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return received.length === wanted.length && timingSafeEqual(received, wanted);
}

export interface ShopifyTokenSet {
  accessToken: string;
  /** ISO time; null for a non-expiring token. */
  accessTokenExpiresAt: string | null;
  refreshToken: string | null;
  refreshTokenExpiresAt: string | null;
  scope: string;
}

export type ShopifyAuthErrorReason = "invalid_grant" | "invalid_client" | "unreachable" | "unexpected";

export class ShopifyAuthError extends Error {
  constructor(
    readonly reason: ShopifyAuthErrorReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ShopifyAuthError";
  }
}

interface TokenRequest {
  shop: string;
  clientId: string;
  clientSecret: string;
  fetch?: Fetch;
  now?: () => number;
}

async function tokenRequest(request: TokenRequest, body: Record<string, string>): Promise<ShopifyTokenSet> {
  if (!isValidShopDomain(request.shop)) throw new Error(`Invalid Shopify shop domain: ${request.shop}`);
  const doFetch = request.fetch ?? fetch;
  const now = request.now ?? Date.now;

  let response: Response;
  try {
    response = await doFetch(`https://${request.shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ client_id: request.clientId, client_secret: request.clientSecret, ...body }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (cause) {
    throw new ShopifyAuthError("unreachable", `Couldn't reach ${request.shop}`, { cause });
  }

  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || typeof json?.access_token !== "string") {
    const code = typeof json?.error === "string" ? json.error : "";
    const description = typeof json?.error_description === "string" ? json.error_description : response.statusText;
    if (code === "invalid_grant" || code === "invalid_request") {
      throw new ShopifyAuthError("invalid_grant", `Shopify no longer accepts this authorization (${description}). Reconnect the store.`);
    }
    if (code === "invalid_client") {
      throw new ShopifyAuthError("invalid_client", "Shopify rejected the app credentials.");
    }
    throw new ShopifyAuthError("unexpected", `Shopify token request failed (${response.status}): ${description}`);
  }

  const seconds = (field: string) => (typeof json[field] === "number" ? (json[field] as number) : null);
  const expiresIn = seconds("expires_in");
  const refreshExpiresIn = seconds("refresh_token_expires_in");
  return {
    accessToken: json.access_token,
    accessTokenExpiresAt: expiresIn === null ? null : new Date(now() + expiresIn * 1000).toISOString(),
    refreshToken: typeof json.refresh_token === "string" ? json.refresh_token : null,
    refreshTokenExpiresAt: refreshExpiresIn === null ? null : new Date(now() + refreshExpiresIn * 1000).toISOString(),
    scope: typeof json.scope === "string" ? json.scope : "",
  };
}

/** Exchange the OAuth callback code for an expiring offline token. */
export function exchangeAuthorizationCode(request: TokenRequest & { code: string }): Promise<ShopifyTokenSet> {
  return tokenRequest(request, { code: request.code, expiring: "1" });
}

/**
 * Refresh an expiring offline token. Shopify rotates the refresh token on every
 * refresh, so the caller must store the whole returned set before using it.
 */
export function refreshAccessToken(request: TokenRequest & { refreshToken: string }): Promise<ShopifyTokenSet> {
  return tokenRequest(request, { grant_type: "refresh_token", refresh_token: request.refreshToken });
}

/** True when the access token is missing or within `marginMs` of expiring. */
export function needsRefresh(tokens: ShopifyTokenSet, now = Date.now(), marginMs = 5 * 60_000): boolean {
  if (!tokens.accessTokenExpiresAt) return false;
  return Date.parse(tokens.accessTokenExpiresAt) - marginMs <= now;
}

/** Scopes Shopify granted that don't cover what was requested. */
export function missingScopes(granted: string, required: readonly string[] = SHOPIFY_SCOPES): string[] {
  const have = new Set(granted.split(",").map((s) => s.trim()).filter(Boolean));
  // write_x implies read_x in Shopify.
  return required.filter((scope) => !have.has(scope) && !(scope.startsWith("read_") && have.has(scope.replace("read_", "write_"))));
}
