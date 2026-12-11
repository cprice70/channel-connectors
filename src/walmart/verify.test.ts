import { describe, expect, it, vi } from "vitest";
import { verifyWalmartConnection } from "./verify.js";
import { WalmartApiError, type WalmartClient } from "./client.js";
import { WalmartAuthError } from "./token.js";

function clientThat(result: () => Promise<unknown>) {
  const get = vi.fn(async (_path: string, _query?: unknown) => result());
  return { client: { get } as unknown as WalmartClient, get };
}

describe("verifyWalmartConnection", () => {
  it("makes one small items call", async () => {
    const { client, get } = clientThat(async () => ({ ItemResponse: [] }));

    await expect(verifyWalmartConnection(client)).resolves.toBeUndefined();
    expect(get).toHaveBeenCalledWith("/v3/items", { limit: 1 });
  });

  it("accepts an account with no items (Walmart's 404)", async () => {
    const { client } = clientThat(async () => {
      throw new WalmartApiError(404, "/v3/items", "No items", null, "CONTENT_NOT_FOUND.GMP_ITEM_QUERY_API");
    });

    await expect(verifyWalmartConnection(client)).resolves.toBeUndefined();
  });

  it("passes through a bare 404 (not Walmart's own not-found code)", async () => {
    const { client } = clientThat(async () => {
      throw new WalmartApiError(404, "/v3/items", "Not Found");
    });

    await expect(verifyWalmartConnection(client)).rejects.toBeInstanceOf(WalmartApiError);
  });

  it("passes rejected credentials through", async () => {
    const { client } = clientThat(async () => {
      throw new WalmartAuthError("Walmart rejected the client credentials.");
    });

    await expect(verifyWalmartConnection(client)).rejects.toBeInstanceOf(WalmartAuthError);
  });
});
