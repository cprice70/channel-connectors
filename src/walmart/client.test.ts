import { describe, expect, it, vi } from "vitest";
import { createWalmartClient, isWalmartNotFound, WalmartApiError } from "./client.js";
import { WalmartAuthError, WalmartUnreachableError } from "./token.js";

function tokens(...values: string[]) {
  let current = 0;
  return {
    getAccessToken: vi.fn(async () => values[Math.min(current, values.length - 1)]!),
    invalidate: vi.fn(() => {
      current += 1;
    }),
  };
}

function sequence(...responses: Response[]) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => responses.shift()!);
}

describe("createWalmartClient", () => {
  it("sends Walmart's headers and the query to the environment's host", async () => {
    const fetch = sequence(Response.json({ ok: true }));
    const client = createWalmartClient({ tokens: tokens("tok"), environment: "production", fetch, correlationId: () => "corr-1" });

    await expect(client.get("/v3/items", { limit: 1, nextCursor: undefined })).resolves.toEqual({ ok: true });

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://marketplace.walmartapis.com/v3/items?limit=1");
    const headers = init!.headers as Record<string, string>;
    expect(headers["WM_SEC.ACCESS_TOKEN"]).toBe("tok");
    expect(headers["WM_QOS.CORRELATION_ID"]).toBe("corr-1");
    expect(headers["WM_SVC.NAME"]).toBe("Walmart Marketplace");
    expect(headers.accept).toBe("application/json");
  });

  it("keeps a query string already on the path (Walmart's order nextCursor)", async () => {
    const fetch = sequence(Response.json({}));

    await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch }).get("/v3/orders?limit=200&soIndex=200");

    expect(String(fetch.mock.calls[0]![0])).toBe("https://sandbox.walmartapis.com/v3/orders?limit=200&soIndex=200");
  });

  it("waits until x-next-replenish-time on 429", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const fetch = sequence(new Response(null, { status: 429, headers: { "x-next-replenish-time": "1005000" } }), Response.json({ ok: true }));

    await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch, sleep, now: () => 1_000_000 }).get("/v3/orders");

    expect(sleep).toHaveBeenCalledWith(5000);
  });

  it("caps the 429 wait at 30 seconds", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const fetch = sequence(new Response(null, { status: 429, headers: { "x-next-replenish-time": "1100000" } }), Response.json({}));

    await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch, sleep, now: () => 1_000_000 }).get("/v3/orders");

    expect(sleep).toHaveBeenCalledWith(30_000);
  });

  it("backs off 1, 2 and 4 seconds on 5xx, then throws", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const fetch = sequence(...[1, 2, 3, 4].map(() => new Response(null, { status: 503 })));

    const error = await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch, sleep })
      .get("/v3/orders")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartApiError);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 4000]);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("mints a new token once on 401 and retries", async () => {
    const fetch = sequence(new Response(null, { status: 401 }), Response.json({ ok: true }));
    const provider = tokens("old", "new");

    await expect(createWalmartClient({ tokens: provider, environment: "sandbox", fetch }).get("/v3/items")).resolves.toEqual({ ok: true });

    expect(provider.invalidate).toHaveBeenCalledTimes(1);
    expect((fetch.mock.calls[1]![1]!.headers as Record<string, string>)["WM_SEC.ACCESS_TOKEN"]).toBe("new");
  });

  it("throws WalmartAuthError on a second 401", async () => {
    const fetch = sequence(new Response(null, { status: 401 }), new Response(null, { status: 401 }));

    await expect(createWalmartClient({ tokens: tokens("old", "new"), environment: "sandbox", fetch }).get("/v3/items"))
      .rejects.toBeInstanceOf(WalmartAuthError);
  });

  it("throws Walmart's description with the remaining token count, without retrying 4xx", async () => {
    const fetch = sequence(
      Response.json(
        { errors: { error: [{ code: "CONTENT_NOT_FOUND.GMP_ORDER_API", description: "No orders found" }] } },
        { status: 404, headers: { "x-current-token-count": "4999" } },
      ),
    );

    const error = await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch })
      .get("/v3/orders")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartApiError);
    expect(error).toMatchObject({ status: 404, path: "/v3/orders", message: "No orders found", tokenCount: 4999 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps a token provider's WalmartAuthError distinct from an unreachable error", async () => {
    const fetch = vi.fn();
    const provider = {
      getAccessToken: vi.fn(async () => {
        throw new WalmartAuthError("Walmart rejected the client credentials.");
      }),
      invalidate: vi.fn(),
    };

    const error = await createWalmartClient({ tokens: provider, environment: "sandbox", fetch })
      .get("/v3/items")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartAuthError);
    expect(error).not.toBeInstanceOf(WalmartUnreachableError);
  });

  it("retries dropped connections like 5xx, then throws WalmartUnreachableError", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });

    const error = await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch, sleep })
      .get("/v3/items")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartUnreachableError);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 4000]);
  });

  it("retries once after a dropped connection and succeeds", async () => {
    let calls = 0;
    const fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed");
      return Response.json({ ok: true });
    });
    const sleep = vi.fn(async (_ms: number) => undefined);

    await expect(createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch, sleep }).get("/v3/items")).resolves.toEqual({
      ok: true,
    });
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("resets the 401 retry allowance after a good response, so a later 401 gets a fresh retry", async () => {
    const fetch = sequence(
      new Response(null, { status: 401 }),
      Response.json({ ok: true }),
      new Response(null, { status: 401 }),
      Response.json({ ok: true }),
    );
    const provider = tokens("old", "new", "newer");
    const client = createWalmartClient({ tokens: provider, environment: "sandbox", fetch });

    await expect(client.get("/v3/items")).resolves.toEqual({ ok: true });
    await expect(client.get("/v3/items")).resolves.toEqual({ ok: true });

    expect(provider.invalidate).toHaveBeenCalledTimes(2);
  });

  it("sleeps 1000 on 429 without x-next-replenish-time", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const fetch = sequence(new Response(null, { status: 429 }), Response.json({}));

    await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch, sleep }).get("/v3/orders");

    expect(sleep).toHaveBeenCalledWith(1000);
  });

  it("sleeps 1000 on 429 when the replenish time is already past", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const fetch = sequence(new Response(null, { status: 429, headers: { "x-next-replenish-time": "500000" } }), Response.json({}));

    await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch, sleep, now: () => 1_000_000 }).get("/v3/orders");

    expect(sleep).toHaveBeenCalledWith(1000);
  });

  it("retries 5xx after a 401 retry, then throws", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const fetch = sequence(new Response(null, { status: 401 }), ...[1, 2, 3, 4].map(() => new Response(null, { status: 503 })));

    const error = await createWalmartClient({ tokens: tokens("old", "new"), environment: "sandbox", fetch, sleep })
      .get("/v3/orders")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartApiError);
    expect(error).toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 4000]);
  });

  it("throws WalmartApiError with tokenCount when 429s exhaust the retries", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const fetch = sequence(...[1, 2, 3, 4].map(() => new Response(null, { status: 429, headers: { "x-current-token-count": "0" } })));

    const error = await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch, sleep })
      .get("/v3/orders")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartApiError);
    expect(error).toMatchObject({ status: 429, tokenCount: 0 });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("keeps escaped quotes intact in Walmart's error description", async () => {
    const fetch = sequence(new Response('{"errors":{"error":[{"description":"Invalid \\"sku\\" value"}]}}', { status: 400 }));

    const error = await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch })
      .get("/v3/items")
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ message: 'Invalid "sku" value' });
  });

  it("reads the error[] shape", async () => {
    const fetch = sequence(new Response(JSON.stringify({ error: [{ description: "Bad request" }] }), { status: 400 }));

    const error = await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch })
      .get("/v3/items")
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ message: "Bad request" });
  });

  it("reads the top-level errors[] shape", async () => {
    const fetch = sequence(new Response(JSON.stringify({ errors: [{ description: "Feed rejected" }] }), { status: 400 }));

    const error = await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch })
      .get("/v3/items")
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ message: "Feed rejected" });
  });

  it("falls back to the raw body text when Walmart returns HTML", async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    const html = "<html><body>Bad Gateway</body></html>";
    const fetch = sequence(...[1, 2, 3, 4].map(() => new Response(html, { status: 502 })));

    const error = await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch, sleep })
      .get("/v3/items")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartApiError);
    expect((error as WalmartApiError).message.startsWith(html)).toBe(true);
  });

  it("reads Walmart's own error code and recognizes it as not-found", async () => {
    const fetch = sequence(
      Response.json(
        { errors: { error: [{ code: "CONTENT_NOT_FOUND.GMP_ORDER_API", description: "No orders" }] } },
        { status: 404 },
      ),
    );

    const error = await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch })
      .get("/v3/orders")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartApiError);
    expect((error as WalmartApiError).code).toBe("CONTENT_NOT_FOUND.GMP_ORDER_API");
    expect(isWalmartNotFound(error)).toBe(true);
  });

  it("gives no code and is not a Walmart not-found for a bare HTML 404", async () => {
    const fetch = sequence(new Response("<html><body>Not Found</body></html>", { status: 404 }));

    const error = await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch })
      .get("/v3/orders")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartApiError);
    expect((error as WalmartApiError).code).toBeNull();
    expect(isWalmartNotFound(error)).toBe(false);
  });

  it("throws WalmartApiError when Walmart's response body isn't JSON", async () => {
    const fetch = sequence(new Response("not json"));

    const error = await createWalmartClient({ tokens: tokens("tok"), environment: "sandbox", fetch })
      .get("/v3/items")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartApiError);
    expect(error).toMatchObject({ status: 200, path: "/v3/items", message: "Walmart returned a response that is not JSON" });
  });
});
