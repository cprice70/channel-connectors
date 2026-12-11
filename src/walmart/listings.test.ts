import { describe, expect, it, vi } from "vitest";
import { fetchWalmartListings } from "./listings.js";
import { WalmartApiError, type WalmartClient } from "./client.js";
import { WalmartShapeError } from "./orders.js";

function item(sku: string, overrides: Record<string, unknown> = {}) {
  return {
    mart: "WALMART_US",
    sku,
    wpid: `WP-${sku}`,
    upc: "",
    gtin: "00012345678905",
    productName: `Product ${sku}`,
    publishedStatus: "PUBLISHED",
    lifecycleStatus: "ACTIVE",
    ...overrides,
  };
}

function inventory(sku: string, amounts: unknown[]) {
  return {
    sku,
    nodes: amounts.map((amount, index) => ({
      shipNode: `node-${index}`,
      inputQty: { unit: "EACH", amount },
      availToSellQty: { unit: "EACH", amount },
    })),
  };
}

/**
 * Routes by path so items, bulk inventory and per-SKU inventory can be
 * queued independently. `/v3/inventory` (singular) is further routed by its
 * `sku` query param, via `perSku`. Throws on any call with no matching
 * queue entry left, instead of returning undefined.
 */
function fakeClient(pages: { items: unknown[]; inventories?: unknown[]; perSku?: Record<string, unknown> }) {
  const get = vi.fn(async (path: string, query?: Record<string, unknown>) => {
    if (path === "/v3/items") {
      if (pages.items.length === 0) throw new Error("unexpected call");
      const next = pages.items.shift();
      if (next instanceof Error) throw next;
      return next;
    }
    if (path === "/v3/inventories") {
      const queue = pages.inventories ?? [];
      if (queue.length === 0) throw new Error("unexpected call");
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next;
    }
    if (path === "/v3/inventory") {
      const sku = query?.sku as string | undefined;
      const perSku = pages.perSku ?? {};
      if (!sku || !(sku in perSku)) throw new Error("unexpected call");
      const next = perSku[sku];
      if (next instanceof Error) throw next;
      return next;
    }
    throw new Error("unexpected call");
  });
  return { client: { get } as unknown as WalmartClient, get };
}

function gatewayNotFound(path: string) {
  return new WalmartApiError(404, path, "Request Not Found, Please correct the request!");
}

const NOT_FOUND_CODE = "CONTENT_NOT_FOUND.GMP_CATALOG_API";

describe("fetchWalmartListings", () => {
  it("joins every item page with inventory summed across ship nodes", async () => {
    const { client, get } = fakeClient({
      items: [
        { ItemResponse: [item("1722")], totalItems: 2, nextCursor: "AoE/GjAx" },
        { ItemResponse: [item("1723", { gtin: "", upc: "012345678905" })], totalItems: 2 },
      ],
      inventories: [{ meta: { totalCount: 1, nextCursor: null }, elements: { inventories: [inventory("1722", [5, 2])] } }],
    });

    const result = await fetchWalmartListings(client);

    expect(result.complete).toBe(true);
    expect(result.inventorySource).toBe("bulk");
    expect(result.listings).toEqual([
      {
        sku: "1722",
        wpid: "WP-1722",
        gtin: "00012345678905",
        upc: null,
        productName: "Product 1722",
        publishedStatus: "PUBLISHED",
        lifecycleStatus: "ACTIVE",
        quantity: 7,
        availableQuantity: 7,
      },
      {
        sku: "1723",
        wpid: "WP-1723",
        gtin: null,
        upc: "012345678905",
        productName: "Product 1723",
        publishedStatus: "PUBLISHED",
        lifecycleStatus: "ACTIVE",
        quantity: null,
        availableQuantity: null,
      },
    ]);
    const itemQueries = get.mock.calls.filter(([path]) => path === "/v3/items").map(([, query]) => query);
    expect(itemQueries).toEqual([{ limit: 50, nextCursor: "*" }, { limit: 50, nextCursor: "AoE/GjAx" }]);
  });

  it("reports no quantity for a SKU with an unreadable node amount", async () => {
    const { client } = fakeClient({
      items: [{ ItemResponse: [item("1722")] }],
      inventories: [{ meta: {}, elements: { inventories: [inventory("1722", [5, "many"])] } }],
    });

    const { listings, inventorySource } = await fetchWalmartListings(client);

    expect(listings[0]!.quantity).toBeNull();
    expect(listings[0]!.availableQuantity).toBeNull();
    expect(inventorySource).toBe("bulk");
  });

  it("treats Walmart's 404 as an account with no items", async () => {
    const { client } = fakeClient({
      items: [new WalmartApiError(404, "/v3/items", "No items", null, NOT_FOUND_CODE)],
      inventories: [new WalmartApiError(404, "/v3/inventories", "No inventory", null, NOT_FOUND_CODE)],
    });

    await expect(fetchWalmartListings(client)).resolves.toEqual({ listings: [], complete: true, inventorySource: "none" });
  });

  it("rethrows a first-page 404 that doesn't carry a Walmart not-found code", async () => {
    const { client } = fakeClient({
      items: [new WalmartApiError(404, "/v3/items", "Not Found")],
      inventories: [{ meta: {}, elements: { inventories: [] } }],
    });

    await expect(fetchWalmartListings(client)).rejects.toBeInstanceOf(WalmartApiError);
  });

  it("is incomplete when paging does not finish", async () => {
    const { client } = fakeClient({
      items: [
        { ItemResponse: [item("1722")], nextCursor: "c1" },
        { ItemResponse: [item("1723")], nextCursor: "c2" },
      ],
      inventories: [{ meta: {}, elements: { inventories: [] } }],
    });

    const result = await fetchWalmartListings(client, { maxPages: 2 });

    expect(result.complete).toBe(false);
    expect(result.listings).toHaveLength(2);
    expect(result.inventorySource).toBe("bulk");
  });

  it("rethrows a 404 on a later items page instead of treating it as empty", async () => {
    const { client } = fakeClient({
      items: [{ ItemResponse: [item("1722")], nextCursor: "c1" }, new WalmartApiError(404, "/v3/items", "Cursor expired", null, NOT_FOUND_CODE)],
      inventories: [{ meta: {}, elements: { inventories: [] } }],
    });

    await expect(fetchWalmartListings(client)).rejects.toBeInstanceOf(WalmartApiError);
  });

  it("dedupes a SKU repeated across item pages, keeping the first occurrence", async () => {
    const { client } = fakeClient({
      items: [
        { ItemResponse: [item("1722", { productName: "First" })], nextCursor: "c1" },
        { ItemResponse: [item("1722", { productName: "Second" })] },
      ],
      inventories: [{ meta: {}, elements: { inventories: [] } }],
    });

    const { listings, inventorySource } = await fetchWalmartListings(client);

    expect(listings).toHaveLength(1);
    expect(listings[0]!.productName).toBe("First");
    expect(inventorySource).toBe("bulk");
  });

  it("skips an item without a SKU", async () => {
    const { client } = fakeClient({
      items: [{ ItemResponse: [item("1722"), item("ignored", { sku: undefined })] }],
      inventories: [{ meta: {}, elements: { inventories: [] } }],
    });

    const { listings } = await fetchWalmartListings(client);

    expect(listings.map((listing) => listing.sku)).toEqual(["1722"]);
  });

  it("gives null quantity for an empty node list, a negative amount, or a fractional amount", async () => {
    const { client } = fakeClient({
      items: [{ ItemResponse: [item("1722"), item("1723"), item("1724")] }],
      inventories: [
        {
          meta: {},
          elements: { inventories: [inventory("1722", []), inventory("1723", [-1]), inventory("1724", [1.5])] },
        },
      ],
    });

    const { listings, inventorySource } = await fetchWalmartListings(client);

    for (const listing of listings) {
      expect(listing.quantity).toBeNull();
      expect(listing.availableQuantity).toBeNull();
    }
    expect(inventorySource).toBe("bulk");
  });

  it("pages inventory across two pages via meta.nextCursor", async () => {
    const { client, get } = fakeClient({
      items: [{ ItemResponse: [item("1722")] }],
      inventories: [
        { meta: { nextCursor: "inv-c1" }, elements: { inventories: [inventory("1722", [1])] } },
        { meta: {}, elements: { inventories: [inventory("1722", [2])] } },
      ],
    });

    const result = await fetchWalmartListings(client);

    expect(result.complete).toBe(true);
    expect(result.inventorySource).toBe("bulk");
    const inventoryQueries = get.mock.calls.filter(([path]) => path === "/v3/inventories").map(([, query]) => query);
    expect(inventoryQueries).toEqual([{ limit: 50 }, { limit: 50, nextCursor: "inv-c1" }]);
  });

  it("ends the inventory read on an empty page even when Walmart still sends a nextCursor", async () => {
    const { client, get } = fakeClient({
      items: [{ ItemResponse: [item("1722")] }],
      inventories: [{ meta: { nextCursor: "should-be-ignored" }, elements: { inventories: [] } }],
    });

    const result = await fetchWalmartListings(client);

    expect(result.complete).toBe(true);
    expect(result.inventorySource).toBe("bulk");
    expect(get.mock.calls.filter(([path]) => path === "/v3/inventories")).toHaveLength(1);
  });

  it("stops the inventory read, incomplete, when the same cursor is sent back again", async () => {
    const { client, get } = fakeClient({
      items: [{ ItemResponse: [item("1722")] }],
      inventories: [
        { meta: { nextCursor: "stuck" }, elements: { inventories: [inventory("1722", [1])] } },
        { meta: { nextCursor: "stuck" }, elements: { inventories: [inventory("1722", [2])] } },
      ],
    });

    const result = await fetchWalmartListings(client);

    expect(result.complete).toBe(false);
    expect(result.inventorySource).toBe("bulk");
    expect(get.mock.calls.filter(([path]) => path === "/v3/inventories")).toHaveLength(2);
  });

  it("stops the items read, incomplete, when the same cursor is sent back again", async () => {
    const { client, get } = fakeClient({
      items: [
        { ItemResponse: [item("1722")], nextCursor: "stuck" },
        { ItemResponse: [item("1723")], nextCursor: "stuck" },
      ],
      inventories: [{ meta: {}, elements: { inventories: [] } }],
    });

    const result = await fetchWalmartListings(client);

    expect(result.complete).toBe(false);
    expect(result.inventorySource).toBe("bulk");
    expect(get.mock.calls.filter(([path]) => path === "/v3/items")).toHaveLength(2);
  });

  it("throws WalmartShapeError when the items response has no ItemResponse list", async () => {
    const { client } = fakeClient({
      items: [{ itemResponse: [] }],
      inventories: [{ meta: {}, elements: { inventories: [] } }],
    });

    const error = await fetchWalmartListings(client).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartShapeError);
    expect((error as WalmartShapeError).message).toBe("Walmart's items response has no ItemResponse list");
    expect((error as WalmartShapeError).purchaseOrderId).toBeNull();
  });

  it("is incomplete when totalItems is higher than the distinct SKUs actually read", async () => {
    const { client } = fakeClient({
      items: [{ ItemResponse: [item("1722"), item("1723")], totalItems: 3 }],
      inventories: [{ meta: {}, elements: { inventories: [] } }],
    });

    const result = await fetchWalmartListings(client);

    expect(result.listings).toHaveLength(2);
    expect(result.complete).toBe(false);
    expect(result.inventorySource).toBe("bulk");
  });

  it("is incomplete when only the inventory pager runs out of pages", async () => {
    const { client } = fakeClient({
      items: [{ ItemResponse: [item("1722")] }],
      inventories: [
        { meta: { nextCursor: "c1" }, elements: { inventories: [inventory("1722", [1])] } },
        { meta: { nextCursor: "c2" }, elements: { inventories: [inventory("1722", [2])] } },
      ],
    });

    const result = await fetchWalmartListings(client, { maxPages: 2 });

    expect(result.complete).toBe(false);
    expect(result.inventorySource).toBe("bulk");
  });

  it("falls back to per-SKU reads when the bulk endpoint gives a gateway 404 with two items", async () => {
    const { client, get } = fakeClient({
      items: [{ ItemResponse: [item("1722"), item("1723")] }],
      inventories: [gatewayNotFound("/v3/inventories")],
      perSku: {
        "1722": { sku: "1722", quantity: { unit: "EACH", amount: 5 } },
        "1723": { sku: "1723", quantity: { unit: "EACH", amount: 12 } },
      },
    });

    const result = await fetchWalmartListings(client);

    expect(result.inventorySource).toBe("per-sku");
    expect(result.complete).toBe(true);
    expect(result.listings).toEqual([
      expect.objectContaining({ sku: "1722", quantity: 5, availableQuantity: null }),
      expect.objectContaining({ sku: "1723", quantity: 12, availableQuantity: null }),
    ]);
    const perSkuQueries = get.mock.calls.filter(([path]) => path === "/v3/inventory").map(([, query]) => query);
    expect(perSkuQueries).toEqual([{ sku: "1722" }, { sku: "1723" }]);
  });

  it("gives null quantity for a per-SKU read with an unreadable amount", async () => {
    const { client } = fakeClient({
      items: [{ ItemResponse: [item("1722")] }],
      inventories: [gatewayNotFound("/v3/inventories")],
      perSku: { "1722": { sku: "1722", quantity: { unit: "EACH", amount: "many" } } },
    });

    const { listings, inventorySource } = await fetchWalmartListings(client);

    expect(inventorySource).toBe("per-sku");
    expect(listings[0]!.quantity).toBeNull();
    expect(listings[0]!.availableQuantity).toBeNull();
  });

  it("gives null quantity for one SKU's NOT_FOUND-coded 404 in per-SKU mode while still reading the others", async () => {
    const { client } = fakeClient({
      items: [{ ItemResponse: [item("1722"), item("1723")] }],
      inventories: [gatewayNotFound("/v3/inventories")],
      perSku: {
        "1722": new WalmartApiError(404, "/v3/inventory", "No inventory row", null, NOT_FOUND_CODE),
        "1723": { sku: "1723", quantity: { unit: "EACH", amount: 3 } },
      },
    });

    const { listings, inventorySource } = await fetchWalmartListings(client);

    expect(inventorySource).toBe("per-sku");
    expect(listings).toEqual([
      expect.objectContaining({ sku: "1722", quantity: null, availableQuantity: null }),
      expect.objectContaining({ sku: "1723", quantity: 3, availableQuantity: null }),
    ]);
  });

  it("rejects on a per-SKU gateway 404 instead of treating it as no inventory", async () => {
    const { client } = fakeClient({
      items: [{ ItemResponse: [item("1722")] }],
      inventories: [gatewayNotFound("/v3/inventories")],
      perSku: { "1722": gatewayNotFound("/v3/inventory") },
    });

    await expect(fetchWalmartListings(client)).rejects.toBeInstanceOf(WalmartApiError);
  });

  it("rejects on a bulk 500 with no fallback to per-SKU reads", async () => {
    const { client, get } = fakeClient({
      items: [{ ItemResponse: [item("1722")] }],
      inventories: [new WalmartApiError(500, "/v3/inventories", "Internal error")],
    });

    await expect(fetchWalmartListings(client)).rejects.toBeInstanceOf(WalmartApiError);
    expect(get.mock.calls.filter(([path]) => path === "/v3/inventory")).toHaveLength(0);
  });
});
