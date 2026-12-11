import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { adminGraphqlUrl } from "./constants.js";
import { verifyShopifyWebhook } from "./webhooks.js";

const secret = "test-client-secret";
const body = JSON.stringify({ inventory_item_id: 100000000000004, location_id: 10000001, available: 7 });
const sign = (payload: string, key = secret) => createHmac("sha256", key).update(payload).digest("base64");

describe("verifyShopifyWebhook", () => {
  it("accepts a correctly signed body", () => {
    expect(verifyShopifyWebhook(body, sign(body), secret)).toBe(true);
  });

  it("rejects a tampered body", () => {
    expect(verifyShopifyWebhook(body.replace("7", "70"), sign(body), secret)).toBe(false);
  });

  it("rejects a signature from another secret", () => {
    expect(verifyShopifyWebhook(body, sign(body, "other"), secret)).toBe(false);
  });

  it("rejects a missing or malformed header", () => {
    expect(verifyShopifyWebhook(body, null, secret)).toBe(false);
    expect(verifyShopifyWebhook(body, "not-base64!", secret)).toBe(false);
  });
});

describe("adminGraphqlUrl", () => {
  it("builds the pinned-version endpoint", () => {
    expect(adminGraphqlUrl("example-store.myshopify.com")).toBe(
      "https://example-store.myshopify.com/admin/api/2026-07/graphql.json",
    );
  });

  it("rejects anything that isn't a myshopify domain", () => {
    expect(() => adminGraphqlUrl("evil.example.com")).toThrow("Invalid Shopify shop domain");
  });
});
