import { describe, expect, it, vi } from "vitest";
import { fetchWalmartOrders, normalizeWalmartOrder, WalmartResultCapError, WalmartShapeError, type WalmartOrder } from "./orders.js";
import { WalmartApiError, type WalmartClient } from "./client.js";

// Shaped like GET /v3/orders elements.order[]: the reference order
// ($24.95 item + $1.50 tax), plus buyer data that must not survive
// normalization.
function rawLine(overrides: Record<string, unknown> = {}) {
  return {
    lineNumber: "1",
    item: { productName: "Sample Eyeglass Holder (Black&Gold)", sku: "1722" },
    charges: {
      charge: [
        {
          chargeType: "PRODUCT",
          chargeName: "ItemPrice",
          chargeAmount: { currency: "USD", amount: 24.95 },
          tax: { taxName: "Tax1", taxAmount: { currency: "USD", amount: 1.5 } },
        },
      ],
    },
    orderLineQuantity: { unitOfMeasurement: "EACH", amount: "1" },
    statusDate: 1758390000000,
    orderLineStatuses: { orderLineStatus: [{ status: "Shipped", statusQuantity: { unitOfMeasurement: "EACH", amount: "1" } }] },
    ...overrides,
  };
}

function rawOrder(overrides: Record<string, unknown> = {}) {
  return {
    purchaseOrderId: "1000000000022",
    customerOrderId: "200000000000485",
    customerEmailId: "jane.buyer@relay.walmart.com",
    orderDate: 1758299246000,
    shippingInfo: {
      phone: "5555550100",
      postalAddress: { name: "Jane Buyer", address1: "123 Main Street", city: "Chicago", state: "IL", postalCode: "60601", country: "USA" },
    },
    orderLines: { orderLine: [rawLine()] },
    shipNode: { type: "SellerFulfilled" },
    ...overrides,
  };
}

function page(orders: unknown[], nextCursor: string | null = null, totalCount = orders.length) {
  return { list: { meta: { totalCount, limit: 200, nextCursor }, elements: { order: orders } } };
}

function fakeClient(...responses: unknown[]) {
  const get = vi.fn(async (_path: string, _query?: unknown) => {
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  return { client: { get } as unknown as WalmartClient, get };
}

async function collect(orders: AsyncGenerator<WalmartOrder>): Promise<WalmartOrder[]> {
  const out: WalmartOrder[] = [];
  for await (const order of orders) out.push(order);
  return out;
}

describe("normalizeWalmartOrder", () => {
  it("keeps identity, dates and exact money", () => {
    const order = normalizeWalmartOrder(rawOrder());

    expect(order).toEqual({
      purchaseOrderId: "1000000000022",
      customerOrderId: "200000000000485",
      orderDate: new Date(1758299246000),
      updatedAt: new Date(1758390000000),
      shipNodeType: "SellerFulfilled",
      totalPrice: "26.45",
      currency: "USD",
      shipBy: null,
      lines: [
        {
          lineNumber: "1",
          sku: "1722",
          productName: "Sample Eyeglass Holder (Black&Gold)",
          quantity: 1,
          price: "24.95",
          statuses: [{ status: "Shipped", quantity: 1 }],
          cancelled: false,
          cancelledQuantity: 0,
          statusDate: new Date(1758390000000),
        },
      ],
    });
  });

  it("drops buyer and address data", () => {
    const json = JSON.stringify(normalizeWalmartOrder(rawOrder()));

    for (const leaked of ["Jane", "relay.walmart.com", "123 Main Street", "Chicago", "60601", "5555550100"]) {
      expect(json).not.toContain(leaked);
    }
  });

  it("counts shipping in the total but not in the line price", () => {
    const line = rawLine({
      charges: {
        charge: [
          { chargeType: "PRODUCT", chargeAmount: { currency: "USD", amount: 10 }, tax: null },
          { chargeType: "SHIPPING", chargeAmount: { currency: "USD", amount: 3.99 }, tax: null },
        ],
      },
    });

    const order = normalizeWalmartOrder(rawOrder({ orderLines: { orderLine: [line] } }));

    expect(order.totalPrice).toBe("13.99");
    expect(order.lines[0]!.price).toBe("10");
  });

  it("gives no total when currencies differ", () => {
    const line = rawLine({
      charges: {
        charge: [
          { chargeType: "PRODUCT", chargeAmount: { currency: "USD", amount: 10 } },
          { chargeType: "SHIPPING", chargeAmount: { currency: "CAD", amount: 2 } },
        ],
      },
    });

    const order = normalizeWalmartOrder(rawOrder({ orderLines: { orderLine: [line] } }));

    expect(order.totalPrice).toBeNull();
    expect(order.currency).toBeNull();
  });

  it("gives no money when an amount is malformed, rather than a wrong number", () => {
    const line = rawLine({ charges: { charge: [{ chargeType: "PRODUCT", chargeAmount: { currency: "USD", amount: "ten" } }] } });

    const order = normalizeWalmartOrder(rawOrder({ orderLines: { orderLine: [line] } }));

    expect(order.lines[0]!.price).toBeNull();
    expect(order.totalPrice).toBeNull();
  });

  it("gives a line no price when it has no PRODUCT charge", () => {
    const line = rawLine({ charges: { charge: [{ chargeType: "SHIPPING", chargeAmount: { currency: "USD", amount: 2 } }] } });

    expect(normalizeWalmartOrder(rawOrder({ orderLines: { orderLine: [line] } })).lines[0]!.price).toBeNull();
  });

  it("marks a line cancelled only when every status on it is Cancelled", () => {
    const cancelled = rawLine({ orderLineStatuses: { orderLineStatus: [{ status: "Cancelled", statusQuantity: { amount: "1" } }] } });

    expect(normalizeWalmartOrder(rawOrder({ orderLines: { orderLine: [cancelled] } })).lines[0]!.cancelled).toBe(true);
  });

  it("tracks a partial cancellation without marking the whole line cancelled", () => {
    const line = rawLine({
      orderLineQuantity: { unitOfMeasurement: "EACH", amount: "2" },
      orderLineStatuses: {
        orderLineStatus: [
          { status: "Shipped", statusQuantity: { amount: "1" } },
          { status: "Cancelled", statusQuantity: { amount: "1" } },
        ],
      },
    });

    const result = normalizeWalmartOrder(rawOrder({ orderLines: { orderLine: [line] } })).lines[0]!;

    expect(result.cancelled).toBe(false);
    expect(result.cancelledQuantity).toBe(1);
  });

  it("gives status quantity null rather than 0 when it is missing", () => {
    const line = rawLine({ orderLineStatuses: { orderLineStatus: [{ status: "Shipped" }] } });

    const result = normalizeWalmartOrder(rawOrder({ orderLines: { orderLine: [line] } })).lines[0]!;

    expect(result.statuses[0]!.quantity).toBeNull();
  });

  it("throws on an order missing its purchase order id", () => {
    expect(() => normalizeWalmartOrder(rawOrder({ purchaseOrderId: undefined }))).toThrow(WalmartShapeError);
  });

  it("throws when a line's quantity is zero", () => {
    const line = rawLine({ orderLineQuantity: { unitOfMeasurement: "EACH", amount: "0" } });

    expect(() => normalizeWalmartOrder(rawOrder({ orderLines: { orderLine: [line] } }))).toThrow(WalmartShapeError);
  });

  it("totals money across two lines", () => {
    const line2 = rawLine({
      lineNumber: "2",
      charges: { charge: [{ chargeType: "PRODUCT", chargeAmount: { currency: "USD", amount: 5 } }] },
    });

    const order = normalizeWalmartOrder(rawOrder({ orderLines: { orderLine: [rawLine(), line2] } }));

    expect(order.totalPrice).toBe("31.45");
  });

  it("adds nothing for tax whether it is null or absent", () => {
    const withNullTax = rawLine({
      charges: { charge: [{ chargeType: "PRODUCT", chargeAmount: { currency: "USD", amount: 10 }, tax: null }] },
    });
    const withoutTaxKey = rawLine({ charges: { charge: [{ chargeType: "PRODUCT", chargeAmount: { currency: "USD", amount: 10 } }] } });

    const a = normalizeWalmartOrder(rawOrder({ orderLines: { orderLine: [withNullTax] } }));
    const b = normalizeWalmartOrder(rawOrder({ orderLines: { orderLine: [withoutTaxKey] } }));

    expect(a.totalPrice).toBe("10");
    expect(b.totalPrice).toBe("10");
  });

  it("gives no total when an order has no charges", () => {
    const line = rawLine({ charges: { charge: [] } });

    const order = normalizeWalmartOrder(rawOrder({ orderLines: { orderLine: [line] } }));

    expect(order.totalPrice).toBeNull();
  });
});

/**
 * A live seller-fulfilled order, read 2026-12-01 and trimmed to the fields that
 * are not about the buyer. Seller Center showed "Ship by 09/29/2026" for it:
 * `estimatedShipDate` is 11:00 PM Eastern that day.
 */
const realOrder = {
  purchaseOrderId: "100000000000003",
  customerOrderId: "200000000000001",
  orderDate: 1790702477565,
  shippingInfo: { estimatedDeliveryDate: 1791399600000, estimatedShipDate: 1790737200000, methodCode: "Value" },
  orderLines: {
    orderLine: [
      {
        lineNumber: "1",
        item: { productName: "Sample Decoration, White, 1 Count", sku: "sample01" },
        charges: {
          charge: [
            {
              chargeType: "PRODUCT",
              chargeName: "ItemPrice",
              chargeAmount: { currency: "USD", amount: 35.98 },
              tax: { taxName: "Tax1", taxAmount: { currency: "USD", amount: 3.15 } },
            },
          ],
        },
        orderLineQuantity: { unitOfMeasurement: "EACH", amount: "2" },
        statusDate: 1791217290000,
        orderLineStatuses: { orderLineStatus: [{ status: "Delivered", statusQuantity: { unitOfMeasurement: "EACH", amount: "2" } }] },
        fulfillment: { fulfillmentOption: "DELIVERY", shipMethod: "VALUE", pickUpDateTime: 1791486000000 },
      },
    ],
  },
  shipNode: { type: "SellerFulfilled" },
};

describe("normalizeWalmartOrder shipBy", () => {
  const shipByFor = (shippingInfo: unknown) => normalizeWalmartOrder(rawOrder({ shippingInfo })).shipBy;

  it("reads the deadline from a real order", () => {
    const order = normalizeWalmartOrder(realOrder);

    expect(order.shipBy).toEqual(new Date("2026-09-30T03:00:00.000Z"));
    expect(order.totalPrice).toBe("39.13");
  });

  it("accepts an ISO string", () => {
    expect(shipByFor({ estimatedShipDate: "2026-09-30T03:00:00.000Z" })).toEqual(new Date(1790737200000));
  });

  it("is null when shippingInfo or the date is missing", () => {
    for (const shippingInfo of [undefined, null, [], {}, "x", { estimatedShipDate: null }]) {
      expect(shipByFor(shippingInfo)).toBeNull();
    }
  });

  it("is null for zero, negative, numeric-string and garbage values, and still returns the order", () => {
    // "0" matters: new Date("0") is a valid date in the year 2000.
    for (const estimatedShipDate of [0, -1, "0", "1790737200000", "soon", "", "2026", Number.NaN, Number.POSITIVE_INFINITY, {}, true, [1790737200000]]) {
      const order = normalizeWalmartOrder(rawOrder({ shippingInfo: { estimatedShipDate } }));
      expect(order.shipBy).toBeNull();
      expect(order.purchaseOrderId).toBe("1000000000022");
      expect(order.lines).toHaveLength(1);
    }
  });

  it("is null for an ISO-looking string that is not a real date", () => {
    expect(shipByFor({ estimatedShipDate: "2026-13-45T99:00:00Z" })).toBeNull();
  });

  it("never falls back to the delivery date", () => {
    expect(shipByFor({ estimatedDeliveryDate: 1791399600000 })).toBeNull();
  });

  it("still drops buyer and address data when the date is read", () => {
    const base = rawOrder();
    const order = normalizeWalmartOrder({ ...base, shippingInfo: { ...base.shippingInfo, estimatedShipDate: 1790737200000 } });

    expect(order.shipBy).toEqual(new Date(1790737200000));
    const json = JSON.stringify(order);
    for (const leaked of ["Jane", "relay.walmart.com", "123 Main Street", "Chicago", "60601", "5555550100"]) {
      expect(json).not.toContain(leaked);
    }
  });
});

describe("fetchWalmartOrders", () => {
  const window = { start: new Date("2026-09-25T00:00:00Z"), end: new Date("2026-09-25T00:05:00Z") };
  const createdStartDate = new Date(window.end.getTime() - 180 * 86_400_000).toISOString();

  it("queries by last-modified window and follows nextCursor", async () => {
    const second = rawOrder({ purchaseOrderId: "1000000000023", customerOrderId: "200000000000486" });
    const { client, get } = fakeClient(page([rawOrder()], "?limit=200&hasMoreElements=true&soIndex=1", 2), page([second]));

    const orders = await collect(fetchWalmartOrders(client, window));

    expect(orders.map((order) => order.purchaseOrderId)).toEqual(["1000000000022", "1000000000023"]);
    expect(get.mock.calls[0]).toEqual([
      "/v3/orders",
      {
        lastModifiedStartDate: "2026-09-25T00:00:00.000Z",
        lastModifiedEndDate: "2026-09-25T00:05:00.000Z",
        createdStartDate,
        limit: 200,
        productInfo: "false",
        shipNodeType: "SellerFulfilled",
      },
    ]);
    expect(get.mock.calls[1]).toEqual(["/v3/orders?limit=200&hasMoreElements=true&soIndex=1", undefined]);
  });

  it("reads every ship node type given and yields orders from each", async () => {
    const sellerOrder = rawOrder();
    const wfsOrder = rawOrder({ purchaseOrderId: "1000000000100", customerOrderId: "200000000000500" });
    const { client, get } = fakeClient(page([sellerOrder]), page([wfsOrder]));

    const orders = await collect(fetchWalmartOrders(client, window, { shipNodeTypes: ["SellerFulfilled", "WFSFulfilled"] }));

    expect(orders.map((order) => order.purchaseOrderId)).toEqual(["1000000000022", "1000000000100"]);
    expect(get).toHaveBeenCalledTimes(2);
    expect((get.mock.calls[0]![1] as Record<string, unknown>).shipNodeType).toBe("SellerFulfilled");
    expect((get.mock.calls[1]![1] as Record<string, unknown>).shipNodeType).toBe("WFSFulfilled");
  });

  it("treats Walmart's 404 for an empty window as no orders", async () => {
    const { client } = fakeClient(new WalmartApiError(404, "/v3/orders", "No orders found", null, "CONTENT_NOT_FOUND.GMP_ORDER_API"));

    await expect(collect(fetchWalmartOrders(client, window))).resolves.toEqual([]);
  });

  it("rethrows a first-page 404 that doesn't carry a Walmart not-found code", async () => {
    const { client } = fakeClient(new WalmartApiError(404, "/v3/orders", "Not Found"));

    await expect(collect(fetchWalmartOrders(client, window))).rejects.toBeInstanceOf(WalmartApiError);
  });

  it("rethrows a 404 that happens on a later page rather than treating it as empty", async () => {
    const { client } = fakeClient(
      page([rawOrder()], "?limit=200&soIndex=1"),
      new WalmartApiError(404, "/v3/orders", "No orders found", null, "CONTENT_NOT_FOUND.GMP_ORDER_API"),
    );

    await expect(collect(fetchWalmartOrders(client, window))).rejects.toBeInstanceOf(WalmartApiError);
  });

  it("refuses a window larger than Walmart will page through", async () => {
    const { client } = fakeClient(page([rawOrder()], null, 20_001));

    await expect(collect(fetchWalmartOrders(client, window))).rejects.toBeInstanceOf(WalmartResultCapError);
  });

  it("skips an unreadable order when onSkipped is given, and continues with the rest", async () => {
    const bad = rawOrder({ purchaseOrderId: undefined });
    const good2 = rawOrder({ purchaseOrderId: "1000000000099", customerOrderId: "200000000000499" });
    const { client } = fakeClient(page([rawOrder(), bad, good2]));
    const skipped: WalmartShapeError[] = [];

    const orders = await collect(fetchWalmartOrders(client, window, { onSkipped: (error) => skipped.push(error) }));

    expect(orders.map((order) => order.purchaseOrderId)).toEqual(["1000000000022", "1000000000099"]);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toBeInstanceOf(WalmartShapeError);
  });

  it("throws on an unreadable order when onSkipped is not given", async () => {
    const bad = rawOrder({ purchaseOrderId: undefined });
    const { client } = fakeClient(page([rawOrder(), bad]));

    await expect(collect(fetchWalmartOrders(client, window))).rejects.toBeInstanceOf(WalmartShapeError);
  });

  it("throws when maxPages runs out mid-read", async () => {
    const { client } = fakeClient(page([rawOrder()], "?limit=200&soIndex=1"), page([rawOrder()]));

    await expect(collect(fetchWalmartOrders(client, window, { maxPages: 1 }))).rejects.toThrow(/did not finish paging/);
  });

  it("accepts a nextCursor without a leading question mark", async () => {
    const second = rawOrder({ purchaseOrderId: "1000000000999", customerOrderId: "200000000000999" });
    const { client, get } = fakeClient(page([rawOrder()], "limit=200&soIndex=1"), page([second]));

    const orders = await collect(fetchWalmartOrders(client, window));

    expect(orders).toHaveLength(2);
    expect(get.mock.calls[1]![0]).toBe("/v3/orders?limit=200&soIndex=1");
  });

  it("throws when a page's nextCursor repeats the cursor just used, rather than looping forever", async () => {
    const { client, get } = fakeClient(page([rawOrder()], "?limit=200&soIndex=1"), page([rawOrder()], "?limit=200&soIndex=1"));

    await expect(collect(fetchWalmartOrders(client, window))).rejects.toThrow("Walmart repeated an orders cursor; paging is stuck.");
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("returns no orders when a page has no order list but totalCount is 0", async () => {
    const { client } = fakeClient({ list: { meta: { totalCount: 0 } } });

    await expect(collect(fetchWalmartOrders(client, window))).resolves.toEqual([]);
  });

  it("throws WalmartShapeError when a page has no order list and totalCount isn't 0", async () => {
    const { client } = fakeClient({ unexpected: true });

    await expect(collect(fetchWalmartOrders(client, window))).rejects.toBeInstanceOf(WalmartShapeError);
  });

  it("throws WalmartShapeError for a missing order list even when onSkipped is set", async () => {
    const { client } = fakeClient({ unexpected: true });

    await expect(collect(fetchWalmartOrders(client, window, { onSkipped: () => undefined }))).rejects.toBeInstanceOf(WalmartShapeError);
  });

  it("floors createdStartDate at window.start when the window is wider than the history lookback", async () => {
    const wideWindow = { start: new Date("2025-09-25T00:00:00Z"), end: new Date("2026-09-25T00:00:00Z") };
    const { client, get } = fakeClient(page([rawOrder()]));

    await collect(fetchWalmartOrders(client, wideWindow));

    expect((get.mock.calls[0]![1] as Record<string, unknown>).createdStartDate).toBe(wideWindow.start.toISOString());
  });
});
