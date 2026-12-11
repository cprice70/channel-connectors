import { describe, expect, it } from "vitest";
import { amazonOrderAction, fetchAmazonOrders, normalizeOrder, type RawAmazonOrder } from "./orders.js";
import type { SpApiClient } from "./sp-api.js";

const rawOrder = {
  orderId: "113-0000000-0000002",
  createdTime: "2026-09-14T11:00:00Z",
  lastUpdatedTime: "2026-09-14T11:05:00Z",
  salesChannel: { marketplaceId: "ATVPDKIKX0DER" },
  fulfillment: { fulfillmentStatus: "UNSHIPPED", fulfilledBy: "MERCHANT" },
  orderItems: [{
    orderItemId: "10000000000001",
    quantityOrdered: 2,
    product: { sellerSku: "TEE-BLK-M", asin: "B0EXAMPLE1", price: { unitPrice: { amount: "12.49", currencyCode: "USD" } } },
  }],
};

describe("normalizeOrder", () => {
  it("reads status, fulfillment and items", () => {
    expect(normalizeOrder(rawOrder, { amount: "24.98", currency: "USD" })).toEqual({
      orderId: "113-0000000-0000002",
      status: "UNSHIPPED",
      fulfilledBy: "MERCHANT",
      createdTime: "2026-09-14T11:00:00Z",
      lastUpdatedTime: "2026-09-14T11:05:00Z",
      totalPrice: "24.98",
      currency: "USD",
      shipBy: null,
      // 2 units at 12.49 is 24.98, not 12.49 -- unitPrice is per unit.
      items: [{ orderItemId: "10000000000001", sellerSku: "TEE-BLK-M", asin: "B0EXAMPLE1", quantity: 2, price: "24.98" }],
    });
  });

  it("tolerates missing optional fields", () => {
    const order = normalizeOrder({
      orderId: "1",
      createdTime: "2026-09-14T11:00:00Z",
      lastUpdatedTime: "2026-09-14T11:00:00Z",
      orderItems: [{ orderItemId: "a", quantityOrdered: 1, product: {} }],
    }, null);
    expect(order).toMatchObject({
      status: "", fulfilledBy: null, totalPrice: null, currency: null, shipBy: null,
      items: [{ orderItemId: "a", sellerSku: null, asin: null, quantity: 1, price: null }],
    });
  });
});

describe("normalizeOrder money", () => {
  const total = { amount: "24.98", currency: "USD" };

  it("carries the order total through", () => {
    expect(normalizeOrder(rawOrder, total).totalPrice).toBe("24.98");
    expect(normalizeOrder(rawOrder, total).currency).toBe("USD");
  });

  it("extends the unit price by quantity", () => {
    const order = { ...rawOrder, orderItems: [{ ...rawOrder.orderItems[0]!, quantityOrdered: 3 }] };
    expect(normalizeOrder(order, total).items[0]!.price).toBe("37.47");
  });

  it("leaves totalPrice and currency null when v0 has no matching order", () => {
    const order = normalizeOrder(rawOrder, null);
    expect(order.totalPrice).toBeNull();
    expect(order.currency).toBeNull();
  });

  it("leaves every line price null when the order total is unknown, even with a valid unit price", () => {
    // An order whose currency we don't know cannot have a trustworthy line amount,
    // the same rule Etsy's line/receipt currency guard uses.
    expect(normalizeOrder(rawOrder, null).items[0]!.price).toBeNull();
  });

  it("drops a line price denominated differently from the order total", () => {
    const order = {
      ...rawOrder,
      orderItems: [{ ...rawOrder.orderItems[0]!, product: { ...rawOrder.orderItems[0]!.product, price: { unitPrice: { amount: "12.49", currencyCode: "EUR" } } } }],
    };
    expect(normalizeOrder(order, total).items[0]!.price).toBeNull();
  });

  it("leaves a line price null when the item has no unit price", () => {
    const order = { ...rawOrder, orderItems: [{ orderItemId: "x", quantityOrdered: 1, product: {} }] };
    expect(normalizeOrder(order, total).items[0]!.price).toBeNull();
  });
});

/**
 * A live unshipped merchant-fulfilled order from searchOrders (v2026-01-01,
 * includedData FULFILLMENT), read 2026-12-01 with the product title removed.
 * `latestDateTime` is 11:59:59 PM Pacific on Dec 2, and equals Orders v0's
 * LatestShipDate for the same order.
 */
const realOrder = {
  orderId: "112-0000000-0000002",
  createdTime: "2026-11-30T21:08:18.199Z",
  lastUpdatedTime: "2026-11-30T21:36:52.106Z",
  fulfillment: {
    shipByWindow: { latestDateTime: "2026-12-03T07:59:59Z", earliestDateTime: "2026-12-02T08:00:00Z" },
    promiseCalculationInputs: { transitTime: { details: { shippingService: "UPS_PTP_GROUNDSAVER" }, dataSource: "AMAZON_AUTOMATED" } },
    fulfilledBy: "MERCHANT",
    deliverByWindow: { latestDateTime: "2026-12-06T07:59:59Z", earliestDateTime: "2026-12-05T08:00:00Z" },
    fulfillmentStatus: "UNSHIPPED",
    fulfillmentServiceLevel: "STANDARD",
  },
  salesChannel: { marketplaceId: "ATVPDKIKX0DER", marketplaceName: "Amazon.com", channelName: "AMAZON" },
  orderItems: [{
    product: {
      condition: { conditionSubtype: "NEW", conditionType: "NEW" },
      price: { unitPrice: { amount: "28.95", currencyCode: "USD" } },
      asin: "B0EXAMPLE2",
      sellerSku: "AB-CDEF-GHIJ",
    },
    orderItemId: "100000000000002",
    quantityOrdered: 1,
    fulfillment: { quantityUnfulfilled: 1, quantityFulfilled: 0 },
  }],
};

describe("normalizeOrder shipBy", () => {
  const withWindow = (shipByWindow: unknown, extra: Record<string, unknown> = {}) =>
    normalizeOrder({ ...rawOrder, fulfillment: { ...rawOrder.fulfillment, shipByWindow, ...extra } } as RawAmazonOrder, null);

  it("reads the deadline from a real order, as Amazon sent it", () => {
    const order = normalizeOrder(realOrder, null);

    expect(order.shipBy).toBe("2026-12-03T07:59:59Z");
    expect(order.status).toBe("UNSHIPPED");
    expect(order.fulfilledBy).toBe("MERCHANT");
  });

  it("is null when the window or its latest time is missing", () => {
    const { fulfillment: _fulfillment, ...noFulfillment } = rawOrder;
    expect(normalizeOrder(noFulfillment, null).shipBy).toBeNull();
    expect(normalizeOrder(rawOrder, null).shipBy).toBeNull();
    for (const window of [undefined, null, {}, [], "2026-12-03T07:59:59Z", { latestDateTime: null }]) {
      expect(withWindow(window).shipBy).toBeNull();
    }
  });

  it("is null for a value that is not a readable date, and still returns the order", () => {
    for (const latestDateTime of ["", "   ", "soon", "2026-13-45T99:00:00Z", 0, 1796273940, {}, true, ["2026-12-03T07:59:59Z"]]) {
      const order = withWindow({ latestDateTime });
      expect(order.shipBy).toBeNull();
      expect(order.orderId).toBe("113-0000000-0000002");
      expect(order.items).toHaveLength(1);
    }
  });

  it("never falls back to the earliest time or the delivery window", () => {
    const order = withWindow(
      { earliestDateTime: "2026-12-02T08:00:00Z" },
      { deliverByWindow: { earliestDateTime: "2026-12-05T08:00:00Z", latestDateTime: "2026-12-06T07:59:59Z" } },
    );
    expect(order.shipBy).toBeNull();
  });

  it("trims but does not rewrite the string", () => {
    expect(withWindow({ latestDateTime: " 2026-12-03T07:59:59Z " }).shipBy).toBe("2026-12-03T07:59:59Z");
    expect(withWindow({ latestDateTime: "2026-12-03T07:59:59.000+00:00" }).shipBy).toBe("2026-12-03T07:59:59.000+00:00");
  });

  it("leaves an Amazon-fulfilled order's deadline for the consumer to decide", () => {
    expect(withWindow({ latestDateTime: "2026-12-03T07:59:59Z" }, { fulfilledBy: "AMAZON" }).shipBy).toBe("2026-12-03T07:59:59Z");
  });
});

describe("fetchAmazonOrders", () => {
  it("requests updated orders with fulfillment data only, following nextToken, after fetching v0 order totals", async () => {
    const calls: { path: string; query: Record<string, unknown> }[] = [];
    const v2026Pages = [
      { orders: [rawOrder], pagination: { nextToken: "page-2" } },
      { orders: [{ ...rawOrder, orderId: "113-0000000-0000001" }], pagination: {} },
    ];
    let v2026Call = 0;
    const client: SpApiClient = {
      async get<T>(path: string, query: Record<string, unknown> = {}) {
        calls.push({ path, query });
        if (path === "/orders/v0/orders") {
          return { payload: { Orders: [{ AmazonOrderId: rawOrder.orderId, OrderTotal: { Amount: "24.98", CurrencyCode: "USD" } }] } } as T;
        }
        return v2026Pages[v2026Call++] as T;
      },
    };

    const orders = [];
    for await (const order of fetchAmazonOrders(client, {
      marketplaceId: "ATVPDKIKX0DER",
      lastUpdatedAfter: "2026-09-11T12:00:00.000Z",
      lastUpdatedBefore: "2026-09-14T11:58:00.000Z",
    })) {
      orders.push({ id: order.orderId, total: order.totalPrice });
    }

    // The order v0 knows about gets a total; the second, which v0 never saw, does not.
    expect(orders).toEqual([
      { id: "113-0000000-0000002", total: "24.98" },
      { id: "113-0000000-0000001", total: null },
    ]);
    expect(calls[0]!.path).toBe("/orders/v0/orders");
    expect(calls.slice(1).every((c) => c.path === "/orders/2026-01-01/orders")).toBe(true);
  });
});

describe("amazonOrderAction", () => {
  it("counts paid statuses, puts stock back for CANCELLED and waits on everything else", () => {
    // Amazon's own status names, kept local to this connector so the shared
    // intake core never has to know them.
    for (const status of ["UNSHIPPED", "PARTIALLY_SHIPPED", "SHIPPED"]) expect(amazonOrderAction(status)).toBe("sale");
    expect(amazonOrderAction("CANCELLED")).toBe("cancel");
    for (const status of ["PENDING", "PENDING_AVAILABILITY", "UNFULFILLABLE", "SOMETHING_NEW", ""]) expect(amazonOrderAction(status)).toBe("none");
  });
});
