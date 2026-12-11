import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ETSY_WEBHOOK_MAX_SKEW_MS, ETSY_WEBHOOK_TOPICS, verifyEtsyWebhook } from "./webhooks.js";

/** Etsy's signing secret is base64; the portal shows it with a whsec_ prefix. */
const secret = Buffer.from("etsy-webhook-signing-key").toString("base64");
const id = "msg_2AbCdEf";
const now = new Date("2026-09-17T12:00:00Z");
const timestamp = String(Math.floor(now.getTime() / 1000));
const raw = JSON.stringify({ topic: "order.paid", shop_id: 45678901, receipt_id: 3001 });

const sign = (body: string, options: { key?: string; id?: string; timestamp?: string } = {}) =>
  createHmac("sha256", Buffer.from(options.key ?? secret, "base64"))
    .update(`${options.id ?? id}.${options.timestamp ?? timestamp}.${body}`)
    .digest("base64");

const headers = (overrides: Partial<{ id: string | null; timestamp: string | null; signature: string | null }> = {}) => ({
  id,
  timestamp,
  signature: `v1,${sign(raw)}`,
  ...overrides,
});

describe("ETSY_WEBHOOK_TOPICS", () => {
  it("lists the four order topics Etsy publishes", () => {
    expect(ETSY_WEBHOOK_TOPICS).toEqual(["order.paid", "order.canceled", "order.shipped", "order.delivered"]);
  });
});

describe("verifyEtsyWebhook", () => {
  it("accepts a correctly signed delivery", () => {
    expect(verifyEtsyWebhook(raw, headers(), secret, now)).toBe(true);
  });

  it("accepts the secret with the portal's whsec_ prefix", () => {
    expect(verifyEtsyWebhook(raw, headers(), `whsec_${secret}`, now)).toBe(true);
  });

  it("accepts a header that lists other versions alongside v1", () => {
    expect(verifyEtsyWebhook(raw, headers({ signature: `v0,${sign(raw)} v1,${sign(raw)}` }), secret, now)).toBe(true);
  });

  it("accepts a bare base64 signature", () => {
    expect(verifyEtsyWebhook(raw, headers({ signature: sign(raw) }), secret, now)).toBe(true);
  });

  it("rejects a tampered body", () => {
    expect(verifyEtsyWebhook(raw.replace("3001", "3002"), headers(), secret, now)).toBe(false);
  });

  it("rejects a signature made with another secret", () => {
    const other = Buffer.from("someone-elses-key").toString("base64");
    expect(verifyEtsyWebhook(raw, headers({ signature: `v1,${sign(raw, { key: other })}` }), secret, now)).toBe(false);
  });

  it("rejects a swapped id or timestamp", () => {
    expect(verifyEtsyWebhook(raw, headers({ id: "msg_other" }), secret, now)).toBe(false);
    const shifted = String(Math.floor(now.getTime() / 1000) - 30);
    expect(verifyEtsyWebhook(raw, headers({ timestamp: shifted }), secret, now)).toBe(false);
  });

  it("rejects a timestamp outside the 5-minute window, even when the signature is right", () => {
    const stale = String(Math.floor((now.getTime() - ETSY_WEBHOOK_MAX_SKEW_MS - 1000) / 1000));
    expect(verifyEtsyWebhook(raw, { id, timestamp: stale, signature: `v1,${sign(raw, { timestamp: stale })}` }, secret, now)).toBe(false);

    const ahead = String(Math.floor((now.getTime() + ETSY_WEBHOOK_MAX_SKEW_MS + 1000) / 1000));
    expect(verifyEtsyWebhook(raw, { id, timestamp: ahead, signature: `v1,${sign(raw, { timestamp: ahead })}` }, secret, now)).toBe(false);
  });

  it("accepts a timestamp just inside the window", () => {
    const edge = String(Math.floor((now.getTime() - ETSY_WEBHOOK_MAX_SKEW_MS + 1000) / 1000));
    expect(verifyEtsyWebhook(raw, { id, timestamp: edge, signature: `v1,${sign(raw, { timestamp: edge })}` }, secret, now)).toBe(true);
  });

  it("rejects missing headers, a non-numeric timestamp and an empty secret", () => {
    expect(verifyEtsyWebhook(raw, headers({ id: null }), secret, now)).toBe(false);
    expect(verifyEtsyWebhook(raw, headers({ timestamp: null }), secret, now)).toBe(false);
    expect(verifyEtsyWebhook(raw, headers({ signature: null }), secret, now)).toBe(false);
    expect(verifyEtsyWebhook(raw, headers({ timestamp: "yesterday" }), secret, now)).toBe(false);
    expect(verifyEtsyWebhook(raw, headers({ signature: "v1,not-base64-at-all!!" }), secret, now)).toBe(false);
    expect(verifyEtsyWebhook(raw, headers(), "", now)).toBe(false);
  });
});
