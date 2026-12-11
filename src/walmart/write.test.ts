import { describe, expect, it } from "vitest";
import { WALMART_HOSTS } from "./constants.js";
import { setWalmartQuantity } from "./write.js";

type Call = { method: string; url: string; headers: Record<string, string>; body: unknown };

function fakeFetch(response: () => Response): typeof fetch & { calls: Call[] } {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return response();
  }) as typeof fetch & { calls: Call[] };
  fn.calls = calls;
  return fn;
}

const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = json(200, { sku: "AB/1", quantity: { unit: "EACH", amount: 4 } });

describe("setWalmartQuantity", () => {
  it("puts inventory for the sku", async () => {
    const fetch = fakeFetch(ok);
    const result = await setWalmartQuantity({ accessToken: "tok", sku: "AB/1", quantity: 4, fetch, correlationId: () => "corr-1" });

    expect(result).toEqual({ ok: true });
    const [call] = fetch.calls;
    expect(call!.method).toBe("PUT");
    expect(call!.url).toBe(`${WALMART_HOSTS.production}/v3/inventory?sku=AB%2F1`);
    expect(call!.body).toEqual({ sku: "AB/1", quantity: { unit: "EACH", amount: 4 } });
    expect(call!.headers["WM_SEC.ACCESS_TOKEN"]).toBe("tok");
    expect(call!.headers["WM_SVC.NAME"]).toBe("Walmart Marketplace");
    expect(call!.headers["WM_QOS.CORRELATION_ID"]).toBe("corr-1");
  });

  it("sends 0", async () => {
    const fetch = fakeFetch(ok);
    await setWalmartQuantity({ accessToken: "tok", sku: "AB/1", quantity: 0, fetch });
    expect((fetch.calls[0]!.body as { quantity: { amount: number } }).quantity.amount).toBe(0);
  });

  it("uses Walmart's error detail", async () => {
    const fetch = fakeFetch(json(400, { errors: [{ description: "Item not found" }] }));
    expect(await setWalmartQuantity({ accessToken: "tok", sku: "AB/1", quantity: 1, fetch })).toEqual({
      ok: false,
      kind: "rejected",
      message: "Item not found",
    });
  });

  it("maps statuses", async () => {
    const run = (status: number) => setWalmartQuantity({ accessToken: "tok", sku: "S", quantity: 1, fetch: fakeFetch(json(status, {})) });
    expect(await run(401)).toMatchObject({ ok: false, kind: "auth" });
    expect(await run(403)).toMatchObject({ ok: false, kind: "auth" });
    expect(await run(429)).toMatchObject({ ok: false, kind: "retryable" });
    expect(await run(503)).toMatchObject({ ok: false, kind: "retryable" });
    expect(await run(400)).toMatchObject({ ok: false, kind: "rejected" });
    const throwing = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await setWalmartQuantity({ accessToken: "tok", sku: "S", quantity: 1, fetch: throwing })).toMatchObject({ ok: false, kind: "retryable" });
  });
});
