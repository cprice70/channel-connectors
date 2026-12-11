import { describe, expect, it } from "vitest";
import { setAmazonQuantity } from "./write.js";

type Call = { method: string; url: URL; headers: Record<string, string>; body: unknown };

function fakeFetch(responses: (() => Response)[]): typeof fetch & { calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...responses];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const next = queue.shift();
    if (!next) throw new Error("unexpected request");
    return next();
  }) as typeof fetch & { calls: Call[] };
  fn.calls = calls;
  return fn;
}

const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const summaries = json(200, { sku: "AB/1", summaries: [{ marketplaceId: "ATVPDKIKX0DER", productType: "LUGGAGE" }] });
const accepted = json(200, { sku: "AB/1", status: "ACCEPTED", submissionId: "s1", issues: [] });

const base = { accessToken: "tok", sellerId: "A2SELLER", sku: "AB/1" };

describe("setAmazonQuantity", () => {
  it("reads productType then patches fulfillment_availability", async () => {
    const fetch = fakeFetch([summaries, accepted]);
    const result = await setAmazonQuantity({ ...base, quantity: 3, fetch });

    expect(result).toEqual({ ok: true });
    const [get, patch] = fetch.calls;
    expect(get!.method).toBe("GET");
    expect(get!.url.pathname).toBe("/listings/2021-08-01/items/A2SELLER/AB%2F1");
    expect(get!.url.searchParams.get("marketplaceIds")).toBe("ATVPDKIKX0DER");
    expect(get!.url.searchParams.get("includedData")).toBe("summaries,attributes");
    expect(patch!.method).toBe("PATCH");
    expect(patch!.url.pathname).toBe("/listings/2021-08-01/items/A2SELLER/AB%2F1");
    expect(patch!.url.searchParams.get("marketplaceIds")).toBe("ATVPDKIKX0DER");
    expect(patch!.headers["x-amz-access-token"]).toBe("tok");
    expect(patch!.body).toEqual({
      productType: "LUGGAGE",
      patches: [
        { op: "replace", path: "/attributes/fulfillment_availability", value: [{ fulfillment_channel_code: "DEFAULT", quantity: 3 }] },
      ],
    });
  });

  it("keeps the offer's handling time and restock date", async () => {
    const withAttributes = json(200, {
      sku: "AB/1",
      summaries: [{ marketplaceId: "ATVPDKIKX0DER", productType: "LUGGAGE" }],
      attributes: { fulfillment_availability: [{ fulfillment_channel_code: "DEFAULT", quantity: 9, lead_time_to_ship_max_days: 5, restock_date: "2026-12-01" }] },
    });
    const fetch = fakeFetch([withAttributes, accepted]);
    await setAmazonQuantity({ ...base, quantity: 2, fetch });
    const body = fetch.calls[1]!.body as { patches: { value: unknown[] }[] };
    expect(body.patches[0]!.value).toEqual([{ fulfillment_channel_code: "DEFAULT", quantity: 2, lead_time_to_ship_max_days: 5, restock_date: "2026-12-01" }]);
  });

  it("refuses an offer Amazon fulfills, without patching it", async () => {
    const fba = json(200, {
      sku: "AB/1",
      summaries: [{ marketplaceId: "ATVPDKIKX0DER", productType: "LUGGAGE" }],
      attributes: { fulfillment_availability: [{ fulfillment_channel_code: "AMAZON_NA" }] },
    });
    const fetch = fakeFetch([fba]);
    const result = await setAmazonQuantity({ ...base, quantity: 2, fetch });
    expect(result).toEqual({ ok: false, kind: "rejected", message: "Amazon fulfills SKU AB/1 (AMAZON_NA); its quantity can't be set by the seller." });
    expect(fetch.calls).toHaveLength(1);
  });

  it("sends quantity 0", async () => {
    const fetch = fakeFetch([summaries, accepted]);
    await setAmazonQuantity({ ...base, quantity: 0, fetch });
    const body = fetch.calls[1]!.body as { patches: { value: { quantity: number }[] }[] };
    expect(body.patches[0]!.value[0]!.quantity).toBe(0);
  });

  it("INVALID or ERROR issues are rejected", async () => {
    const fetch = fakeFetch([summaries, json(200, { status: "INVALID", issues: [{ severity: "ERROR", message: "bad" }] })]);
    expect(await setAmazonQuantity({ ...base, quantity: 1, fetch })).toEqual({ ok: false, kind: "rejected", message: "bad" });
  });

  it("an ACCEPTED answer carrying an ERROR issue is rejected", async () => {
    const fetch = fakeFetch([summaries, json(200, { status: "ACCEPTED", issues: [{ severity: "ERROR", message: "nope" }] })]);
    expect(await setAmazonQuantity({ ...base, quantity: 1, fetch })).toEqual({ ok: false, kind: "rejected", message: "nope" });
  });

  it("missing listing is rejected", async () => {
    const notFound = await setAmazonQuantity({ ...base, quantity: 1, fetch: fakeFetch([json(404, { errors: [{ code: "NOT_FOUND", message: "Not found" }] })]) });
    expect(notFound).toMatchObject({ ok: false, kind: "rejected" });
    expect((notFound as { message: string }).message).toContain("AB/1");

    const noSummary = await setAmazonQuantity({ ...base, quantity: 1, fetch: fakeFetch([json(200, { sku: "AB/1", summaries: [] })]) });
    expect(noSummary).toMatchObject({ ok: false, kind: "rejected" });
    expect((noSummary as { message: string }).message).toContain("AB/1");
  });

  it("maps statuses", async () => {
    const err = (status: number) => json(status, { errors: [{ message: `status ${status}` }] });
    expect(await setAmazonQuantity({ ...base, quantity: 1, fetch: fakeFetch([err(401)]) })).toMatchObject({ ok: false, kind: "auth" });
    expect(await setAmazonQuantity({ ...base, quantity: 1, fetch: fakeFetch([err(403)]) })).toMatchObject({ ok: false, kind: "auth" });
    expect(await setAmazonQuantity({ ...base, quantity: 1, fetch: fakeFetch([err(429)]) })).toMatchObject({ ok: false, kind: "retryable" });
    expect(await setAmazonQuantity({ ...base, quantity: 1, fetch: fakeFetch([summaries, err(503)]) })).toMatchObject({ ok: false, kind: "retryable" });
    expect(await setAmazonQuantity({ ...base, quantity: 1, fetch: fakeFetch([summaries, err(400)]) })).toEqual({ ok: false, kind: "rejected", message: "status 400" });
    const throwing = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await setAmazonQuantity({ ...base, quantity: 1, fetch: throwing })).toMatchObject({ ok: false, kind: "retryable" });
  });
});
