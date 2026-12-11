import { describe, expect, it, vi } from "vitest";
import { createShopifyAdminClient } from "./admin-client.js";
import { SHOPIFY_SUBSCRIPTION_TOPICS, registerWebhooks } from "./webhook-subscriptions.js";

const getAccessToken = async () => "shpat_token";
const callbackUrl = "https://example.com/webhooks/shopify";

describe("registerWebhooks", () => {
  it("registers every configured topic and reports success", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ data: { webhookSubscriptionCreate: { webhookSubscription: { id: "gid://1" }, userErrors: [] } } }),
    );
    const client = createShopifyAdminClient({ shop: "acme-goods.myshopify.com", getAccessToken, fetch });

    const results = await registerWebhooks(client, callbackUrl);

    expect(results).toEqual(SHOPIFY_SUBSCRIPTION_TOPICS.map((topic) => ({ topic, ok: true })));
    expect(fetch).toHaveBeenCalledTimes(SHOPIFY_SUBSCRIPTION_TOPICS.length);
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));
    expect(bodies.map((b) => b.variables)).toEqual(SHOPIFY_SUBSCRIPTION_TOPICS.map((topic) => ({ topic, uri: callbackUrl })));
  });

  it("treats an already-registered topic as ok, but reports other userErrors as failures", async () => {
    const fetch = vi
      .fn()
      .mockImplementationOnce(async () =>
        Response.json({
          data: {
            webhookSubscriptionCreate: {
              webhookSubscription: null,
              userErrors: [{ field: ["webhookSubscription", "uri"], message: "Address for this topic has already been taken" }],
            },
          },
        }),
      )
      .mockImplementation(async () =>
        Response.json({
          data: {
            webhookSubscriptionCreate: {
              webhookSubscription: null,
              userErrors: [{ field: ["webhookSubscription", "uri"], message: "is not a valid URL" }],
            },
          },
        }),
      );
    const client = createShopifyAdminClient({ shop: "acme-goods.myshopify.com", getAccessToken, fetch });

    const results = await registerWebhooks(client, callbackUrl);

    expect(results[0]).toEqual({ topic: SHOPIFY_SUBSCRIPTION_TOPICS[0], ok: true });
    expect(results[1]).toEqual({ topic: SHOPIFY_SUBSCRIPTION_TOPICS[1], ok: false, message: "is not a valid URL" });
  });

  it("propagates a transport/HTTP failure instead of reporting it per topic", async () => {
    const fetch = vi.fn(async () => new Response("", { status: 401 }));
    const client = createShopifyAdminClient({ shop: "acme-goods.myshopify.com", getAccessToken, fetch });

    await expect(registerWebhooks(client, callbackUrl)).rejects.toThrow(/reconnect the store/);
    // Fails on the first topic; later topics are never attempted.
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
