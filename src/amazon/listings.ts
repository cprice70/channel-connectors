import type { FulfillmentType } from "../types.js";
import { AMAZON_LISTINGS_API_VERSION, AMAZON_US_MARKETPLACE_ID } from "./constants.js";
import { listingFulfillmentType } from "./fulfillment.js";
import type { SpApiClient } from "./sp-api.js";

/** searchListingsItems can page through at most this many SKUs; larger catalogs need the listings report. */
export const SEARCH_LISTINGS_LIMIT = 1000;

export interface AmazonListing {
  sku: string;
  asin: string | null;
  title: string | null;
  /** BUYABLE and/or DISCOVERABLE; empty when the listing is inactive or suppressed. */
  statuses: string[];
  fulfillmentType: FulfillmentType;
  /** Merchant-fulfilled quantity Amazon currently shows; null for FBA or when absent. */
  quantity: number | null;
  /** UPC/EAN/GTIN from the listing's product identifier, when the seller provided one. */
  barcode: string | null;
}

export interface RawItem {
  sku: string;
  summaries?: { marketplaceId?: string; asin?: string; itemName?: string; status?: string[] }[];
  attributes?: Record<string, unknown>;
  fulfillmentAvailability?: { fulfillmentChannelCode: string; quantity?: number }[];
}

interface SearchResponse {
  numberOfResults?: number;
  pagination?: { nextToken?: string };
  items?: RawItem[];
}

function barcodeFrom(attributes: Record<string, unknown> | undefined, marketplaceId: string): string | null {
  const identifiers = attributes?.externally_assigned_product_identifier;
  if (!Array.isArray(identifiers)) return null;
  const match =
    identifiers.find((i) => i?.marketplace_id === marketplaceId && typeof i?.value === "string") ??
    identifiers.find((i) => typeof i?.value === "string");
  return (match?.value as string | undefined)?.trim() || null;
}

export function normalizeListing(item: RawItem, marketplaceId = AMAZON_US_MARKETPLACE_ID): AmazonListing {
  const summary = item.summaries?.find((s) => s.marketplaceId === marketplaceId) ?? item.summaries?.[0];
  const availability = item.fulfillmentAvailability ?? [];
  const fulfillmentType = listingFulfillmentType(availability);
  const mfn = availability.find((a) => a.fulfillmentChannelCode.toUpperCase() === "DEFAULT");
  return {
    sku: item.sku,
    asin: summary?.asin ?? null,
    title: summary?.itemName ?? null,
    statuses: summary?.status ?? [],
    fulfillmentType,
    quantity: fulfillmentType === "mfn" && typeof mfn?.quantity === "number" ? mfn.quantity : null,
    barcode: barcodeFrom(item.attributes, marketplaceId),
  };
}

/** Every listing for the seller in one marketplace, 20 per request (Listings Items API limit). */
export async function* fetchAmazonListings(
  client: SpApiClient,
  sellerId: string,
  marketplaceId = AMAZON_US_MARKETPLACE_ID,
): AsyncGenerator<AmazonListing> {
  let pageToken: string | undefined;
  do {
    const page: SearchResponse = await client.get(`/listings/${AMAZON_LISTINGS_API_VERSION}/items/${encodeURIComponent(sellerId)}`, {
      marketplaceIds: marketplaceId,
      includedData: ["summaries", "attributes", "fulfillmentAvailability"],
      pageSize: 20,
      pageToken,
    });
    for (const item of page.items ?? []) yield normalizeListing(item, marketplaceId);
    pageToken = page.pagination?.nextToken;
  } while (pageToken);
}
