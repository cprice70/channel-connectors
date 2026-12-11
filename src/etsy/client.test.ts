import { describe, expect, it, vi } from "vitest";
import { createEtsyClient, EtsyApiError } from "./client.js";

const base = { keystring: "key", sharedSecret: "secret", getAccessToken: async () => "12345678.token" };
const noSleep = vi.fn(async (_ms: number) => undefined);

function sequence(...responses: Response[]) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => responses.shift()!);
  return fetch;
}

describe("createEtsyClient", () => {
  it("sends the app key, bearer token and query", async () => {
    const fetch = sequence(Response.json({ count: 2, results: [] }));
    const client = createEtsyClient({ ...base, fetch });

    await expect(client.get("/shops/123/listings", { state: "active", limit: 1, offset: undefined })).resolves.toEqual({ count: 2, results: [] });

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.etsy.com/v3/application/shops/123/listings?state=active&limit=1");
    const headers = init!.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("key:secret");
    expect(headers.authorization).toBe("Bearer 12345678.token");
  });

  it("throws Etsy's error with the remaining daily quota, without retrying 4xx", async () => {
    const fetch = sequence(Response.json({ error: "Insufficient scope" }, { status: 403, headers: { "x-remaining-today": "9876" } }));
    const error = await createEtsyClient({ ...base, fetch, sleep: noSleep }).get("/shops/123").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EtsyApiError);
    expect(error).toMatchObject({ status: 403, message: "Insufficient scope", remainingToday: 9876 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("probes without reading the body", async () => {
    const response = Response.json({ results: [{ name: "Buyer Name" }] });
    const json = vi.spyOn(response, "json");
    const text = vi.spyOn(response, "text");
    const client = createEtsyClient({ ...base, fetch: sequence(response) });

    await expect(client.probe("/shops/123/receipts", { limit: 1 })).resolves.toBeUndefined();
    expect(json).not.toHaveBeenCalled();
    expect(text).not.toHaveBeenCalled();
  });
});

describe("createEtsyClient retries", () => {
  it("waits for retry-after on 429", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const fetch = sequence(new Response(null, { status: 429, headers: { "retry-after": "2" } }), Response.json({ ok: true }));
    await expect(createEtsyClient({ ...base, fetch, sleep }).get("/users/me")).resolves.toEqual({ ok: true });
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("caps long waits at 30 seconds", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const fetch = sequence(new Response(null, { status: 429, headers: { "retry-after": "120" } }), Response.json({}));
    await createEtsyClient({ ...base, fetch, sleep }).get("/users/me");
    expect(sleep).toHaveBeenCalledWith(30_000);
  });

  it("backs off on 5xx and gives up after maxRetries", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const fetch = sequence(new Response(null, { status: 503 }), new Response(null, { status: 502 }), new Response(null, { status: 503 }));
    const error = await createEtsyClient({ ...base, fetch, sleep, maxRetries: 2 }).get("/users/me").catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000]);
  });
});
