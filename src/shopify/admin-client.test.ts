import { describe, expect, it, vi } from "vitest";
import { createShopifyAdminClient, ShopifyApiError } from "./admin-client.js";

const getAccessToken = async () => "shpat_token";

describe("createShopifyAdminClient", () => {
  it("posts the query to the pinned API version with the access token", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ data: { shop: { name: "Acme" } } }));
    const client = createShopifyAdminClient({ shop: "acme-goods.myshopify.com", getAccessToken, fetch });

    await expect(client.query("query { shop { name } }", { a: 1 })).resolves.toEqual({ shop: { name: "Acme" } });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://acme-goods.myshopify.com/admin/api/2026-07/graphql.json");
    expect((init!.headers as Record<string, string>)["x-shopify-access-token"]).toBe("shpat_token");
    expect(JSON.parse(init!.body as string)).toEqual({ query: "query { shop { name } }", variables: { a: 1 } });
  });

  it("waits for the cost bucket to refill when throttled, then retries", async () => {
    const sleep = vi.fn(async () => undefined);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
          extensions: { cost: { throttleStatus: { currentlyAvailable: 10, restoreRate: 50 } } },
        }),
      )
      .mockResolvedValueOnce(Response.json({ data: { ok: true } }));
    const client = createShopifyAdminClient({ shop: "acme-goods.myshopify.com", getAccessToken, fetch, sleep });

    await expect(client.query("query { ok }")).resolves.toEqual({ ok: true });
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("explains a 401 as a reconnect", async () => {
    const fetch = vi.fn(async () => new Response("", { status: 401 }));
    const client = createShopifyAdminClient({ shop: "acme-goods.myshopify.com", getAccessToken, fetch });
    await expect(client.query("query { shop { name } }")).rejects.toThrow(/reconnect the store/);
  });

  it("surfaces GraphQL errors", async () => {
    const fetch = vi.fn(async () => Response.json({ errors: [{ message: "Field 'nope' doesn't exist", extensions: { code: "undefinedField" } }] }));
    const client = createShopifyAdminClient({ shop: "acme-goods.myshopify.com", getAccessToken, fetch });
    const error = await client.query("query { nope }").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShopifyApiError);
    expect(error).toMatchObject({ code: "undefinedField" });
  });

  it("surfaces an error Shopify sends as a plain string", async () => {
    // A frozen or unpaid store answers 402 with {"errors":"Unavailable Shop"}.
    const fetch = vi.fn(async () => Response.json({ errors: "Unavailable Shop" }, { status: 402 }));
    const client = createShopifyAdminClient({ shop: "acme-goods.myshopify.com", getAccessToken, fetch });
    const error = await client.query("query { shop { name } }").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShopifyApiError);
    expect(error).toMatchObject({ message: "Unavailable Shop", status: 402 });
  });
});
