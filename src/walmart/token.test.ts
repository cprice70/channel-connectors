import { describe, expect, it, vi } from "vitest";
import { createWalmartTokenProvider, WalmartAuthError, WalmartUnreachableError } from "./token.js";
import { WalmartApiError } from "./client.js";

const credentials = { clientId: "client", clientSecret: "secret", environment: "sandbox" as const };

function tokenResponse(token: string, expiresIn = 900): Response {
  return Response.json({ access_token: token, token_type: "Bearer", expires_in: expiresIn });
}

describe("createWalmartTokenProvider", () => {
  it("exchanges client credentials with Basic auth against the environment's host", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => tokenResponse("t1"));
    const tokens = createWalmartTokenProvider(credentials, { fetch, correlationId: () => "corr-1" });

    await expect(tokens.getAccessToken()).resolves.toBe("t1");

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://sandbox.walmartapis.com/v3/token");
    const headers = init!.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Basic ${btoa("client:secret")}`);
    expect(headers.accept).toBe("application/json");
    expect(headers["WM_SVC.NAME"]).toBe("Walmart Marketplace");
    expect(headers["WM_QOS.CORRELATION_ID"]).toBe("corr-1");
    expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(init!.body).toBe("grant_type=client_credentials");
  });

  it("reuses the token until a minute before it expires", async () => {
    let clock = 0;
    let issued = 0;
    const fetch = vi.fn(async () => tokenResponse(`t${++issued}`));
    const tokens = createWalmartTokenProvider(credentials, { fetch, now: () => clock });

    expect(await tokens.getAccessToken()).toBe("t1");
    clock = 839_000;
    expect(await tokens.getAccessToken()).toBe("t1");
    clock = 840_000;
    expect(await tokens.getAccessToken()).toBe("t2");
  });

  it("reuses a short-lived token for half its life, then refreshes", async () => {
    let clock = 0;
    let issued = 0;
    const fetch = vi.fn(async () => tokenResponse(`t${++issued}`, 60));
    const tokens = createWalmartTokenProvider(credentials, { fetch, now: () => clock });

    expect(await tokens.getAccessToken()).toBe("t1");
    clock = 29_000;
    expect(await tokens.getAccessToken()).toBe("t1");
    clock = 30_000;
    expect(await tokens.getAccessToken()).toBe("t2");
  });

  it("falls back to a 900-second expiry when Walmart omits expires_in", async () => {
    let clock = 0;
    let issued = 0;
    const fetch = vi.fn(async () => Response.json({ access_token: `t${++issued}`, token_type: "Bearer" }));
    const tokens = createWalmartTokenProvider(credentials, { fetch, now: () => clock });

    expect(await tokens.getAccessToken()).toBe("t1");
    clock = 839_000;
    expect(await tokens.getAccessToken()).toBe("t1");
    clock = 840_000;
    expect(await tokens.getAccessToken()).toBe("t2");
  });

  it("shares one request between concurrent callers", async () => {
    const fetch = vi.fn(async () => tokenResponse("t1"));
    const tokens = createWalmartTokenProvider(credentials, { fetch });

    await Promise.all([tokens.getAccessToken(), tokens.getAccessToken()]);

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("fetches a new token after invalidate", async () => {
    let issued = 0;
    const fetch = vi.fn(async () => tokenResponse(`t${++issued}`));
    const tokens = createWalmartTokenProvider(credentials, { fetch });

    await tokens.getAccessToken();
    tokens.invalidate();

    expect(await tokens.getAccessToken()).toBe("t2");
  });

  it("throws WalmartAuthError when Walmart rejects the credentials with a 401", async () => {
    const fetch = vi.fn(async () => Response.json({ error: "invalid_client" }, { status: 401 }));

    await expect(createWalmartTokenProvider(credentials, { fetch }).getAccessToken()).rejects.toBeInstanceOf(WalmartAuthError);
  });

  it("throws WalmartApiError with status 400 for a 400 with error detail", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ error: [{ code: "INVALID_REQUEST_PARAM", description: "grant_type is required" }] }, { status: 400 }),
    );

    const promise = createWalmartTokenProvider(credentials, { fetch }).getAccessToken();
    await expect(promise).rejects.not.toBeInstanceOf(WalmartAuthError);
    await expect(promise).rejects.toBeInstanceOf(WalmartApiError);
    await expect(promise).rejects.toMatchObject({ status: 400 });
    await expect(promise).rejects.toThrow(/grant_type is required/);
  });

  it("throws WalmartApiError with status 200 when a 200 response lacks an access_token", async () => {
    const fetch = vi.fn(async () => Response.json({ token_type: "Bearer" }));

    const error = await createWalmartTokenProvider(credentials, { fetch })
      .getAccessToken()
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartApiError);
    expect(error).toMatchObject({ status: 200 });
  });

  it("wraps a network failure in WalmartUnreachableError", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });

    await expect(createWalmartTokenProvider(credentials, { fetch }).getAccessToken()).rejects.toBeInstanceOf(WalmartUnreachableError);
  });

  it("clears the in-flight refresh after a failure so the next call retries", async () => {
    let attempt = 0;
    const fetch = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new TypeError("fetch failed");
      return tokenResponse("t2");
    });
    const tokens = createWalmartTokenProvider(credentials, { fetch });

    await expect(tokens.getAccessToken()).rejects.toBeInstanceOf(WalmartUnreachableError);
    await expect(tokens.getAccessToken()).resolves.toBe("t2");
  });
});
