import type { EtsyClient } from "./client.js";

/** The live states this reader imports. Etsy also has inactive, draft and expired; none of them can sell. */
export const ETSY_LISTING_STATES = ["active", "sold_out"] as const;
export type EtsyListingState = (typeof ETSY_LISTING_STATES)[number];

/** Etsy's cap on `limit` for the by-shop listings endpoint. */
const MAX_PAGE_SIZE = 100;

/** 200 pages at the 100 page size is 20,000 listings per state; a feed that never shrinks below a full page stops here instead of paging forever inside the import transaction. */
const MAX_PAGES_PER_STATE = 200;

export interface EtsyListingVariation {
  listingId: string;
  /** Etsy's product_id: the row identity, because a listing can carry many SKUs. */
  productId: string;
  /** Trimmed; "" when Etsy has none. Etsy has no listing-level SKU field. */
  sku: string;
  title: string;
  state: EtsyListingState;
  quantity: number;
  url: string | null;
}

/** A listing left out of the run because the reader couldn't read its inventory. */
export interface EtsySkippedListing {
  listingId: string;
  /** Etsy's own text: for the server log only, never for `last_error`. */
  reason: string;
}

export interface EtsyListingsOptions {
  shopId: string;
  /** Defaults to active and sold out. */
  states?: readonly EtsyListingState[];
  /** Etsy caps this at 100, which is also the default. */
  pageSize?: number;
  /**
   * Called once per listing dropped because its inventory couldn't be read.
   * The run is then partial, so the caller must report it through `isPartial()` to the
   * import and nothing may be marked removed.
   */
  onSkippedListing?: (skipped: EtsySkippedListing) => void;
}

interface RawOffering {
  quantity?: number;
  is_enabled?: boolean;
  is_deleted?: boolean;
}

interface RawProduct {
  product_id: number | string;
  sku?: string | null;
  is_deleted?: boolean;
  offerings?: RawOffering[];
  property_values?: { values?: string[] }[];
}

interface RawListing {
  listing_id: number | string;
  title?: string | null;
  url?: string | null;
  /** Present when Etsy honoured `includes=Inventory`. */
  inventory?: { products?: RawProduct[] } | null;
}

/** A disabled or deleted offering sells nothing, so it counts as zero rather than being dropped. */
function quantityOf(product: RawProduct): number {
  return (product.offerings ?? [])
    .filter((offering) => offering.is_enabled !== false && offering.is_deleted !== true)
    .reduce((total, offering) => total + (typeof offering.quantity === "number" ? offering.quantity : 0), 0);
}

/** "Mug" plus the variation's option values: "Mug — Blue, Large". */
function titleOf(listing: RawListing, product: RawProduct): string {
  const base = (listing.title ?? "").trim();
  const values = (product.property_values ?? [])
    .flatMap((property) => property.values ?? [])
    .map((value) => String(value).trim())
    .filter((value) => value.length > 0);
  return values.length > 0 ? `${base} — ${values.join(", ")}` : base;
}

function variationsOf(listing: RawListing, products: RawProduct[], state: EtsyListingState): EtsyListingVariation[] {
  const listingId = String(listing.listing_id);
  const url = listing.url ?? null;
  return products
    .filter((product) => product.is_deleted !== true)
    .map((product) => ({
      listingId,
      productId: String(product.product_id),
      sku: String(product.sku ?? "").trim(),
      title: titleOf(listing, product),
      state,
      quantity: quantityOf(product),
      url,
    }));
}

/**
 * Inline inventory when Etsy sent it, else this one listing's inventory. Null
 * means the fallback failed and the listing is skipped: one unreadable listing
 * must not end the run.
 */
async function productsOf(client: EtsyClient, listing: RawListing, onSkippedListing?: (skipped: EtsySkippedListing) => void): Promise<RawProduct[] | null> {
  const inline = listing.inventory?.products;
  if (Array.isArray(inline)) return inline;
  const listingId = String(listing.listing_id);
  try {
    const inventory = await client.get<{ products?: RawProduct[] }>(`/listings/${encodeURIComponent(listingId)}/inventory`);
    // An unexpected body (no products array) is unreadable, not "no variations":
    // treating it as [] would mark this listing's rows removed even though it's
    // still live on Etsy.
    if (!Array.isArray(inventory.products)) {
      onSkippedListing?.({ listingId, reason: "Inventory response had no products array" });
      return null;
    }
    return inventory.products;
  } catch (error) {
    onSkippedListing?.({ listingId, reason: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/**
 * Every variation of a shop's live listings, one per Etsy product, paging each
 * state in turn. Read-only: it GETs the by-shop listings endpoint with
 * `includes=Inventory` and, only for a listing Etsy returned without inventory,
 * that listing's inventory endpoint.
 */
export async function* fetchEtsyListings(client: EtsyClient, opts: EtsyListingsOptions): AsyncGenerator<EtsyListingVariation> {
  const pageSize = Math.min(Math.max(opts.pageSize ?? MAX_PAGE_SIZE, 1), MAX_PAGE_SIZE);
  const path = `/shops/${encodeURIComponent(opts.shopId)}/listings`;
  for (const state of opts.states ?? ETSY_LISTING_STATES) {
    // Etsy has no changed-since filter, so every run reads every live listing.
    let pagesFetched = 0;
    for (let offset = 0; ; offset += pageSize) {
      if (pagesFetched >= MAX_PAGES_PER_STATE) {
        // A feed that never returns a short page would otherwise loop forever
        // inside the import transaction. Reporting it skipped makes the run
        // partial, so nothing is marked removed on the strength of a cut-off read.
        opts.onSkippedListing?.({
          listingId: `state:${state}`,
          reason: `Reached the ${MAX_PAGES_PER_STATE}-page cap reading "${state}" listings; some may not have been read.`,
        });
        break;
      }
      const page = await client.get<{ results?: RawListing[] }>(path, { state, limit: pageSize, offset, includes: "Inventory" });
      pagesFetched += 1;
      const results = page.results ?? [];
      for (const listing of results) {
        const products = await productsOf(client, listing, opts.onSkippedListing);
        if (products) yield* variationsOf(listing, products, state);
      }
      if (results.length < pageSize) break;
    }
  }
}
