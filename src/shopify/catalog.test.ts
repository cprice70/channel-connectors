import { describe, expect, it } from "vitest";
import type { ShopifyAdminClient } from "./admin-client.js";
import { fetchLocations, fetchVariants, normalizeVariant } from "./catalog.js";
import { canReceiveWebhooks } from "./webhook-subscriptions.js";

const rawVariant = (overrides: Record<string, unknown> = {}) => ({
  id: "gid://shopify/ProductVariant/1",
  sku: " TEE-BLK-M ",
  barcode: "",
  title: "Black / M",
  product: { id: "gid://shopify/Product/10", title: "Logo Tee", status: "ACTIVE" },
  inventoryItem: {
    id: "gid://shopify/InventoryItem/100",
    tracked: true,
    inventoryLevels: {
      nodes: [
        {
          location: { id: "gid://shopify/Location/5" },
          quantities: [{ name: "available", quantity: 7 }],
        },
      ],
    },
  },
  ...overrides,
});

describe("normalizeVariant", () => {
  it("trims SKUs, drops blank barcodes and combines titles", () => {
    expect(normalizeVariant(rawVariant())).toEqual({
      externalVariantId: "gid://shopify/ProductVariant/1",
      externalProductId: "gid://shopify/Product/10",
      externalInventoryItemId: "gid://shopify/InventoryItem/100",
      sku: "TEE-BLK-M",
      barcode: null,
      title: "Logo Tee — Black / M",
      productStatus: "ACTIVE",
      tracked: true,
      stock: [{ externalLocationId: "gid://shopify/Location/5", available: 7 }],
    });
  });

  it("uses the product title alone for single-variant products and null for blank SKUs", () => {
    const variant = normalizeVariant(rawVariant({ title: "Default Title", sku: "  " }));
    expect(variant.title).toBe("Logo Tee");
    expect(variant.sku).toBeNull();
  });
});

describe("pagination", () => {
  it("follows cursors for locations and variants", async () => {
    const pages: Record<string, unknown[]> = {
      ChannelLocations: [
        { locations: { nodes: [{ id: "L1", name: "Warehouse", isActive: true, fulfillsOnlineOrders: true }], pageInfo: { hasNextPage: true, endCursor: "c1" } } },
        { locations: { nodes: [{ id: "L2", name: "Showroom", isActive: true, fulfillsOnlineOrders: false }], pageInfo: { hasNextPage: false, endCursor: null } } },
      ],
      ChannelVariants: [
        { productVariants: { nodes: [rawVariant()], pageInfo: { hasNextPage: true, endCursor: "v1" } } },
        { productVariants: { nodes: [rawVariant({ id: "gid://shopify/ProductVariant/2" })], pageInfo: { hasNextPage: false, endCursor: null } } },
      ],
    };
    const seen: unknown[] = [];
    const client: ShopifyAdminClient = {
      async query<T>(document: string, variables?: Record<string, unknown>) {
        seen.push(variables);
        const name = document.match(/query (\w+)/)![1]!;
        return pages[name]!.shift() as T;
      },
    };

    expect((await fetchLocations(client)).map((l) => l.name)).toEqual(["Warehouse", "Showroom"]);
    const variants = [];
    for await (const variant of fetchVariants(client)) variants.push(variant.externalVariantId);
    expect(variants).toEqual(["gid://shopify/ProductVariant/1", "gid://shopify/ProductVariant/2"]);
    expect(seen).toEqual([{ after: null }, { after: "c1" }, { after: null }, { after: "v1" }]);
  });
});

describe("canReceiveWebhooks", () => {
  it("only registers webhooks for public HTTPS deployments", () => {
    expect(canReceiveWebhooks("https://app.example.com")).toBe(true);
    expect(canReceiveWebhooks("http://localhost:3100")).toBe(false);
    expect(canReceiveWebhooks("https://localhost:3100")).toBe(false);
  });
});
