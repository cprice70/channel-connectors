import { describe, expect, it } from "vitest";
import { ETSY_API_BASE } from "./constants.js";
import { ETSY_EXPIRED_MESSAGE, ETSY_SHARED_QUANTITY_MESSAGE, ETSY_SOLD_OUT_MESSAGE, setEtsyQuantities } from "./write.js";

type Call = { method: string; url: string; headers: Record<string, string>; body: unknown };

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function fakeFetch(responses: (() => Response)[]): typeof fetch & { calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...responses];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      body: init?.body === undefined ? undefined : init.body instanceof URLSearchParams ? init.body.toString() : tryJson(String(init.body)),
    });
    const next = queue.shift();
    if (!next) throw new Error("unexpected request");
    return next();
  }) as typeof fetch & { calls: Call[] };
  fn.calls = calls;
  return fn;
}

const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function product(id: number, sku: string, value: string, quantity: number, extra: Record<string, unknown> = {}) {
  return {
    product_id: id,
    sku,
    is_deleted: false,
    property_values: [{ property_id: 513, property_name: "Color", scale_id: null, value_ids: [id * 10], values: [value] }],
    offerings: [{ offering_id: id * 100, price: { amount: 1250, divisor: 100, currency_code: "USD" }, quantity, is_enabled: true, is_deleted: false }],
    ...extra,
  };
}

function inventory(overrides: Record<string, unknown> = {}) {
  return {
    products: [product(1, "RED-1", "Red", 4), product(2, "BLU-1", "Blue", 9)],
    price_on_property: [513],
    quantity_on_property: [513],
    sku_on_property: [513],
    ...overrides,
  };
}

const base = { accessToken: "tok", keystring: "key", sharedSecret: "secret", listingId: "777", shopId: "12345" };
const NOW = new Date("2026-11-20T12:00:00Z");
const FUTURE = Math.floor(NOW.getTime() / 1000) + 86_400;
const PAST = Math.floor(NOW.getTime() / 1000) - 60;
const listing = (state: string, ending = FUTURE) => json(200, { listing_id: 777, state, ending_timestamp: ending });
const calls = (fetch: { calls: Call[] }) => fetch.calls.map((c) => `${c.method} ${c.url.replace(ETSY_API_BASE, "")}`);
const ok = json(200, {});

describe("setEtsyQuantities", () => {
  it("writes the full inventory back with only mapped quantities changed", async () => {
    const fetch = fakeFetch([json(200, inventory()), listing("active"), ok]);
    const result = await setEtsyQuantities({ ...base, quantities: { "1": 7 }, fetch });

    expect(result).toEqual({ ok: true, listingState: "active" });
    const [get, , put] = fetch.calls;
    expect(get!.method).toBe("GET");
    expect(get!.url).toBe(`${ETSY_API_BASE}/listings/777/inventory`);
    expect(put!.method).toBe("PUT");
    expect(put!.url).toBe(`${ETSY_API_BASE}/listings/777/inventory`);
    expect(put!.headers["x-api-key"]).toBe("key:secret");
    expect(put!.headers.authorization).toBe("Bearer tok");
    expect(put!.body).toEqual({
      products: [
        {
          sku: "RED-1",
          property_values: [{ property_id: 513, property_name: "Color", scale_id: null, value_ids: [10], values: ["Red"] }],
          offerings: [{ price: 12.5, quantity: 7, is_enabled: true }],
        },
        {
          sku: "BLU-1",
          property_values: [{ property_id: 513, property_name: "Color", scale_id: null, value_ids: [20], values: ["Blue"] }],
          offerings: [{ price: 12.5, quantity: 9, is_enabled: true }],
        },
      ],
      price_on_property: [513],
      quantity_on_property: [513],
      sku_on_property: [513],
    });
  });

  it("keeps readiness states when the listing uses them", async () => {
    const withReadiness = inventory({
      products: [
        {
          ...product(1, "RED-1", "Red", 4),
          offerings: [{ offering_id: 100, price: { amount: 500, divisor: 100 }, quantity: 4, is_enabled: true, readiness_state_id: 55 }],
        },
      ],
      readiness_state_on_property: [],
    });
    const fetch = fakeFetch([json(200, withReadiness), listing("active"), ok]);
    await setEtsyQuantities({ ...base, quantities: { "1": 2 }, fetch });
    const body = fetch.calls[2]!.body as { products: { offerings: unknown[] }[]; readiness_state_on_property: unknown };
    expect(body.products[0]!.offerings[0]).toEqual({ price: 5, quantity: 2, is_enabled: true, readiness_state_id: 55 });
    expect(body.readiness_state_on_property).toEqual([]);
  });

  it("drops deleted products and offerings from the write", async () => {
    const deleted = inventory({
      products: [
        product(1, "RED-1", "Red", 4, {
          offerings: [
            { offering_id: 100, price: { amount: 1250, divisor: 100 }, quantity: 4, is_enabled: true, is_deleted: false },
            { offering_id: 101, price: { amount: 1250, divisor: 100 }, quantity: 1, is_enabled: true, is_deleted: true },
          ],
        }),
        product(2, "BLU-1", "Blue", 9, { is_deleted: true }),
      ],
    });
    const fetch = fakeFetch([json(200, deleted), listing("active"), ok]);
    await setEtsyQuantities({ ...base, quantities: { "1": 3 }, fetch });
    const body = fetch.calls[2]!.body as { products: { sku: string; offerings: unknown[] }[] };
    expect(body.products.map((p) => p.sku)).toEqual(["RED-1"]);
    expect(body.products[0]!.offerings).toHaveLength(1);
  });

  it("refuses different targets when Etsy shares one quantity, without writing", async () => {
    const fetch = fakeFetch([json(200, inventory({ quantity_on_property: [] }))]);
    expect(await setEtsyQuantities({ ...base, quantities: { "1": 2, "2": 3 }, fetch })).toEqual({
      ok: false,
      kind: "rejected",
      message: ETSY_SHARED_QUANTITY_MESSAGE,
    });
    expect(fetch.calls).toHaveLength(1);
  });

  it("sets every offering when Etsy shares one quantity and there is one target", async () => {
    const fetch = fakeFetch([json(200, inventory({ quantity_on_property: [] })), listing("active"), ok]);
    expect(await setEtsyQuantities({ ...base, quantities: { "1": 2 }, fetch })).toEqual({ ok: true, listingState: "active" });
    const body = fetch.calls[2]!.body as { products: { offerings: { quantity: number }[] }[] };
    expect(body.products.map((p) => p.offerings[0]!.quantity)).toEqual([2, 2]);
  });

  it("sends 0", async () => {
    const fetch = fakeFetch([json(200, inventory()), listing("active"), ok]);
    await setEtsyQuantities({ ...base, quantities: { "1": 0 }, fetch });
    const body = fetch.calls[2]!.body as { products: { offerings: { quantity: number }[] }[] };
    expect(body.products[0]!.offerings[0]!.quantity).toBe(0);
  });

  it("refuses an unknown product id", async () => {
    const fetch = fakeFetch([json(200, inventory())]);
    const result = await setEtsyQuantities({ ...base, quantities: { "99": 1 }, fetch });
    expect(result).toMatchObject({ ok: false, kind: "rejected" });
    expect((result as { message: string }).message).toContain("99");
  });

  it("maps statuses on the read and on the write", async () => {
    const err = (status: number) => json(status, { error: `status ${status}` });
    const read = (status: number) => setEtsyQuantities({ ...base, quantities: { "1": 1 }, fetch: fakeFetch([err(status)]) });
    const write = (status: number) => setEtsyQuantities({ ...base, quantities: { "1": 1 }, fetch: fakeFetch([json(200, inventory()), listing("active"), err(status)]) });
    expect(await read(401)).toMatchObject({ ok: false, kind: "auth" });
    expect(await read(429)).toMatchObject({ ok: false, kind: "retryable" });
    expect(await read(404)).toEqual({ ok: true, listingState: "gone" });
    expect(await write(403)).toMatchObject({ ok: false, kind: "auth" });
    expect(await write(500)).toMatchObject({ ok: false, kind: "retryable" });
    expect(await write(400)).toEqual({ ok: false, kind: "rejected", message: "status 400" });
    const throwing = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await setEtsyQuantities({ ...base, quantities: { "1": 1 }, fetch: throwing })).toMatchObject({ ok: false, kind: "retryable" });
  });

  describe("taking a listing off sale", () => {
    it("deactivates a listing when every offering would be 0", async () => {
      const fetch = fakeFetch([json(200, inventory({ products: [product(1, "RED-1", "Red", 2), product(2, "BLU-1", "Blue", 1)] })), listing("active"), ok]);
      const result = await setEtsyQuantities({ ...base, quantities: { "1": 0, "2": 0 }, fetch, now: () => NOW });

      expect(result).toEqual({ ok: true, listingState: "deactivated" });
      expect(calls(fetch)).toEqual(["GET /listings/777/inventory", "GET /listings/777", "PATCH /shops/12345/listings/777"]);
      const patch = fetch.calls[2]!;
      expect(patch.headers["content-type"]).toBe("application/x-www-form-urlencoded");
      expect(patch.headers["x-api-key"]).toBe("key:secret");
      expect(patch.headers.authorization).toBe("Bearer tok");
      expect(patch.body).toBe("state=inactive");
    });

    it("deactivates a shared-quantity listing planned 0", async () => {
      const fetch = fakeFetch([json(200, inventory({ quantity_on_property: [] })), listing("active"), ok]);
      expect(await setEtsyQuantities({ ...base, quantities: { "1": 0 }, fetch, now: () => NOW })).toEqual({ ok: true, listingState: "deactivated" });
      expect(calls(fetch)).toEqual(["GET /listings/777/inventory", "GET /listings/777", "PATCH /shops/12345/listings/777"]);
    });

    it("keeps a listing on sale when a variation the caller didn't send still has stock", async () => {
      const fetch = fakeFetch([json(200, inventory({ products: [product(1, "RED-1", "Red", 2), product(2, "BLU-1", "Blue", 3)] })), listing("active"), ok]);
      expect(await setEtsyQuantities({ ...base, quantities: { "1": 0 }, fetch, now: () => NOW })).toEqual({ ok: true, listingState: "active" });
      expect(calls(fetch)).toEqual(["GET /listings/777/inventory", "GET /listings/777", "PUT /listings/777/inventory"]);
      const body = fetch.calls[2]!.body as { products: { offerings: { quantity: number }[] }[] };
      expect(body.products.map((p) => p.offerings[0]!.quantity)).toEqual([0, 3]);
    });

    it("writes nothing to a listing that is already off sale", async () => {
      for (const state of ["inactive", "sold_out", "expired"]) {
        const fetch = fakeFetch([json(200, inventory({ quantity_on_property: [] })), listing(state)]);
        expect(await setEtsyQuantities({ ...base, quantities: { "1": 0 }, fetch, now: () => NOW })).toEqual({ ok: true, listingState: "inactive" });
        expect(calls(fetch)).toEqual(["GET /listings/777/inventory", "GET /listings/777"]);
      }
    });

    it("answers gone when Etsy no longer has the listing", async () => {
      const missing = json(404, { error: "Listing not found" });
      const atInventory = fakeFetch([missing]);
      expect(await setEtsyQuantities({ ...base, quantities: { "1": 0 }, fetch: atInventory })).toEqual({ ok: true, listingState: "gone" });
      const atListing = fakeFetch([json(200, inventory({ quantity_on_property: [] })), missing]);
      expect(await setEtsyQuantities({ ...base, quantities: { "1": 0 }, fetch: atListing, now: () => NOW })).toEqual({ ok: true, listingState: "gone" });
    });

    it("maps a failed listing read or state change like the other calls", async () => {
      const allZero = () => json(200, inventory({ quantity_on_property: [] }));
      const readFails = fakeFetch([allZero(), json(500, { error: "boom" })]);
      expect(await setEtsyQuantities({ ...base, quantities: { "1": 0 }, fetch: readFails, now: () => NOW })).toMatchObject({ ok: false, kind: "retryable" });
      const patchFails = fakeFetch([allZero(), listing("active"), json(403, { error: "no" })]);
      expect(await setEtsyQuantities({ ...base, quantities: { "1": 0 }, fetch: patchFails, now: () => NOW })).toMatchObject({ ok: false, kind: "auth" });
    });
  });

  describe("putting a listing back on sale", () => {
    const shared = () => json(200, inventory({ quantity_on_property: [] }));
    const restock = (fetch: typeof globalThis.fetch) => setEtsyQuantities({ ...base, quantities: { "1": 3 }, reactivate: true, fetch, now: () => NOW });

    it("reactivates an inactive listing that hasn't expired", async () => {
      const fetch = fakeFetch([shared(), listing("inactive"), ok, ok]);
      expect(await restock(fetch)).toEqual({ ok: true, listingState: "reactivated" });
      expect(calls(fetch)).toEqual(["GET /listings/777/inventory", "GET /listings/777", "PUT /listings/777/inventory", "PATCH /shops/12345/listings/777"]);
      const body = fetch.calls[2]!.body as { products: { offerings: { quantity: number }[] }[] };
      expect(body.products.map((p) => p.offerings[0]!.quantity)).toEqual([3, 3]);
      expect(fetch.calls[3]!.body).toBe("state=active");
    });

    it("refuses to reactivate an expired listing", async () => {
      for (const answer of [listing("inactive", PAST), listing("expired")]) {
        const fetch = fakeFetch([shared(), answer]);
        expect(await restock(fetch)).toEqual({ ok: false, kind: "rejected", message: ETSY_EXPIRED_MESSAGE });
        expect(calls(fetch)).toEqual(["GET /listings/777/inventory", "GET /listings/777"]);
      }
    });

    it("sends normally when the listing is already back on sale", async () => {
      const fetch = fakeFetch([shared(), listing("active"), ok]);
      expect(await restock(fetch)).toEqual({ ok: true, listingState: "active" });
      expect(calls(fetch)).toEqual(["GET /listings/777/inventory", "GET /listings/777", "PUT /listings/777/inventory"]);
    });

    it("leaves a listing the owner took off sale inactive when reactivation isn't allowed", async () => {
      const fetch = fakeFetch([shared(), listing("inactive"), ok]);
      expect(await setEtsyQuantities({ ...base, quantities: { "1": 3 }, fetch, now: () => NOW })).toEqual({ ok: true, listingState: "active" });
      expect(calls(fetch)).toEqual(["GET /listings/777/inventory", "GET /listings/777", "PUT /listings/777/inventory"]);
    });

    it("activates first when Etsy won't take quantities on an inactive listing", async () => {
      const refused = json(400, { error: "Cannot update inventory of an inactive listing" });
      const fetch = fakeFetch([shared(), listing("inactive"), refused, ok, ok]);
      expect(await restock(fetch)).toEqual({ ok: true, listingState: "reactivated" });
      expect(calls(fetch)).toEqual([
        "GET /listings/777/inventory",
        "GET /listings/777",
        "PUT /listings/777/inventory",
        "PATCH /shops/12345/listings/777",
        "PUT /listings/777/inventory",
      ]);

      const stillRefused = fakeFetch([shared(), listing("inactive"), refused, ok, json(400, { error: "still no" })]);
      expect(await restock(stillRefused)).toEqual({ ok: false, kind: "rejected", message: "still no" });
    });

    it("answers the activation's failure when the quantities were set but activation failed", async () => {
      const fetch = fakeFetch([shared(), listing("inactive"), ok, json(500, { error: "boom" })]);
      expect(await restock(fetch)).toMatchObject({ ok: false, kind: "retryable" });
    });

    it("answers gone when the listing disappeared before reactivation", async () => {
      const fetch = fakeFetch([shared(), json(404, { error: "gone" })]);
      expect(await restock(fetch)).toEqual({ ok: true, listingState: "gone" });
    });
  });

  describe("restocking a sold-out listing", () => {
    const shared = () => json(200, inventory({ quantity_on_property: [] }));
    const RENEW_CALLS = [
      "GET /listings/777/inventory",
      "GET /listings/777",
      "PUT /listings/777/inventory",
      "PATCH /shops/12345/listings/777",
      "PUT /listings/777/inventory",
    ];

    it("renews a sold-out listing, because quantities alone don't put it back on sale", async () => {
      for (const reactivate of [false, true]) {
        const fetch = fakeFetch([shared(), listing("sold_out"), ok, ok, ok]);
        expect(await setEtsyQuantities({ ...base, quantities: { "1": 3 }, reactivate, fetch, now: () => NOW })).toEqual({ ok: true, listingState: "renewed" });
        expect(calls(fetch)).toEqual(RENEW_CALLS);
        expect(fetch.calls[3]!.body).toBe("state=active");
      }
    });

    it("sets the quantities again after renewing, in case Etsy reset them", async () => {
      const fetch = fakeFetch([json(200, inventory()), listing("sold_out"), ok, ok, ok]);
      await setEtsyQuantities({ ...base, quantities: { "1": 7, "2": 0 }, fetch, now: () => NOW });
      const last = fetch.calls[4]!.body as { products: { offerings: { quantity: number }[] }[] };
      expect(last.products.map((p) => p.offerings[0]!.quantity)).toEqual([7, 0]);
      expect(fetch.calls[2]!.body).toEqual(fetch.calls[4]!.body);
    });

    it("answers the failure when renewing or the write after it fails", async () => {
      const renewFails = fakeFetch([shared(), listing("sold_out"), ok, json(400, { error: "no" })]);
      expect(await setEtsyQuantities({ ...base, quantities: { "1": 3 }, fetch: renewFails, now: () => NOW })).toEqual({ ok: false, kind: "rejected", message: "no" });
      const writeFails = fakeFetch([shared(), listing("sold_out"), ok, ok, json(500, { error: "boom" })]);
      expect(await setEtsyQuantities({ ...base, quantities: { "1": 3 }, fetch: writeFails, now: () => NOW })).toMatchObject({ ok: false, kind: "retryable" });
    });

    it("doesn't renew when the first write is refused", async () => {
      const fetch = fakeFetch([shared(), listing("sold_out"), json(400, { error: "bad" })]);
      expect(await setEtsyQuantities({ ...base, quantities: { "1": 3 }, fetch, now: () => NOW })).toEqual({ ok: false, kind: "rejected", message: "bad" });
      expect(calls(fetch)).toHaveLength(3);
    });

    describe("with renewal turned off", () => {
      const READS = ["GET /listings/777/inventory", "GET /listings/777"];

      it("refuses a sold-out listing with stock, writing nothing", async () => {
        const fetch = fakeFetch([shared(), listing("sold_out")]);
        const result = await setEtsyQuantities({ ...base, renewSoldOut: false, quantities: { "1": 3 }, fetch, now: () => NOW });
        expect(result).toEqual({ ok: false, kind: "rejected", message: ETSY_SOLD_OUT_MESSAGE });
        expect(calls(fetch)).toEqual(READS);
      });

      it("refuses the same way when reactivation is allowed", async () => {
        const fetch = fakeFetch([shared(), listing("sold_out")]);
        const result = await setEtsyQuantities({ ...base, renewSoldOut: false, reactivate: true, quantities: { "1": 3 }, fetch, now: () => NOW });
        expect(result).toEqual({ ok: false, kind: "rejected", message: ETSY_SOLD_OUT_MESSAGE });
        expect(calls(fetch)).toEqual(READS);
      });

      it("leaves an all-zero send to a sold-out listing alone", async () => {
        const fetch = fakeFetch([shared(), listing("sold_out")]);
        expect(await setEtsyQuantities({ ...base, renewSoldOut: false, quantities: { "1": 0 }, fetch, now: () => NOW })).toEqual({ ok: true, listingState: "inactive" });
        expect(calls(fetch)).toEqual(READS);
      });

      it("still writes to a listing that is on sale", async () => {
        const fetch = fakeFetch([shared(), listing("active"), ok]);
        expect(await setEtsyQuantities({ ...base, renewSoldOut: false, quantities: { "1": 3 }, fetch, now: () => NOW })).toEqual({ ok: true, listingState: "active" });
      });

      it("names both ways out and Retry in its message", () => {
        expect(ETSY_SOLD_OUT_MESSAGE).toBe("This Etsy listing is sold out. Renew it in Etsy ($0.20), or turn on automatic renewal, then press Retry.");
      });
    });

    it("renews when renewal is turned on explicitly", async () => {
      const fetch = fakeFetch([shared(), listing("sold_out"), ok, ok, ok]);
      expect(await setEtsyQuantities({ ...base, renewSoldOut: true, quantities: { "1": 3 }, fetch, now: () => NOW })).toEqual({ ok: true, listingState: "renewed" });
    });
  });

  describe("review fixes", () => {
    it("deactivates when every enabled offering would be 0, whatever a hidden variation stores", async () => {
      const hidden = product(2, "BLU-1", "Blue", 5, {
        offerings: [{ offering_id: 200, price: { amount: 1250, divisor: 100 }, quantity: 5, is_enabled: false, is_deleted: false }],
      });
      const fetch = fakeFetch([json(200, inventory({ products: [product(1, "RED-1", "Red", 2), hidden] })), listing("active"), ok]);
      expect(await setEtsyQuantities({ ...base, quantities: { "1": 0 }, fetch, now: () => NOW })).toEqual({ ok: true, listingState: "deactivated" });
      expect(calls(fetch)).toEqual(["GET /listings/777/inventory", "GET /listings/777", "PATCH /shops/12345/listings/777"]);
    });

    it("takes the listing back off sale when the activate-first fallback can't set quantities", async () => {
      const refused = json(400, { error: "no" });
      const fetch = fakeFetch([json(200, inventory({ quantity_on_property: [] })), listing("inactive"), refused, ok, json(400, { error: "still no" }), ok]);
      const result = await setEtsyQuantities({ ...base, quantities: { "1": 3 }, reactivate: true, fetch, now: () => NOW });
      expect(result).toEqual({ ok: false, kind: "rejected", message: "still no" });
      expect(calls(fetch)).toEqual([
        "GET /listings/777/inventory",
        "GET /listings/777",
        "PUT /listings/777/inventory",
        "PATCH /shops/12345/listings/777",
        "PUT /listings/777/inventory",
        "PATCH /shops/12345/listings/777",
      ]);
      expect(fetch.calls[5]!.body).toBe("state=inactive");
    });
  });
});
