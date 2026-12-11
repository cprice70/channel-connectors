import { PACKAGE_VERSION } from "../version.js";
import { classifyWriteStatus, unreachable, WRITE_TIMEOUT_MS, type QuantityWriteResult } from "../write.js";
import { AMAZON_LISTINGS_API_VERSION, AMAZON_NA_ENDPOINT, AMAZON_US_MARKETPLACE_ID, MFN_FULFILLMENT_CHANNEL_CODE } from "./constants.js";

export interface SetAmazonQuantityInput {
  /** A Login with Amazon access token (not the refresh token). */
  accessToken: string;
  sellerId: string;
  marketplaceId?: string;
  sku: string;
  quantity: number;
  endpoint?: string;
  fetch?: typeof fetch;
}

interface AmazonIssue {
  severity?: string;
  message?: string;
}

/**
 * Sets a merchant-fulfilled offer's quantity with the Listings Items API.
 *
 * patchListingsItem needs the listing's productType, which nothing else carries,
 * so the listing's summary is read first. Amazon answers ACCEPTED once it has
 * queued the change; the new quantity shows up on the listing shortly after.
 */
export async function setAmazonQuantity(input: SetAmazonQuantityInput): Promise<QuantityWriteResult> {
  const doFetch = input.fetch ?? fetch;
  const marketplaceId = input.marketplaceId ?? AMAZON_US_MARKETPLACE_ID;
  const path = `/listings/${AMAZON_LISTINGS_API_VERSION}/items/${encodeURIComponent(input.sellerId)}/${encodeURIComponent(input.sku)}`;
  const headers = {
    "x-amz-access-token": input.accessToken,
    "user-agent": `channel-connectors/${PACKAGE_VERSION} (Language=TypeScript)`,
    accept: "application/json",
  };

  const getUrl = new URL(path, input.endpoint ?? AMAZON_NA_ENDPOINT);
  getUrl.searchParams.set("marketplaceIds", marketplaceId);
  getUrl.searchParams.set("includedData", "summaries,attributes");

  let response: Response;
  try {
    response = await doFetch(getUrl, { method: "GET", headers, signal: AbortSignal.timeout(WRITE_TIMEOUT_MS) });
  } catch (cause) {
    return unreachable("Amazon", cause);
  }
  const listing = (await response.json().catch(() => null)) as
    | {
        summaries?: { marketplaceId?: string; productType?: string }[];
        attributes?: { fulfillment_availability?: Record<string, unknown>[] };
        errors?: { message?: string }[];
      }
    | null;
  if (response.status === 404) return { ok: false, kind: "rejected", message: `Amazon has no listing for SKU ${input.sku}.` };
  if (!response.ok) return { ok: false, kind: classifyWriteStatus(response.status), message: errorMessage(listing, response) };

  const productType = listing?.summaries?.find((summary) => summary.marketplaceId === marketplaceId)?.productType;
  if (!productType) return { ok: false, kind: "rejected", message: `Amazon has no listing for SKU ${input.sku} in this marketplace.` };

  // The patch replaces the whole attribute: refuse an offer Amazon fulfills, and carry the
  // seller's own offer settings (handling time, restock date) over unchanged.
  const offers = listing?.attributes?.fulfillment_availability ?? [];
  const amazonFulfilled = offers.find((offer) => typeof offer.fulfillment_channel_code === "string" && offer.fulfillment_channel_code !== MFN_FULFILLMENT_CHANNEL_CODE);
  if (amazonFulfilled) {
    return {
      ok: false,
      kind: "rejected",
      message: `Amazon fulfills SKU ${input.sku} (${String(amazonFulfilled.fulfillment_channel_code)}); its quantity can't be set by the seller.`,
    };
  }
  const current = offers.find((offer) => offer.fulfillment_channel_code === MFN_FULFILLMENT_CHANNEL_CODE) ?? {};

  const patchUrl = new URL(path, input.endpoint ?? AMAZON_NA_ENDPOINT);
  patchUrl.searchParams.set("marketplaceIds", marketplaceId);
  const body = {
    productType,
    patches: [
      {
        op: "replace",
        path: "/attributes/fulfillment_availability",
        value: [{ ...current, fulfillment_channel_code: MFN_FULFILLMENT_CHANNEL_CODE, quantity: input.quantity }],
      },
    ],
  };

  try {
    response = await doFetch(patchUrl, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
  } catch (cause) {
    return unreachable("Amazon", cause);
  }
  const answer = (await response.json().catch(() => null)) as { status?: string; issues?: AmazonIssue[]; errors?: { message?: string }[] } | null;
  if (!response.ok) return { ok: false, kind: classifyWriteStatus(response.status), message: errorMessage(answer, response) };

  const error = answer?.issues?.find((issue) => issue.severity === "ERROR");
  if (answer?.status !== "ACCEPTED" || error) {
    return { ok: false, kind: "rejected", message: error?.message ?? `Amazon answered ${answer?.status ?? "without a status"}.` };
  }
  return { ok: true };
}

function errorMessage(body: { errors?: { message?: string }[] } | null, response: Response): string {
  return body?.errors?.[0]?.message ?? (response.statusText || `HTTP ${response.status}`);
}
