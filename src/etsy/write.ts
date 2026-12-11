import { classifyWriteStatus, unreachable, WRITE_TIMEOUT_MS, type QuantityWriteResult } from "../write.js";
import { ETSY_API_BASE } from "./constants.js";

export const ETSY_EXPIRED_MESSAGE = "This Etsy listing expired while it was out of stock. Renew it in Etsy ($0.20), then press Retry.";

export const ETSY_SOLD_OUT_MESSAGE =
  "This Etsy listing is sold out. Renew it in Etsy ($0.20), or turn on automatic renewal, then press Retry.";

export const ETSY_SHARED_QUANTITY_MESSAGE =
  "Etsy shares one quantity across this listing's variations. Turn on 'Quantities vary' for this listing in Etsy, then press Retry.";

export interface SetEtsyQuantitiesInput {
  /** A shop's OAuth access token. */
  accessToken: string;
  /** The Etsy app's keystring and shared secret, sent together as x-api-key. */
  keystring: string;
  sharedSecret: string;
  listingId: string;
  /** The listing's shop, needed to change the listing's state. */
  shopId: string;
  /**
   * Allow putting an inactive listing back on sale when a quantity is above 0. Only
   * for listings the caller took off sale itself; an expired listing is never reactivated.
   */
  reactivate?: boolean;
  /**
   * Renew a sold-out listing when a quantity is above 0 (the default). Etsy charges its
   * listing fee for every renewal; with false the listing is left alone and the write is
   * refused with ETSY_SOLD_OUT_MESSAGE.
   */
  renewSoldOut?: boolean;
  now?: () => Date;
  /** New quantities keyed by Etsy product_id. Products left out keep their quantity. */
  quantities: Record<string, number>;
  baseUrl?: string;
  fetch?: typeof fetch;
}

interface RawPropertyValue {
  property_id: number;
  property_name?: string | null;
  scale_id?: number | null;
  value_ids?: number[];
  values?: string[];
}

interface RawOffering {
  price?: { amount: number; divisor: number } | number;
  quantity?: number;
  is_enabled?: boolean;
  is_deleted?: boolean;
  readiness_state_id?: number | null;
}

interface RawProduct {
  product_id: number | string;
  sku?: string | null;
  is_deleted?: boolean;
  property_values?: RawPropertyValue[];
  offerings?: RawOffering[];
}

interface RawInventory {
  products?: RawProduct[];
  price_on_property?: number[];
  quantity_on_property?: number[];
  sku_on_property?: number[];
  readiness_state_on_property?: number[];
}

/**
 * Sets variation quantities on one Etsy listing.
 *
 * Etsy's inventory update replaces the listing's whole inventory, so this reads it,
 * changes only the requested products' offering quantities, and writes everything
 * else back as it was: products, prices, property values and the *_on_property arrays.
 *
 * Etsy won't set every offering of an active listing to 0, so when that would be
 * the result it takes the listing off sale instead and writes nothing.
 *
 * A sold-out listing (Etsy sold its last unit) given a quantity above 0 is renewed,
 * which Etsy charges its listing fee for: quantities alone leave it off sale. With
 * `renewSoldOut: false` it is refused instead, and nothing is written.
 */
export async function setEtsyQuantities(input: SetEtsyQuantitiesInput): Promise<QuantityWriteResult> {
  const doFetch = input.fetch ?? fetch;
  const url = `${input.baseUrl ?? ETSY_API_BASE}/listings/${encodeURIComponent(input.listingId)}/inventory`;
  const headers = {
    "x-api-key": `${input.keystring}:${input.sharedSecret}`,
    authorization: `Bearer ${input.accessToken}`,
    accept: "application/json",
  };

  let response: Response;
  try {
    response = await doFetch(url, { method: "GET", headers, signal: AbortSignal.timeout(WRITE_TIMEOUT_MS) });
  } catch (cause) {
    return unreachable("Etsy", cause);
  }
  if (response.status === 404) return gone(response);
  if (!response.ok) return failure(response);
  const current = (await response.json()) as RawInventory;

  const products = (current.products ?? []).filter((product) => !product.is_deleted);
  const known = new Set(products.map((product) => String(product.product_id)));
  const unknown = Object.keys(input.quantities).filter((id) => !known.has(id));
  if (unknown.length > 0) {
    return { ok: false, kind: "rejected", message: `Etsy listing ${input.listingId} has no product ${unknown.join(", ")}.` };
  }

  // Without quantity_on_property, every offering shares one quantity.
  const shared = (current.quantity_on_property ?? []).length === 0;
  const targets = new Set(Object.values(input.quantities));
  if (shared && targets.size > 1) return { ok: false, kind: "rejected", message: ETSY_SHARED_QUANTITY_MESSAGE };
  const sharedTarget = shared && targets.size === 1 ? [...targets][0]! : undefined;

  const body: Record<string, unknown> = {
    products: products.map((product) => {
      const target = sharedTarget ?? input.quantities[String(product.product_id)];
      return {
        sku: product.sku ?? "",
        property_values: (product.property_values ?? []).map((value) => ({
          property_id: value.property_id,
          property_name: value.property_name ?? null,
          scale_id: value.scale_id ?? null,
          value_ids: value.value_ids ?? [],
          values: value.values ?? [],
        })),
        offerings: (product.offerings ?? [])
          .filter((offering) => !offering.is_deleted)
          .map((offering) => ({
            price: decimalPrice(offering.price),
            quantity: target ?? offering.quantity ?? 0,
            is_enabled: offering.is_enabled ?? true,
            ...(offering.readiness_state_id != null && { readiness_state_id: offering.readiness_state_id }),
          })),
      };
    }),
    price_on_property: current.price_on_property ?? [],
    quantity_on_property: current.quantity_on_property ?? [],
    sku_on_property: current.sku_on_property ?? [],
  };
  if (current.readiness_state_on_property) body.readiness_state_on_property = current.readiness_state_on_property;

  // Only enabled offerings can sell: a hidden variation's stored quantity doesn't keep a listing on sale.
  const offerings = (body.products as { offerings: { quantity: number; is_enabled: boolean }[] }[]).flatMap((product) => product.offerings);
  const sellable = offerings.filter((offering) => offering.is_enabled);
  if (offerings.length > 0 && sellable.every((offering) => offering.quantity === 0)) {
    const listing = await getListingState(input, headers);
    if (!listing.ok) return listing.result;
    if (listing.state !== "active") return { ok: true, listingState: "inactive" };
    const changed = await setListingState(input, headers, "inactive");
    return changed.ok ? { ok: true, listingState: "deactivated" } : changed;
  }

  const listing = await getListingState(input, headers);
  if (!listing.ok) return listing.result;

  if (listing.state === "sold_out") {
    if (input.renewSoldOut === false) return { ok: false, kind: "rejected", message: ETSY_SOLD_OUT_MESSAGE };
    // Etsy keeps a sold-out listing off sale whatever its inventory says: it has to be
    // renewed (Etsy charges its listing fee). Quantities first, so it never goes on sale
    // at 0, and again afterwards, because renewing can reset them.
    const put = await putInventory(url, headers, body, doFetch);
    if (!put.ok) return put;
    const renewed = await setListingState(input, headers, "active");
    if (!renewed.ok) return renewed;
    const again = await putInventory(url, headers, body, doFetch);
    return again.ok ? { ok: true, listingState: "renewed" } : again;
  }

  if (input.reactivate) {
    const now = (input.now ?? (() => new Date()))();
    const expired = listing.state === "expired" || (listing.state === "inactive" && listing.endingAt !== null && listing.endingAt.getTime() <= now.getTime());
    if (expired) return { ok: false, kind: "rejected", message: ETSY_EXPIRED_MESSAGE };
    if (listing.state === "inactive") {
      const put = await putInventory(url, headers, body, doFetch);
      if (put.ok) {
        const activated = await setListingState(input, headers, "active");
        return activated.ok ? { ok: true, listingState: "reactivated" } : activated;
      }
      // Etsy may refuse quantities on an inactive listing: activate first, then set them.
      if (put.kind !== "rejected") return put;
      const activated = await setListingState(input, headers, "active");
      if (!activated.ok) return activated;
      const again = await putInventory(url, headers, body, doFetch);
      if (again.ok) return { ok: true, listingState: "reactivated" };
      // Still no quantities: don't leave the listing on sale at what it stored before going off sale.
      await setListingState(input, headers, "inactive");
      return again;
    }
  }

  const put = await putInventory(url, headers, body, doFetch);
  return put.ok ? { ok: true, listingState: "active" } : put;
}

async function putInventory(url: string, headers: EtsyHeaders, body: Record<string, unknown>, doFetch: typeof fetch): Promise<QuantityWriteResult> {
  let response: Response;
  try {
    response = await doFetch(url, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
  } catch (cause) {
    return unreachable("Etsy", cause);
  }
  if (!response.ok) return failure(response);
  await response.body?.cancel().catch(() => undefined);
  return { ok: true };
}

type EtsyHeaders = Record<string, string>;
type ListingRead = { ok: true; state: string; endingAt: Date | null } | { ok: false; result: QuantityWriteResult };

/** The listing's state and when its listing period ends; a 404 reads as gone. */
async function getListingState(input: SetEtsyQuantitiesInput, headers: EtsyHeaders): Promise<ListingRead> {
  const doFetch = input.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(`${input.baseUrl ?? ETSY_API_BASE}/listings/${encodeURIComponent(input.listingId)}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
  } catch (cause) {
    return { ok: false, result: unreachable("Etsy", cause) };
  }
  if (response.status === 404) return { ok: false, result: await gone(response) };
  if (!response.ok) return { ok: false, result: await failure(response) };
  const listing = (await response.json()) as { state?: string; ending_timestamp?: number | null };
  return { ok: true, state: listing.state ?? "", endingAt: listing.ending_timestamp ? new Date(listing.ending_timestamp * 1000) : null };
}

/** Puts a listing on or off sale (Etsy's updateListing, form-encoded). */
async function setListingState(input: SetEtsyQuantitiesInput, headers: EtsyHeaders, state: "active" | "inactive"): Promise<QuantityWriteResult> {
  const doFetch = input.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(
      `${input.baseUrl ?? ETSY_API_BASE}/shops/${encodeURIComponent(input.shopId)}/listings/${encodeURIComponent(input.listingId)}`,
      {
        method: "PATCH",
        headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ state }),
        signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
      },
    );
  } catch (cause) {
    return unreachable("Etsy", cause);
  }
  if (!response.ok) return failure(response);
  await response.body?.cancel().catch(() => undefined);
  return { ok: true };
}

async function gone(response: Response): Promise<QuantityWriteResult> {
  await response.body?.cancel().catch(() => undefined);
  return { ok: true, listingState: "gone" };
}

function decimalPrice(price: RawOffering["price"]): number {
  if (typeof price === "number") return price;
  if (!price) return 0;
  return price.amount / price.divisor;
}

async function failure(response: Response): Promise<QuantityWriteResult> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const message = typeof body?.error === "string" ? body.error : response.statusText || `HTTP ${response.status}`;
  return { ok: false, kind: classifyWriteStatus(response.status), message };
}
