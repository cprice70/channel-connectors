import { describe, expect, it, vi } from "vitest";
import { createSpApiClient, SpApiError } from "./sp-api.js";

const tokens = { getAccessToken: async () => "Atza|token" };

describe("createSpApiClient", () => {
  it("sends the access token, user agent and joined query parameters", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ numberOfResults: 3 }));
    const client = createSpApiClient({ endpoint: "https://sellingpartnerapi-na.amazon.com", tokens, fetch });

    await expect(
      client.get("/listings/2021-08-01/items/A2EXAMPLE1234", { marketplaceIds: ["ATVPDKIKX0DER"], pageSize: 1, skip: undefined }),
    ).resolves.toEqual({ numberOfResults: 3 });

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(
      "https://sellingpartnerapi-na.amazon.com/listings/2021-08-01/items/A2EXAMPLE1234?marketplaceIds=ATVPDKIKX0DER&pageSize=1",
    );
    const headers = init!.headers as Record<string, string>;
    expect(headers["x-amz-access-token"]).toBe("Atza|token");
    expect(headers["user-agent"]).toMatch(/^channel-connectors\/\d+\.\d+\.\d+ \(Language=TypeScript\)$/);
  });

  it("turns SP-API error bodies into SpApiError with rate limit info", async () => {
    const fetch = vi.fn(async () =>
      Response.json(
        { errors: [{ code: "Unauthorized", message: "Access to requested resource is denied." }] },
        { status: 403, headers: { "x-amzn-RateLimit-Limit": "5.0" } },
      ),
    );
    const client = createSpApiClient({ endpoint: "https://sellingpartnerapi-na.amazon.com", tokens, fetch });
    const error = await client.get("/orders/2026-01-01/orders").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SpApiError);
    expect(error).toMatchObject({ status: 403, code: "Unauthorized", message: "Access to requested resource is denied.", rateLimit: "5.0" });
  });
});

describe("createSpApiClient retries", () => {
  it("backs off on 429 and succeeds", async () => {
    const sleep = vi.fn(async () => undefined);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ errors: [{ code: "QuotaExceeded", message: "You exceeded your quota" }] }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const client = createSpApiClient({ endpoint: "https://sellingpartnerapi-na.amazon.com", tokens, fetch, sleep });
    await expect(client.get("/listings/2021-08-01/items/A2EXAMPLE1234")).resolves.toEqual({ ok: true });
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  it("retries server errors with growing backoff", async () => {
    const sleep = vi.fn(async () => undefined);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("Service Unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const client = createSpApiClient({ endpoint: "https://sellingpartnerapi-na.amazon.com", tokens, fetch, sleep });
    await expect(client.get("/x")).resolves.toEqual({ ok: true });
    expect(sleep.mock.calls).toEqual([[1000], [2000]]);
  });

  it("gives up after the retry limit with the last error", async () => {
    const fetch = vi.fn(async () => Response.json({ errors: [{ code: "QuotaExceeded", message: "You exceeded your quota" }] }, { status: 429 }));
    const client = createSpApiClient({ endpoint: "https://sellingpartnerapi-na.amazon.com", tokens, fetch, sleep: async () => undefined, maxRetries: 2 });
    await expect(client.get("/x")).rejects.toMatchObject({ status: 429, code: "QuotaExceeded" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
