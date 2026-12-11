import { adminGraphqlUrl } from "./constants.js";

type Fetch = typeof fetch;

export interface ShopifyClientCredentials {
  /** The store's *.myshopify.com domain. */
  shop: string;
  clientId: string;
  clientSecret: string;
}

export type ShopifyClientCredentialsErrorReason = "shop_not_permitted" | "invalid_client" | "unreachable" | "unexpected";

/**
 * The client credentials exchange failed. `shop_not_permitted` means the store
 * is not in the app's Shopify organization; the grant cannot work for it and
 * the authorization code grant is the fallback.
 */
export class ShopifyClientCredentialsError extends Error {
  constructor(
    readonly reason: ShopifyClientCredentialsErrorReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ShopifyClientCredentialsError";
  }
}

export interface ShopifyTokenProvider {
  getAccessToken(): Promise<string>;
  /** Drops the cached token so the next call mints a new one. */
  invalidate(): void;
}

/** Refresh this long before Shopify's stated expiry. */
const REFRESH_MARGIN_MS = 5 * 60_000;

/**
 * Mints access tokens with the client credentials grant, for an app and store
 * in the same Shopify organization. Tokens last 24 hours and there is no
 * refresh token, so nothing needs persisting or rotating: each is cached in
 * memory until five minutes before it expires.
 */
export function createShopifyClientCredentialsTokenProvider(
  credentials: ShopifyClientCredentials,
  options: { fetch?: Fetch; now?: () => number } = {},
): ShopifyTokenProvider {
  // Validates the domain before any secret is sent anywhere.
  adminGraphqlUrl(credentials.shop);
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | null = null;
  let inflight: Promise<string> | null = null;

  async function exchange(): Promise<string> {
    let response: Response;
    try {
      response = await doFetch(`https://${credentials.shop}/admin/oauth/access_token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: credentials.clientId,
          client_secret: credentials.clientSecret,
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (cause) {
      throw new ShopifyClientCredentialsError("unreachable", `Couldn't reach ${credentials.shop}`, { cause });
    }

    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const code = typeof body?.error === "string" ? body.error : null;
    if (code === "shop_not_permitted") {
      throw new ShopifyClientCredentialsError(
        "shop_not_permitted",
        `Client credentials can't be used on ${credentials.shop}: the store is not in the app's Shopify organization.`,
      );
    }
    if (response.status === 401 || code === "invalid_client") {
      throw new ShopifyClientCredentialsError("invalid_client", "Shopify rejected the app's client ID or secret.");
    }
    if (!response.ok || typeof body?.access_token !== "string") {
      throw new ShopifyClientCredentialsError("unexpected", `Shopify token request failed (${response.status}${code ? `: ${code}` : ""})`);
    }

    const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 86399;
    cached = { token: body.access_token, expiresAt: now() + expiresIn * 1000 - REFRESH_MARGIN_MS };
    return body.access_token;
  }

  return {
    async getAccessToken() {
      if (cached && cached.expiresAt > now()) return cached.token;
      inflight ??= exchange().finally(() => {
        inflight = null;
      });
      return inflight;
    },
    invalidate() {
      cached = null;
    },
  };
}
