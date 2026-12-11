import { describe, expect, it } from "vitest";
import { LwaError } from "./lwa.js";
import { SpApiError, type SpApiClient } from "./sp-api.js";
import { isValidSellerId, verifyAmazonConnection } from "./verify.js";

const goodTokens = { getAccessToken: async () => "Atza|token" };

function client(handlers: Record<string, () => unknown>): SpApiClient & { calls: { path: string; query: unknown }[] } {
  const calls: { path: string; query: unknown }[] = [];
  return {
    calls,
    async get<T>(path: string, query?: unknown) {
      calls.push({ path, query });
      const key = Object.keys(handlers).find((prefix) => path.startsWith(prefix));
      if (!key) throw new Error(`unexpected path ${path}`);
      return handlers[key]!() as T;
    },
  };
}

describe("verifyAmazonConnection", () => {
  it("passes when credentials, listings and orders all work", async () => {
    const api = client({
      "/listings/": () => ({ numberOfResults: 42, items: [] }),
      "/orders/": () => ({ orders: [] }),
    });
    const result = await verifyAmazonConnection({
      tokens: goodTokens,
      client: api,
      sellerId: "A2EXAMPLE1234",
      now: () => new Date("2026-09-13T12:00:00Z"),
    });

    expect(result).toEqual({
      ok: true,
      listingCount: 42,
      checks: [
        { name: "credentials", ok: true, message: "Login with Amazon accepted the credentials" },
        { name: "listings", ok: true, message: "Found 42 listings in the US store" },
        { name: "orders", ok: true, message: "Orders are readable" },
      ],
    });
    expect(api.calls).toEqual([
      { path: "/listings/2021-08-01/items/A2EXAMPLE1234", query: { marketplaceIds: "ATVPDKIKX0DER", pageSize: 1 } },
      {
        path: "/orders/2026-01-01/orders",
        query: { marketplaceIds: "ATVPDKIKX0DER", createdAfter: "2026-09-12T12:00:00.000Z", maxResultsPerPage: 1 },
      },
    ]);
  });

  it("stops after a credential failure without calling Amazon's APIs", async () => {
    const api = client({});
    const result = await verifyAmazonConnection({
      tokens: {
        getAccessToken: async () => {
          throw new LwaError("invalid_refresh_token", "Amazon rejected the refresh token.");
        },
      },
      client: api,
      sellerId: "A2EXAMPLE1234",
    });
    expect(result.ok).toBe(false);
    expect(result.checks).toEqual([{ name: "credentials", ok: false, message: "Amazon rejected the refresh token." }]);
    expect(api.calls).toHaveLength(0);
  });

  it("names the missing role when Amazon returns 403", async () => {
    const result = await verifyAmazonConnection({
      tokens: goodTokens,
      client: client({
        "/listings/": () => ({ numberOfResults: 1 }),
        "/orders/": () => {
          throw new SpApiError(403, "Unauthorized", "Access to requested resource is denied.");
        },
      }),
      sellerId: "A2EXAMPLE1234",
    });
    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => c.name === "orders")?.message).toContain("Inventory and Order Tracking role");
    expect(result.checks.find((c) => c.name === "listings")?.ok).toBe(true);
  });

  it("suggests checking the Seller ID on 400", async () => {
    const result = await verifyAmazonConnection({
      tokens: goodTokens,
      client: client({
        "/listings/": () => {
          throw new SpApiError(400, "InvalidInput", "Invalid sellerId");
        },
        "/orders/": () => ({ orders: [] }),
      }),
      sellerId: "WRONGSELLER1",
    });
    expect(result.checks.find((c) => c.name === "listings")?.message).toMatch(/Check the Seller ID/);
  });
});

describe("isValidSellerId", () => {
  it("accepts merchant tokens and rejects anything else", () => {
    expect(isValidSellerId("A2EXAMPLE1234")).toBe(true);
    expect(isValidSellerId("a2example1234")).toBe(false);
    expect(isValidSellerId("A2 EXAMPLE")).toBe(false);
    expect(isValidSellerId("")).toBe(false);
  });
});
