import { describe, expect, it, vi } from "vitest";
import { EtsyApiError, type EtsyClient, type EtsyQuery } from "./client.js";
import { EtsyAuthError } from "./oauth.js";
import { verifyEtsyConnection } from "./verify.js";

type Route = () => unknown;

function fakeClient(routes: { shop?: Route; listings?: Route; receipts?: Route } = {}) {
  const shop = routes.shop ?? (() => ({ shop_id: 555001, shop_name: "AcmeGoods", user_id: 12345678 }));
  const listings = routes.listings ?? (() => ({ count: 7, results: [] }));
  const receipts = routes.receipts ?? (() => undefined);
  const get = vi.fn(async (path: string, _query?: EtsyQuery): Promise<unknown> => {
    if (path === "/shops/555001") return shop();
    if (path === "/shops/555001/listings") return listings();
    throw new Error(`unexpected get ${path}`);
  });
  const probe = vi.fn(async (path: string, _query?: EtsyQuery): Promise<void> => {
    if (path !== "/shops/555001/receipts") throw new Error(`unexpected probe ${path}`);
    receipts();
  });
  const client: EtsyClient = { get: get as unknown as EtsyClient["get"], probe };
  return { get, probe, client };
}

const fails = (error: unknown) => () => {
  throw error;
};

const base = { getAccessToken: async () => "12345678.token", shopId: "555001", userId: "12345678" };

describe("verifyEtsyConnection", () => {
  it("passes every check", async () => {
    const fake = fakeClient();
    const result = await verifyEtsyConnection({ ...base, client: fake.client });
    expect(result).toEqual({
      ok: true,
      failure: null,
      shopName: "AcmeGoods",
      listingCount: 7,
      checks: [
        { name: "credentials", ok: true, message: "Etsy accepted this connection's access" },
        { name: "shop", ok: true, message: "Shop AcmeGoods is readable" },
        { name: "listings", ok: true, message: "Found 7 active listings" },
        { name: "orders", ok: true, message: "Orders are readable" },
      ],
    });
    expect(fake.get).toHaveBeenCalledWith("/shops/555001/listings", { state: "active", limit: 1 });
    expect(fake.probe).toHaveBeenCalledWith("/shops/555001/receipts", { limit: 1 });
  });

  it("stops at revoked access without calling Etsy's API", async () => {
    const fake = fakeClient();
    const getAccessToken = async () => {
      throw new EtsyAuthError("invalid_grant", "Etsy access was revoked or expired. Reconnect the shop.");
    };
    const result = await verifyEtsyConnection({ ...base, client: fake.client, getAccessToken });
    expect(result).toMatchObject({ ok: false, failure: "definite", checks: [{ name: "credentials", ok: false, message: /Reconnect/ }] });
    expect(result.checks).toHaveLength(1);
    expect(fake.get).not.toHaveBeenCalled();
  });

  it("fails the shop check when the shop belongs to another Etsy user", async () => {
    const fake = fakeClient({ shop: () => ({ shop_id: 555001, shop_name: "AcmeGoods", user_id: 99 }) });
    const result = await verifyEtsyConnection({ ...base, client: fake.client });
    expect(result).toMatchObject({ ok: false, failure: "definite" });
    expect(result.checks.at(-1)).toMatchObject({ name: "shop", ok: false, message: /different Etsy account/ });
  });

  it("treats a 403 on orders as definite", async () => {
    const result = await verifyEtsyConnection({ ...base, client: fakeClient({ receipts: fails(new EtsyApiError(403, "Insufficient scope")) }).client });
    expect(result).toMatchObject({ ok: false, failure: "definite" });
    expect(result.checks.at(-1)).toMatchObject({ name: "orders", ok: false, message: /orders \(403\)/ });
  });

  it("treats rate limits, server errors and network failures as temporary", async () => {
    const limited = await verifyEtsyConnection({ ...base, client: fakeClient({ listings: fails(new EtsyApiError(429, "Too many")) }).client });
    expect(limited).toMatchObject({ failure: "temporary" });
    expect(limited.checks.at(-1)!.message).toMatch(/will retry/);

    const down = await verifyEtsyConnection({ ...base, client: fakeClient({ shop: fails(new EtsyApiError(503, "Unavailable")) }).client });
    expect(down).toMatchObject({ failure: "temporary" });

    const offline = await verifyEtsyConnection({ ...base, client: fakeClient({ shop: fails(new TypeError("fetch failed")) }).client });
    expect(offline).toMatchObject({ failure: "temporary" });
    expect(offline.checks.at(-1)!.message).toBe("Etsy didn't respond; will retry.");
  });

  it("treats an unknown error as temporary and never leaks its raw message", async () => {
    const getAccessToken = async () => {
      throw new Error("db exploded: password=hunter2");
    };
    const result = await verifyEtsyConnection({ ...base, client: fakeClient().client, getAccessToken });
    expect(result).toMatchObject({ ok: false, failure: "temporary" });
    const message = result.checks.at(-1)!.message;
    expect(message).not.toContain("db exploded");
    expect(message).not.toContain("hunter2");
    expect(message).toBe("The check couldn't finish; will retry.");
  });
});
