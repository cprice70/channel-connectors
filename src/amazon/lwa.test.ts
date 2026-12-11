import { describe, expect, it, vi } from "vitest";
import { createLwaTokenProvider, LwaError } from "./lwa.js";

const credentials = { clientId: "amzn1.application-oa2-client.test", clientSecret: "secret", refreshToken: "Atzr|test" };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("createLwaTokenProvider", () => {
  it("exchanges the refresh token with a form-encoded request", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      json(200, { access_token: "Atza|one", token_type: "bearer", expires_in: 3600 }),
    );
    const tokens = createLwaTokenProvider(credentials, { fetch });

    await expect(tokens.getAccessToken()).resolves.toBe("Atza|one");

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.amazon.com/auth/o2/token");
    expect((init!.headers as Record<string, string>)["content-type"]).toContain("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(init!.body as string))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "Atzr|test",
      client_id: credentials.clientId,
      client_secret: "secret",
    });
  });

  it("reuses a token until a minute before it expires, then refreshes once for concurrent callers", async () => {
    let clock = 0;
    let issued = 0;
    const fetch = vi.fn(async () => json(200, { access_token: `Atza|${++issued}`, expires_in: 3600 }));
    const tokens = createLwaTokenProvider(credentials, { fetch, now: () => clock });

    expect(await tokens.getAccessToken()).toBe("Atza|1");
    clock = 3_539_000;
    expect(await tokens.getAccessToken()).toBe("Atza|1");
    clock = 3_541_000;
    const [a, b] = await Promise.all([tokens.getAccessToken(), tokens.getAccessToken()]);
    expect([a, b]).toEqual(["Atza|2", "Atza|2"]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("explains a rejected refresh token", async () => {
    const fetch = vi.fn(async () => json(400, { error: "invalid_grant", error_description: "The request has an invalid grant parameter" }));
    const error = await createLwaTokenProvider(credentials, { fetch }).getAccessToken().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LwaError);
    expect((error as LwaError).reason).toBe("invalid_refresh_token");
    expect((error as Error).message).toContain("Authorize the app again");
  });

  it("points at app credentials and secret rotation for invalid_client", async () => {
    const fetch = vi.fn(async () => json(401, { error: "invalid_client", error_description: "Client authentication failed" }));
    await expect(createLwaTokenProvider(credentials, { fetch }).getAccessToken()).rejects.toThrow(/client secret.*rotating/);
  });

  it("wraps network failures", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(createLwaTokenProvider(credentials, { fetch }).getAccessToken()).rejects.toThrow("Couldn't reach Login with Amazon");
  });
});
