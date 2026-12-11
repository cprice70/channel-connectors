import { describe, expect, it, vi } from "vitest";
import { ETSY_REFRESH_TOKEN_TTL_MS } from "./constants.js";
import {
  buildEtsyAuthorizeUrl,
  createPkcePair,
  EtsyAuthError,
  exchangeEtsyCode,
  missingScopes,
  needsRefresh,
  pkceChallenge,
  refreshEtsyToken,
  userIdFromToken,
  type EtsyTokenSet,
} from "./oauth.js";

const tokenBody = {
  access_token: "12345678.access-one",
  token_type: "Bearer",
  expires_in: 3600,
  refresh_token: "12345678.refresh-one",
  scope: "shops_r listings_r transactions_r",
};

function fetchReturning(body: unknown, status = 200) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(body, { status }));
}

describe("PKCE", () => {
  it("matches the RFC 7636 appendix B example", () => {
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("creates a 43-character verifier and its challenge", () => {
    const pair = createPkcePair();
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.challenge).toBe(pkceChallenge(pair.verifier));
    expect(createPkcePair().verifier).not.toBe(pair.verifier);
  });
});

describe("buildEtsyAuthorizeUrl", () => {
  it("asks for every scope, including listings_w, with S256 PKCE", () => {
    const value = buildEtsyAuthorizeUrl({
      clientId: "keystring",
      redirectUri: "http://localhost:3100/api/connections/etsy/callback",
      state: "nonce-1",
      codeChallenge: "challenge-1",
    });
    expect(value.startsWith("https://www.etsy.com/oauth/connect?")).toBe(true);
    expect(value).toContain("scope=shops_r%20listings_r%20listings_w%20transactions_r");
    const params = new URL(value).searchParams;
    expect(Object.fromEntries(params)).toEqual({
      response_type: "code",
      client_id: "keystring",
      redirect_uri: "http://localhost:3100/api/connections/etsy/callback",
      scope: "shops_r listings_r listings_w transactions_r",
      state: "nonce-1",
      code_challenge: "challenge-1",
      code_challenge_method: "S256",
    });
  });
});

describe("token requests", () => {
  it("exchanges the code with the verifier, form-encoded", async () => {
    const fetch = fetchReturning(tokenBody);
    const tokens = await exchangeEtsyCode({
      clientId: "keystring",
      redirectUri: "http://localhost:3100/api/connections/etsy/callback",
      code: "code-1",
      codeVerifier: "verifier-1",
      fetch,
      now: () => 1_000_000,
    });

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.etsy.com/v3/public/oauth/token");
    expect(init!.method).toBe("POST");
    expect((init!.headers as Record<string, string>)["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(String(init!.body)))).toEqual({
      client_id: "keystring",
      grant_type: "authorization_code",
      redirect_uri: "http://localhost:3100/api/connections/etsy/callback",
      code: "code-1",
      code_verifier: "verifier-1",
    });
    expect(tokens).toEqual({
      accessToken: "12345678.access-one",
      accessTokenExpiresAt: new Date(1_000_000 + 3_600_000).toISOString(),
      refreshToken: "12345678.refresh-one",
      refreshTokenExpiresAt: new Date(1_000_000 + ETSY_REFRESH_TOKEN_TTL_MS).toISOString(),
      scope: "shops_r listings_r transactions_r",
    });
  });

  it("refreshes and returns the rotated refresh token", async () => {
    const fetch = fetchReturning({ ...tokenBody, access_token: "12345678.access-two", refresh_token: "12345678.refresh-two" });
    const tokens = await refreshEtsyToken({ clientId: "keystring", refreshToken: "12345678.refresh-one", fetch });
    expect(Object.fromEntries(new URLSearchParams(String(fetch.mock.calls[0]![1]!.body)))).toEqual({
      client_id: "keystring",
      grant_type: "refresh_token",
      refresh_token: "12345678.refresh-one",
    });
    expect(tokens).toMatchObject({ accessToken: "12345678.access-two", refreshToken: "12345678.refresh-two" });
  });

  it("classifies failures", async () => {
    const request = { clientId: "keystring", refreshToken: "12345678.refresh-one" };
    await expect(refreshEtsyToken({ ...request, fetch: fetchReturning({ error: "invalid_grant" }, 400) })).rejects.toMatchObject({
      reason: "invalid_grant",
      message: "Etsy access was revoked or expired. Reconnect the shop.",
    });
    await expect(refreshEtsyToken({ ...request, fetch: fetchReturning({ error: "invalid_client" }, 401) })).rejects.toMatchObject({
      reason: "invalid_client",
    });
    await expect(refreshEtsyToken({ ...request, fetch: fetchReturning({ error: "server_error" }, 500) })).rejects.toMatchObject({
      reason: "unexpected",
    });
    await expect(refreshEtsyToken({ ...request, fetch: fetchReturning({ access_token: "12345678.a" }) })).rejects.toMatchObject({
      reason: "unexpected",
    });
    const offline = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const error = await refreshEtsyToken({ ...request, fetch: offline }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EtsyAuthError);
    expect(error).toMatchObject({ reason: "unreachable" });
  });
});

describe("token helpers", () => {
  const tokens: EtsyTokenSet = {
    accessToken: "12345678.access",
    accessTokenExpiresAt: new Date(10 * 60_000).toISOString(),
    refreshToken: "12345678.refresh",
    refreshTokenExpiresAt: new Date(ETSY_REFRESH_TOKEN_TTL_MS).toISOString(),
    scope: "shops_r listings_r transactions_r",
  };

  it("refreshes within five minutes of expiry", () => {
    expect(needsRefresh(tokens, 4 * 60_000)).toBe(false);
    expect(needsRefresh(tokens, 5 * 60_000)).toBe(true);
  });

  it("lists scopes Etsy didn't grant", () => {
    expect(missingScopes("shops_r listings_r listings_w transactions_r")).toEqual([]);
    expect(missingScopes("shops_r listings_r transactions_r")).toEqual(["listings_w"]);
    expect(missingScopes("shops_r  listings_r")).toEqual(["listings_w", "transactions_r"]);
    expect(missingScopes("")).toEqual(["shops_r", "listings_r", "listings_w", "transactions_r"]);
  });

  it("reads the Etsy user id from the token prefix", () => {
    expect(userIdFromToken("12345678.O1zLuwveeKjpIqCQ")).toBe("12345678");
    expect(userIdFromToken("not-a-token")).toBeNull();
  });
});
