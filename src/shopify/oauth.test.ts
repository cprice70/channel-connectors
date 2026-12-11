import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  missingScopes,
  needsRefresh,
  normalizeShopDomain,
  refreshAccessToken,
  ShopifyAuthError,
  verifyOAuthCallback,
} from "./oauth.js";

const secret = "shpss_test_secret";

function signedCallback(params: Record<string, string>): URLSearchParams {
  const message = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&");
  return new URLSearchParams({ ...params, hmac: createHmac("sha256", secret).update(message).digest("hex") });
}

describe("normalizeShopDomain", () => {
  it("accepts a store handle, domain or admin URL", () => {
    expect(normalizeShopDomain("acme-goods")).toBe("acme-goods.myshopify.com");
    expect(normalizeShopDomain(" Acme-Goods.myshopify.com ")).toBe("acme-goods.myshopify.com");
    expect(normalizeShopDomain("https://acme-goods.myshopify.com/admin/products")).toBe("acme-goods.myshopify.com");
  });

  it("rejects other hosts, including lookalike subdomains", () => {
    expect(normalizeShopDomain("acme.com")).toBeNull();
    expect(normalizeShopDomain("evil.myshopify.com.attacker.io")).toBeNull();
    expect(normalizeShopDomain("")).toBeNull();
  });
});

describe("buildAuthorizeUrl", () => {
  it("requests the configured scopes with the callback and state", () => {
    const url = new URL(
      buildAuthorizeUrl({ shop: "acme-goods.myshopify.com", clientId: "abc", redirectUri: "http://localhost:3100/cb", state: "nonce" }),
    );
    expect(url.origin + url.pathname).toBe("https://acme-goods.myshopify.com/admin/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "abc",
      scope: "read_products,read_inventory,write_inventory,read_locations",
      redirect_uri: "http://localhost:3100/cb",
      state: "nonce",
    });
  });
});

describe("verifyOAuthCallback", () => {
  const params = { code: "0907a61c0c8d55e99db179b68161bc00", shop: "acme-goods.myshopify.com", state: "nonce", timestamp: "1789400000" };

  it("accepts Shopify's signature", () => {
    expect(verifyOAuthCallback(signedCallback(params), secret)).toBe(true);
  });

  it("rejects tampering, a different secret, or a missing hmac", () => {
    const tampered = signedCallback(params);
    tampered.set("shop", "attacker.myshopify.com");
    expect(verifyOAuthCallback(tampered, secret)).toBe(false);
    expect(verifyOAuthCallback(signedCallback(params), "other")).toBe(false);
    expect(verifyOAuthCallback(new URLSearchParams(params), secret)).toBe(false);
  });
});

describe("token requests", () => {
  const now = () => Date.parse("2026-09-14T00:00:00Z");
  const tokenResponse = {
    access_token: "shpat_new",
    scope: "read_products,write_inventory,read_locations",
    expires_in: 3600,
    refresh_token: "shprt_new",
    refresh_token_expires_in: 7776000,
  };

  it("exchanges the code for an expiring offline token", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(tokenResponse));
    const tokens = await exchangeAuthorizationCode({
      shop: "acme-goods.myshopify.com",
      clientId: "abc",
      clientSecret: secret,
      code: "the-code",
      fetch,
      now,
    });

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://acme-goods.myshopify.com/admin/oauth/access_token");
    expect(Object.fromEntries(new URLSearchParams(init!.body as string))).toEqual({
      client_id: "abc",
      client_secret: secret,
      code: "the-code",
      expiring: "1",
    });
    expect(tokens).toEqual({
      accessToken: "shpat_new",
      accessTokenExpiresAt: "2026-09-14T01:00:00.000Z",
      refreshToken: "shprt_new",
      refreshTokenExpiresAt: "2026-12-13T00:00:00.000Z",
      scope: "read_products,write_inventory,read_locations",
    });
  });

  it("refreshes with grant_type=refresh_token", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(tokenResponse));
    await refreshAccessToken({ shop: "acme-goods.myshopify.com", clientId: "abc", clientSecret: secret, refreshToken: "shprt_old", fetch, now });
    expect(Object.fromEntries(new URLSearchParams(fetch.mock.calls[0]![1]!.body as string))).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "shprt_old",
    });
  });

  it("keeps a non-expiring token usable when Shopify returns one", async () => {
    const fetch = vi.fn(async () => Response.json({ access_token: "shpat_legacy", scope: "read_products" }));
    const tokens = await exchangeAuthorizationCode({ shop: "acme-goods.myshopify.com", clientId: "a", clientSecret: "b", code: "c", fetch });
    expect(tokens).toMatchObject({ accessTokenExpiresAt: null, refreshToken: null });
    expect(needsRefresh(tokens)).toBe(false);
  });

  it("classifies revoked authorizations", async () => {
    const fetch = vi.fn(async () => Response.json({ error: "invalid_grant", error_description: "refresh token is invalid" }, { status: 400 }));
    const error = await refreshAccessToken({ shop: "acme-goods.myshopify.com", clientId: "a", clientSecret: "b", refreshToken: "x", fetch }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ShopifyAuthError);
    expect((error as ShopifyAuthError).reason).toBe("invalid_grant");
  });
});

describe("needsRefresh", () => {
  const tokens = { accessToken: "a", refreshToken: "r", refreshTokenExpiresAt: null, scope: "" };
  it("refreshes five minutes before expiry", () => {
    const now = Date.parse("2026-09-14T00:00:00Z");
    expect(needsRefresh({ ...tokens, accessTokenExpiresAt: "2026-09-14T00:10:00Z" }, now)).toBe(false);
    expect(needsRefresh({ ...tokens, accessTokenExpiresAt: "2026-09-14T00:04:00Z" }, now)).toBe(true);
  });
});

describe("missingScopes", () => {
  it("treats write scopes as covering read", () => {
    expect(missingScopes("read_products,write_inventory,read_locations")).toEqual([]);
    expect(missingScopes("read_products")).toEqual(["read_inventory", "write_inventory", "read_locations"]);
  });
});
