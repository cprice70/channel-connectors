import { describe, expect, it, vi } from "vitest";
import { createShopifyClientCredentialsTokenProvider, ShopifyClientCredentialsError } from "./client-credentials.js";

const credentials = { shop: "acme-goods.myshopify.com", clientId: "client", clientSecret: "secret" };

function tokenResponse(token: string, expiresIn = 86399): Response {
  return Response.json({ access_token: token, scope: "read_orders,read_products", expires_in: expiresIn });
}

describe("createShopifyClientCredentialsTokenProvider", () => {
  it("exchanges the client ID and secret at the shop's token endpoint", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => tokenResponse("shpat_1"));
    const tokens = createShopifyClientCredentialsTokenProvider(credentials, { fetch });

    await expect(tokens.getAccessToken()).resolves.toBe("shpat_1");

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://acme-goods.myshopify.com/admin/oauth/access_token");
    expect(init!.method).toBe("POST");
    expect((init!.headers as Record<string, string>)["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(init!.body as string))).toEqual({
      grant_type: "client_credentials",
      client_id: "client",
      client_secret: "secret",
    });
  });

  it("reuses the token until five minutes before it expires", async () => {
    let clock = 0;
    let issued = 0;
    const fetch = vi.fn(async () => tokenResponse(`shpat_${++issued}`));
    const tokens = createShopifyClientCredentialsTokenProvider(credentials, { fetch, now: () => clock });

    expect(await tokens.getAccessToken()).toBe("shpat_1");
    clock = (86399 - 301) * 1000;
    expect(await tokens.getAccessToken()).toBe("shpat_1");
    clock = (86399 - 300) * 1000;
    expect(await tokens.getAccessToken()).toBe("shpat_2");
  });

  it("collapses concurrent requests into one exchange", async () => {
    const fetch = vi.fn(async () => tokenResponse("shpat_1"));
    const tokens = createShopifyClientCredentialsTokenProvider(credentials, { fetch });

    await Promise.all([tokens.getAccessToken(), tokens.getAccessToken()]);

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("mints a new token after invalidate", async () => {
    let issued = 0;
    const fetch = vi.fn(async () => tokenResponse(`shpat_${++issued}`));
    const tokens = createShopifyClientCredentialsTokenProvider(credentials, { fetch });

    await tokens.getAccessToken();
    tokens.invalidate();

    expect(await tokens.getAccessToken()).toBe("shpat_2");
  });

  it("reports shop_not_permitted when the store is outside the app's organization", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ error: "shop_not_permitted", error_description: "Client credentials cannot be performed on this shop." }, { status: 400 }),
    );
    const tokens = createShopifyClientCredentialsTokenProvider(credentials, { fetch });

    const error = await tokens.getAccessToken().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShopifyClientCredentialsError);
    expect((error as ShopifyClientCredentialsError).reason).toBe("shop_not_permitted");
  });

  it("reports invalid_client when Shopify rejects the credentials", async () => {
    const fetch = vi.fn(async () => Response.json({ error: "invalid_client" }, { status: 401 }));
    const tokens = createShopifyClientCredentialsTokenProvider(credentials, { fetch });

    await expect(tokens.getAccessToken()).rejects.toMatchObject({ reason: "invalid_client" });
  });

  it("reports unreachable when the request never completes", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const tokens = createShopifyClientCredentialsTokenProvider(credentials, { fetch });

    await expect(tokens.getAccessToken()).rejects.toMatchObject({ reason: "unreachable" });
  });

  it("reports unexpected for any other failure, without echoing the secret", async () => {
    const fetch = vi.fn(async () => new Response("oops", { status: 500 }));
    const tokens = createShopifyClientCredentialsTokenProvider(credentials, { fetch });

    const error = (await tokens.getAccessToken().catch((e: unknown) => e)) as ShopifyClientCredentialsError;
    expect(error.reason).toBe("unexpected");
    expect(error.message).not.toContain("secret");
  });

  it("refuses a shop that is not a myshopify.com domain", () => {
    expect(() => createShopifyClientCredentialsTokenProvider({ ...credentials, shop: "evil.example.com" })).toThrow(/Invalid Shopify shop domain/);
  });
});
