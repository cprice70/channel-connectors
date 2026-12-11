import { describe, expect, it } from "vitest";
import type { EtsyClient } from "./client.js";
import { fetchEtsyOwnShop } from "./shop.js";

function client(responses: Record<string, unknown>): EtsyClient {
  return {
    async get<T>(path: string): Promise<T> {
      if (!(path in responses)) throw new Error(`unexpected ${path}`);
      return responses[path] as T;
    },
    async probe() {
      throw new Error("unexpected probe");
    },
  };
}

describe("fetchEtsyOwnShop", () => {
  it("reads the token owner's shop", async () => {
    const etsy = client({ "/users/me": { user_id: 12345678, shop_id: 555001 }, "/shops/555001": { shop_id: 555001, shop_name: "AcmeGoods", user_id: 12345678 } });
    await expect(fetchEtsyOwnShop(etsy)).resolves.toEqual({ userId: "12345678", shopId: "555001", shopName: "AcmeGoods" });
  });

  it("reports a user without a shop, whether shop_id is missing or null", async () => {
    await expect(fetchEtsyOwnShop(client({ "/users/me": { user_id: 12345678 } }))).resolves.toEqual({ userId: "12345678", shopId: null, shopName: null });
    await expect(fetchEtsyOwnShop(client({ "/users/me": { user_id: 12345678, shop_id: null } }))).resolves.toMatchObject({ shopId: null });
  });
});
