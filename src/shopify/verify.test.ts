import { describe, expect, it, vi } from "vitest";
import type { ShopifyAdminClient } from "./admin-client.js";
import { verifyShopifyConnection } from "./verify.js";

describe("verifyShopifyConnection", () => {
  it("returns the shop and the scopes the app was granted", async () => {
    const query = vi.fn(async () => ({
      shop: { name: "Acme Goods", myshopifyDomain: "acme-goods.myshopify.com" },
      currentAppInstallation: { accessScopes: [{ handle: "read_orders" }, { handle: "read_products" }] },
    }));
    const client: ShopifyAdminClient = { query: query as ShopifyAdminClient["query"] };

    await expect(verifyShopifyConnection(client)).resolves.toEqual({
      name: "Acme Goods",
      domain: "acme-goods.myshopify.com",
      scopes: ["read_orders", "read_products"],
    });
  });
});
