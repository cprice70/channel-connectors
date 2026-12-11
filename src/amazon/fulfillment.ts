import type { FulfillmentType } from "../types.js";
import { MFN_FULFILLMENT_CHANNEL_CODE } from "./constants.js";

/**
 * Order fulfillment: Orders API v2026-01-01 `fulfillment.fulfilledBy` is "MERCHANT" or
 * "AMAZON"; v0 `FulfillmentChannel` was "MFN" or "AFN". Unknown values are treated
 * as FBA so they can never reduce Shopify stock.
 */
export function orderFulfillmentType(fulfilledBy: string | null | undefined): FulfillmentType {
  const value = fulfilledBy?.toUpperCase();
  return value === "MERCHANT" || value === "MFN" ? "mfn" : "fba";
}

/**
 * Listings Items API `fulfillmentAvailability` entries. A listing is MFN only
 * when it has a DEFAULT channel entry and no Amazon-fulfilled (e.g. AMAZON_NA) entry.
 */
export function listingFulfillmentType(
  fulfillmentAvailability: ReadonlyArray<{ fulfillmentChannelCode: string }>,
): FulfillmentType {
  const codes = fulfillmentAvailability.map((f) => f.fulfillmentChannelCode.toUpperCase());
  const hasMfn = codes.includes(MFN_FULFILLMENT_CHANNEL_CODE);
  const hasAmazon = codes.some((c) => c !== MFN_FULFILLMENT_CHANNEL_CODE);
  return hasMfn && !hasAmazon ? "mfn" : "fba";
}

/** Ledger key for one Amazon order item, e.g. `amzn:order-item:113-0000000-0000002:10000000000001`. */
export function amazonOrderItemEventKey(amazonOrderId: string, orderItemId: string, kind: "sale" | "cancel"): string {
  if (!amazonOrderId || !orderItemId) throw new Error("amazonOrderId and orderItemId are required");
  const base = `amzn:order-item:${amazonOrderId}:${orderItemId}`;
  return kind === "sale" ? base : `${base}:cancel`;
}
