import { describe, expect, it, vi } from "vitest";
import type { EtsyClient, EtsyQuery } from "./client.js";
import { etsyMoneyOf, fetchEtsyOrders, normalizeReceipt, type EtsyOrder } from "./orders.js";

/** Etsy sends every timestamp as Unix epoch seconds, UTC. */
const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/** Every buyer field the spec lists on an Etsy receipt, plus the buyer's id. */
const buyer = {
  name: "Ada Lovelace",
  buyer_email: "ada@example.com",
  first_line: "12 Baker Street",
  second_line: "Flat 4",
  city: "Nottingham",
  state: "Nottinghamshire",
  zip: "NG1 1AA",
  country_iso: "GB",
  formatted_address: "12 Baker Street, Flat 4, Nottingham NG1 1AA",
  buyer_user_id: 7712345,
};

/**
 * The exact keys a normalized order and line may have, compared with toEqual: any
 * field passed through from the raw receipt later, buyer or not, fails this test.
 */
const ORDER_KEYS = ["action", "createdAt", "currency", "lines", "receiptId", "shipBy", "status", "totalPrice", "updatedAt"];
const LINE_KEYS = ["listingId", "price", "productId", "quantity", "sku", "transactionId"];

const keysOf = (value: object) => Object.keys(value).sort();

const transaction = (id: string, overrides: Record<string, unknown> = {}) => ({
  transaction_id: id,
  listing_id: 9001,
  product_id: 2001,
  sku: `SKU-${id}`,
  quantity: 1,
  price: { amount: 500, divisor: 100, currency_code: "USD" },
  ...overrides,
});

const receipt = (id: number, overrides: Record<string, unknown> = {}) => ({
  receipt_id: id,
  status: "paid",
  // Etsy's receipt carries both spellings of each timestamp.
  create_timestamp: seconds("2026-09-17T10:00:00Z"),
  created_timestamp: seconds("2026-09-17T10:00:00Z"),
  update_timestamp: seconds("2026-09-17T10:05:00Z"),
  updated_timestamp: seconds("2026-09-17T10:05:00Z"),
  ...buyer,
  transactions: [transaction(`t${id}`)],
  grandtotal: { amount: 1234, divisor: 100, currency_code: "USD" },
  ...overrides,
});

/** Pages the given raw receipts by the requested limit and offset. */
function fakeClient(receipts: unknown[]) {
  const get = vi.fn(async (path: string, query?: EtsyQuery): Promise<unknown> => {
    if (path !== "/shops/555001/receipts") throw new Error(`unexpected get ${path}`);
    const offset = Number(query?.offset ?? 0);
    const limit = Number(query?.limit ?? 100);
    return { count: receipts.length, results: receipts.slice(offset, offset + limit) };
  });
  const probe = vi.fn(async (): Promise<void> => {
    throw new Error("fetchEtsyOrders must never probe");
  });
  const client: EtsyClient = { get: get as unknown as EtsyClient["get"], probe };
  return { get, probe, client };
}

async function collect(orders: AsyncGenerator<EtsyOrder>): Promise<EtsyOrder[]> {
  const out: EtsyOrder[] = [];
  for await (const order of orders) out.push(order);
  return out;
}

describe("normalizeReceipt", () => {
  it("keeps only the order fields, so no buyer field can survive", () => {
    const order = normalizeReceipt(receipt(1))!;

    // The key sets are the guard: a passthrough field fails here before anyone
    // has to think about whether it happens to carry buyer data.
    expect(keysOf(order)).toEqual(ORDER_KEYS);
    expect(keysOf(order.lines[0]!)).toEqual(LINE_KEYS);
    // Bare substrings, not `"name":`, so a buyer field nested under a renamed key
    // is caught too.
    const serialized = JSON.stringify(order);
    for (const field of Object.keys(buyer)) expect(serialized).not.toContain(field);
    for (const value of Object.values(buyer)) expect(serialized).not.toContain(String(value));

    expect(order).toEqual({
      receiptId: "1",
      status: "paid",
      action: "sale",
      createdAt: new Date("2026-09-17T10:00:00Z"),
      updatedAt: new Date("2026-09-17T10:05:00Z"),
      totalPrice: "12.34",
      currency: "USD",
      shipBy: null,
      lines: [{ transactionId: "t1", listingId: "9001", productId: "2001", sku: "SKU-t1", quantity: 1, price: "5.00" }],
    });
  });

  it("maps the status to what it means for stock", () => {
    const actionFor = (status: string) => normalizeReceipt(receipt(1, { status }))!.action;

    for (const status of ["paid", "completed", " Paid ", "COMPLETED"]) expect(actionFor(status)).toBe("sale");
    for (const status of ["canceled", "Canceled"]) expect(actionFor(status)).toBe("cancel");
    // "cancelled" is not Etsy's spelling, so it waits rather than putting stock back.
    for (const status of ["open", "payment processing", "cancelled", "", "something new"]) expect(actionFor(status)).toBe("none");
    // The status keeps Etsy's own word, trimmed, so the ledger records what Etsy said.
    expect(normalizeReceipt(receipt(1, { status: " Paid " }))!.status).toBe("Paid");
  });

  it("returns null for a receipt it can't use", () => {
    expect(normalizeReceipt(null)).toBeNull();
    expect(normalizeReceipt("paid")).toBeNull();
    expect(normalizeReceipt(receipt(1, { receipt_id: null }))).toBeNull();
    expect(normalizeReceipt(receipt(1, { create_timestamp: null, created_timestamp: null }))).toBeNull();
    expect(normalizeReceipt(receipt(1, { update_timestamp: null, updated_timestamp: null }))).toBeNull();
    // Only the older spelling of each timestamp: still usable.
    expect(normalizeReceipt(receipt(1, { create_timestamp: undefined, update_timestamp: undefined }))).toMatchObject({
      createdAt: new Date("2026-09-17T10:00:00Z"),
      updatedAt: new Date("2026-09-17T10:05:00Z"),
    });
  });

  it("drops a transaction it can't use and reads the rest", () => {
    const order = normalizeReceipt(
      receipt(1, {
        transactions: [
          { listing_id: 9001, product_id: 2001, quantity: 1 },
          transaction("t2", { sku: "  MUG-BLUE  ", quantity: "3" }),
          transaction("t3", { sku: null, product_id: null, quantity: 0 }),
          "not an object",
        ],
      }),
    )!;

    expect(order.lines).toEqual([
      { transactionId: "t2", listingId: "9001", productId: "2001", sku: "MUG-BLUE", quantity: 3, price: "15.00" },
      { transactionId: "t3", listingId: "9001", productId: "", sku: "", quantity: 0, price: null },
    ]);
  });
});

describe("normalizeReceipt money", () => {
  it("reads the receipt grandtotal as the order total", () => {
    const order = normalizeReceipt(receipt(1))!;
    expect(order.totalPrice).toBe("12.34");
    expect(order.currency).toBe("USD");
  });

  it("reads a line price as the extended price, not the unit price", () => {
    const raw = receipt(1, {
      transactions: [transaction("t1", { quantity: 3, price: { amount: 500, divisor: 100, currency_code: "USD" } })],
    });
    // 3 units at 5.00 is 15.00, not 5.00.
    expect(normalizeReceipt(raw)!.lines[0]!.price).toBe("15.00");
  });

  it("leaves the total null when the receipt carries no grandtotal", () => {
    const raw = receipt(1);
    delete (raw as Record<string, unknown>).grandtotal;
    const order = normalizeReceipt(raw)!;
    expect(order.totalPrice).toBeNull();
    expect(order.currency).toBeNull();
  });

  it("leaves the total null rather than zero when the money object is malformed", () => {
    const order = normalizeReceipt(receipt(1, { grandtotal: { amount: 1234, divisor: 0, currency_code: "USD" } }))!;
    expect(order.totalPrice).toBeNull();
  });

  it("leaves a line price null when the transaction carries none", () => {
    const raw = receipt(1, { transactions: [transaction("t1", { price: undefined })] });
    expect(normalizeReceipt(raw)!.lines[0]!.price).toBeNull();
  });

  it("keeps the order total when a line price is unusable", () => {
    const raw = receipt(1, { transactions: [transaction("t1", { price: "nonsense" })] });
    const order = normalizeReceipt(raw)!;
    expect(order.lines[0]!.price).toBeNull();
    expect(order.totalPrice).toBe("12.34");
  });

  it("keeps a total on a receipt with no lines", () => {
    const order = normalizeReceipt(receipt(1, { transactions: [] }))!;
    expect(order.lines).toEqual([]);
    expect(order.totalPrice).toBe("12.34");
  });

  it("drops a line price denominated differently from the receipt", () => {
    const raw = receipt(1, {
      transactions: [transaction("t1", { price: { amount: 500, divisor: 100, currency_code: "EUR" } })],
    });
    const order = normalizeReceipt(raw)!;
    // The receipt is USD. Storing 5.00 EUR under a USD code would be a wrong number.
    expect(order.currency).toBe("USD");
    expect(order.lines[0]!.price).toBeNull();
  });

  it("drops line prices when the receipt currency itself is unknown", () => {
    const raw = receipt(1);
    delete (raw as Record<string, unknown>).grandtotal;
    const order = normalizeReceipt(raw)!;
    expect(order.currency).toBeNull();
    expect(order.lines[0]!.price).toBeNull();
  });

  it("still drops every buyer field now that money is read", () => {
    const order = normalizeReceipt(receipt(1))!;
    const serialized = JSON.stringify(order);
    for (const field of Object.keys(buyer)) expect(serialized).not.toContain(field);
  });
});

/**
 * A live unshipped receipt, read 2026-12-01 and trimmed to the fields that are
 * not about the buyer. Shop Manager showed this order as "Ship by tomorrow",
 * Dec 2: `expected_ship_date` is 11:59 PM Eastern that day.
 */
const realReceipt = {
  receipt_id: 1000000001,
  status: "Paid",
  is_shipped: false,
  is_paid: true,
  create_timestamp: 1796097909,
  created_timestamp: 1796097909,
  update_timestamp: 1796098153,
  updated_timestamp: 1796098153,
  grandtotal: { amount: 2167, divisor: 100, currency_code: "USD" },
  transactions: [
    {
      transaction_id: 1000000002,
      create_timestamp: 1796097909,
      created_timestamp: 1796097909,
      paid_timestamp: 1796098152,
      shipped_timestamp: null,
      quantity: 1,
      receipt_id: 1000000001,
      is_digital: false,
      listing_id: 1000000003,
      sku: "KL-MNOP-QRST",
      product_id: 10000000001,
      price: { amount: 2895, divisor: 100, currency_code: "USD" },
      min_processing_days: 1,
      max_processing_days: 2,
      expected_ship_date: 1796273940,
    },
  ],
};

describe("normalizeReceipt shipBy", () => {
  const early = seconds("2026-12-03T04:59:00Z");
  const shipByFor = (transactions: unknown) => normalizeReceipt(receipt(1, { transactions }))!.shipBy;

  it("reads the deadline from a real receipt", () => {
    expect(normalizeReceipt(realReceipt)!.shipBy).toEqual(new Date("2026-12-03T04:59:00Z"));
  });

  it("takes the earliest date across transactions", () => {
    expect(shipByFor([
      transaction("a", { expected_ship_date: seconds("2026-12-05T04:59:00Z") }),
      transaction("b", { expected_ship_date: early }),
      transaction("c", { expected_ship_date: seconds("2026-12-04T04:59:00Z") }),
    ])).toEqual(new Date("2026-12-03T04:59:00Z"));
  });

  it("ignores missing, zero and unreadable dates beside a usable one", () => {
    expect(shipByFor([
      transaction("a"),
      transaction("b", { expected_ship_date: 0 }),
      transaction("c", { expected_ship_date: null }),
      transaction("d", { expected_ship_date: "soon" }),
      transaction("e", { expected_ship_date: -5 }),
      transaction("f", { expected_ship_date: {} }),
      transaction("g", { expected_ship_date: early }),
    ])).toEqual(new Date("2026-12-03T04:59:00Z"));
  });

  it("counts a transaction that has no usable ids", () => {
    // The deadline belongs to the receipt, so a line the reader can't key still dates it.
    const order = normalizeReceipt(receipt(1, {
      transactions: [
        { quantity: 1, expected_ship_date: early },
        transaction("b", { expected_ship_date: seconds("2026-12-06T04:59:00Z") }),
      ],
    }))!;
    expect(order.lines).toHaveLength(1);
    expect(order.shipBy).toEqual(new Date("2026-12-03T04:59:00Z"));
  });

  it("is null when no transaction carries a usable date", () => {
    expect(shipByFor([transaction("a"), transaction("b")])).toBeNull();
    expect(shipByFor([transaction("a", { expected_ship_date: 0 }), transaction("b", { expected_ship_date: "" })])).toBeNull();
    expect(shipByFor([])).toBeNull();
    expect(shipByFor(undefined)).toBeNull();
    expect(shipByFor("not a list")).toBeNull();
    expect(shipByFor([null, "x", 7])).toBeNull();
  });

  it("accepts epoch seconds sent as a numeric string, as the receipt timestamps are", () => {
    expect(shipByFor([transaction("a", { expected_ship_date: "1796273940" })])).toEqual(new Date("2026-12-03T04:59:00Z"));
  });

  it("keeps the order when the deadline is unreadable", () => {
    const order = normalizeReceipt(receipt(7, { transactions: [transaction("a", { expected_ship_date: "garbage" })] }))!;
    expect(order.receiptId).toBe("7");
    expect(order.lines).toHaveLength(1);
    expect(order.shipBy).toBeNull();
  });
});

describe("fetchEtsyOrders", () => {
  it("pages receipts changed since the cursor and stops on a short page", async () => {
    const fake = fakeClient([receipt(1), receipt(2, { status: "canceled" }), receipt(3)]);

    const orders = await collect(
      fetchEtsyOrders(fake.client, { shopId: "555001", minLastModified: new Date("2026-09-17T09:59:59.500Z"), pageSize: 2 }),
    );

    expect(orders.map((o) => [o.receiptId, o.action])).toEqual([
      ["1", "sale"],
      ["2", "cancel"],
      ["3", "sale"],
    ]);
    // Whole seconds, floored, so a receipt changed inside the window's first second can't fall outside it.
    expect(fake.get.mock.calls).toEqual([
      ["/shops/555001/receipts", { min_last_modified: seconds("2026-09-17T09:59:59Z"), limit: 2, offset: 0 }],
      ["/shops/555001/receipts", { min_last_modified: seconds("2026-09-17T09:59:59Z"), limit: 2, offset: 2 }],
    ]);
    for (const order of orders) expect(keysOf(order)).toEqual(ORDER_KEYS);
    expect(fake.probe).not.toHaveBeenCalled();
  });

  it("skips a receipt it can't use and keeps reading", async () => {
    const fake = fakeClient([{ status: "paid" }, receipt(2)]);

    const orders = await collect(fetchEtsyOrders(fake.client, { shopId: "555001", minLastModified: new Date("2026-09-17T09:00:00Z") }));

    expect(orders.map((o) => o.receiptId)).toEqual(["2"]);
    expect(fake.get.mock.calls).toEqual([["/shops/555001/receipts", { min_last_modified: seconds("2026-09-17T09:00:00Z"), limit: 100, offset: 0 }]]);
  });

  it("stops with an error carrying no response body when the page cap is reached", async () => {
    // A short timeout so an uncapped loop fails fast instead of hanging the run.
    // Always returns exactly one full page, so an uncapped loop never stops.
    const get = vi.fn(async (path: string, query?: EtsyQuery): Promise<unknown> => {
      if (path !== "/shops/555001/receipts") throw new Error(`unexpected get ${path}`);
      return { results: [receipt(Number(query?.offset ?? 0) + 1)] };
    });
    const client: EtsyClient = { get: get as unknown as EtsyClient["get"], probe: vi.fn() };

    const error = (await collect(
      fetchEtsyOrders(client, { shopId: "555001", minLastModified: new Date("2026-09-17T09:00:00Z"), pageSize: 1 }),
    ).catch((e: unknown) => e)) as Error;

    expect(error.message).toBe("Etsy returned more than 200 changed receipts for shop 555001; stopping without reading the rest.");
    for (const value of Object.values(buyer)) expect(error.message).not.toContain(String(value));
    expect(get).toHaveBeenCalledTimes(200);
  }, 5000);
});

describe("etsyMoneyOf", () => {
  it("reads an Etsy money object into a decimal string and currency", () => {
    expect(etsyMoneyOf({ amount: 1234, divisor: 100, currency_code: "usd" })).toEqual({
      amount: "12.34",
      currency: "USD",
    });
  });

  it("multiplies by a quantity to give the extended price", () => {
    expect(etsyMoneyOf({ amount: 500, divisor: 100, currency_code: "USD" }, 3)).toEqual({
      amount: "15.00",
      currency: "USD",
    });
  });

  it("returns null for a missing or non-object value", () => {
    expect(etsyMoneyOf(undefined)).toBeNull();
    expect(etsyMoneyOf(null)).toBeNull();
    expect(etsyMoneyOf("12.34")).toBeNull();
  });

  it("returns null when the divisor is missing, zero or not a power of ten", () => {
    expect(etsyMoneyOf({ amount: 1234, currency_code: "USD" })).toBeNull();
    expect(etsyMoneyOf({ amount: 1234, divisor: 0, currency_code: "USD" })).toBeNull();
    expect(etsyMoneyOf({ amount: 1234, divisor: 3, currency_code: "USD" })).toBeNull();
  });

  it("returns null when the amount is not a whole number", () => {
    expect(etsyMoneyOf({ amount: "12.34", divisor: 100, currency_code: "USD" })).toBeNull();
    expect(etsyMoneyOf({ amount: Number.NaN, divisor: 100, currency_code: "USD" })).toBeNull();
  });

  it("rejects a fractional amount even when the multiplier makes the product whole", () => {
    // 12.5 * 2 = 25 would pass the downstream integer check and render "0.25".
    // The amount itself is malformed, so the only safe answer is null.
    expect(etsyMoneyOf({ amount: 12.5, divisor: 100, currency_code: "USD" }, 2)).toBeNull();
  });

  it("returns null when the currency code is missing or empty", () => {
    expect(etsyMoneyOf({ amount: 1234, divisor: 100 })).toBeNull();
    expect(etsyMoneyOf({ amount: 1234, divisor: 100, currency_code: "  " })).toBeNull();
  });

  it("returns null for a quantity that is not a positive whole number", () => {
    expect(etsyMoneyOf({ amount: 500, divisor: 100, currency_code: "USD" }, 0)).toBeNull();
    expect(etsyMoneyOf({ amount: 500, divisor: 100, currency_code: "USD" }, 1.5)).toBeNull();
  });
});
