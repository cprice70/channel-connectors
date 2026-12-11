import { describe, expect, it, vi } from "vitest";
import type { ShopifyAdminClient } from "./admin-client.js";
import { fetchShopifyOrders, normalizeShopifyOrder, ORDERS_QUERY, ShopifyOrderShapeError, type RawShopifyOrder } from "./orders.js";

function rawOrder(overrides: Partial<RawShopifyOrder> = {}): RawShopifyOrder {
  return {
    id: "gid://shopify/Order/5550001",
    legacyResourceId: "5550001",
    name: "#1042",
    number: 42,
    sourceName: "web",
    sourceIdentifier: "577123456789012345",
    tags: [],
    createdAt: "2026-09-20T15:00:00Z",
    updatedAt: "2026-09-21T09:30:00Z",
    cancelledAt: null,
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: "FULFILLED",
    totalPriceSet: { shopMoney: { amount: "54.90", currencyCode: "USD" } },
    channelInformation: { channelDefinition: { handle: "online_store", channelName: "Online Store" } },
    lineItems: {
      nodes: [
        {
          id: "gid://shopify/LineItem/9001",
          sku: " SMP-1 ",
          name: "Sample Eyeglass Holder",
          quantity: 2,
          originalTotalSet: { shopMoney: { amount: "49.90", currencyCode: "USD" } },
          variant: { id: "gid://shopify/ProductVariant/7001" },
          product: { id: "gid://shopify/Product/6001" },
        },
      ],
      pageInfo: { hasNextPage: false },
    },
    ...overrides,
  };
}

function page(nodes: RawShopifyOrder[], endCursor: string | null = null) {
  return { orders: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } } };
}

describe("normalizeShopifyOrder", () => {
  it("maps identity, money, statuses and dates", () => {
    const order = normalizeShopifyOrder(rawOrder());

    expect(order).toMatchObject({
      externalOrderId: "5550001",
      orderNumber: "42",
      name: "#1042",
      sourceName: "web",
      channelHandle: "online_store",
      financialStatus: "PAID",
      fulfillmentStatus: "FULFILLED",
      totalPrice: "54.90",
      currency: "USD",
      createdAt: new Date("2026-09-20T15:00:00Z"),
      updatedAt: new Date("2026-09-21T09:30:00Z"),
      cancelledAt: null,
    });
  });

  it("maps lines with the extended price and the same ids listings use", () => {
    const [line] = normalizeShopifyOrder(rawOrder()).lines;

    expect(line).toEqual({
      lineId: "gid://shopify/LineItem/9001",
      sku: "SMP-1",
      title: "Sample Eyeglass Holder",
      quantity: 2,
      price: "49.90",
      externalVariantId: "gid://shopify/ProductVariant/7001",
      externalProductId: "gid://shopify/Product/6001",
    });
  });

  it("keeps a line with no SKU, deleted variant or deleted product", () => {
    const raw = rawOrder();
    raw.lineItems.nodes[0] = { ...raw.lineItems.nodes[0]!, sku: null, variant: null, product: null };

    const [line] = normalizeShopifyOrder(raw).lines;

    expect(line).toMatchObject({ sku: null, externalVariantId: null, externalProductId: null });
  });

  it("reads a cancelled order's cancellation time", () => {
    const order = normalizeShopifyOrder(rawOrder({ cancelledAt: "2026-09-21T10:00:00Z" }));

    expect(order.cancelledAt).toEqual(new Date("2026-09-21T10:00:00Z"));
  });

  it("nulls a malformed amount rather than guessing", () => {
    const order = normalizeShopifyOrder(rawOrder({ totalPriceSet: { shopMoney: { amount: "54,90", currencyCode: "USD" } } }));

    expect(order.totalPrice).toBeNull();
  });

  it("refuses an order with more lines than one page reads", () => {
    const raw = rawOrder();
    raw.lineItems.pageInfo.hasNextPage = true;

    expect(() => normalizeShopifyOrder(raw)).toThrow(ShopifyOrderShapeError);
  });

  it("carries the originating platform's order ID", () => {
    expect(normalizeShopifyOrder(rawOrder()).sourceIdentifier).toBe("577123456789012345");
  });

  it("reads a missing or blank source identifier as null", () => {
    expect(normalizeShopifyOrder(rawOrder({ sourceIdentifier: null })).sourceIdentifier).toBeNull();
    expect(normalizeShopifyOrder(rawOrder({ sourceIdentifier: "  " })).sourceIdentifier).toBeNull();
  });

  it("carries the order's tags as Shopify sent them", () => {
    const order = normalizeShopifyOrder(rawOrder({ tags: ["Shipped by TikTok", "TikTokOrderID:577000000000000001"] }));

    expect(order.tags).toEqual(["Shipped by TikTok", "TikTokOrderID:577000000000000001"]);
  });
});

describe("fetchShopifyOrders", () => {
  const window = { start: new Date("2026-09-20T00:00:00Z"), end: new Date("2026-09-21T00:00:00Z") };

  it("filters on updated_at inside the window and pages until done", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce(page([rawOrder()], "cursor-1"))
      .mockResolvedValueOnce(page([rawOrder({ legacyResourceId: "5550002", number: 43 })]));
    const client: ShopifyAdminClient = { query };

    const orders = [];
    for await (const order of fetchShopifyOrders(client, window)) orders.push(order);

    expect(orders.map((o) => o.orderNumber)).toEqual(["42", "43"]);
    expect(query).toHaveBeenNthCalledWith(1, ORDERS_QUERY, {
      query: "updated_at:>='2026-09-20T00:00:00.000Z' AND updated_at:<'2026-09-21T00:00:00.000Z'",
      after: null,
    });
    expect(query.mock.calls[1]![1]).toMatchObject({ after: "cursor-1" });
  });

  it("hands an unreadable order to onSkipped and keeps reading", async () => {
    const tooLong = rawOrder({ legacyResourceId: "5550003" });
    tooLong.lineItems.pageInfo.hasNextPage = true;
    const client: ShopifyAdminClient = { query: vi.fn().mockResolvedValueOnce(page([tooLong, rawOrder()])) };
    const onSkipped = vi.fn();

    const orders = [];
    for await (const order of fetchShopifyOrders(client, window, { onSkipped })) orders.push(order);

    expect(orders).toHaveLength(1);
    expect(onSkipped).toHaveBeenCalledWith(expect.objectContaining({ externalOrderId: "5550003" }));
  });

  it("throws on an unreadable order when no onSkipped is given", async () => {
    const tooLong = rawOrder();
    tooLong.lineItems.pageInfo.hasNextPage = true;
    const client: ShopifyAdminClient = { query: vi.fn().mockResolvedValueOnce(page([tooLong])) };

    await expect(async () => {
      for await (const _ of fetchShopifyOrders(client, window)) void _;
    }).rejects.toThrow(ShopifyOrderShapeError);
  });

  it("stops when Shopify repeats a cursor", async () => {
    const client: ShopifyAdminClient = {
      query: vi.fn().mockResolvedValueOnce(page([rawOrder()], "same")).mockResolvedValueOnce(page([rawOrder()], "same")),
    };

    await expect(async () => {
      for await (const _ of fetchShopifyOrders(client, window)) void _;
    }).rejects.toThrow(/repeated an orders cursor/);
  });
});
