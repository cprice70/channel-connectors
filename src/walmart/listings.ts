import { isWalmartNotFound, WalmartApiError, type WalmartClient, type WalmartQuery } from "./client.js";
import { WALMART_INVENTORY_PAGE_LIMIT, WALMART_ITEMS_PAGE_LIMIT, WALMART_MAX_PAGES } from "./constants.js";
import { WalmartShapeError } from "./orders.js";
import { listOf, recordOf, stringOf } from "./shape.js";

export interface WalmartListing {
  sku: string;
  wpid: string | null;
  gtin: string | null;
  upc: string | null;
  productName: string | null;
  publishedStatus: string | null;
  lifecycleStatus: string | null;
  /**
   * In bulk mode (the `/v3/inventories` account-wide read succeeded): the sum
   * of inputQty (the seller-set quantity) across ship nodes, not
   * availToSellQty; null when there is no readable inventory row.
   *
   * In per-SKU mode (the bulk endpoint's route is missing on this account, so
   * `fetchWalmartListings` fell back to `GET /v3/inventory?sku=`): the single
   * `quantity.amount` Walmart reports for that SKU, or null when it is
   * unreadable or the SKU has no inventory row.
   */
  quantity: number | null;
  /**
   * In bulk mode: the sum of availToSellQty (Walmart's sellable quantity)
   * across ship nodes, with the same strict null rules as quantity.
   *
   * In per-SKU mode: always null. `/v3/inventory` reports one quantity
   * figure per SKU, with no separate sellable figure.
   */
  availableQuantity: number | null;
}

type ItemPages = { bodies: Record<string, unknown>[]; complete: boolean };
type Pages = ItemPages & { notFoundFirstPage: boolean };

/** Signals that the bulk inventory route itself is missing (a gateway 404 with no Walmart error code) on the first page. */
class BulkInventoryUnavailable extends Error {}

async function collectPages(
  client: WalmartClient,
  path: string,
  queryFor: (cursor: string | null) => WalmartQuery,
  cursorOf: (body: Record<string, unknown>) => string | null,
  maxPages: number,
  options: { firstPageGatewayFallback?: boolean } = {},
): Promise<Pages> {
  const bodies: Record<string, unknown>[] = [];
  let cursor: string | null = null;

  for (let page = 0; page < maxPages; page++) {
    const sentCursor: string | null = cursor;
    let body: Record<string, unknown>;
    try {
      body = recordOf(await client.get<unknown>(path, queryFor(sentCursor)));
    } catch (error) {
      // Only an empty first page is "nothing to list": Walmart answers an
      // account with nothing with 404 rather than an empty list. A 404 on a
      // later page means the cursor broke mid-read, which is a real error.
      if (page === 0 && isWalmartNotFound(error)) return { bodies, complete: true, notFoundFirstPage: true };
      // A gateway 404 (no Walmart error code) on the first page means the
      // route itself doesn't exist for this account/environment, not that
      // there's nothing to list. The caller falls back to per-SKU reads.
      if (page === 0 && options.firstPageGatewayFallback && error instanceof WalmartApiError && error.status === 404 && error.code === null) {
        throw new BulkInventoryUnavailable();
      }
      throw error;
    }
    bodies.push(body);
    const nextCursor = cursorOf(body);
    // The same cursor sent back again is a stuck pager: it ends the read, incomplete.
    if (nextCursor && nextCursor === sentCursor) return { bodies, complete: false, notFoundFirstPage: false };
    if (!nextCursor) return { bodies, complete: true, notFoundFirstPage: false };
    cursor = nextCursor;
  }

  return { bodies, complete: false, notFoundFirstPage: false };
}

/**
 * The items pager: like collectPages, but validates the ItemResponse shape on
 * every page and folds in Walmart's totalItems, since a page that runs out
 * before the account's declared total is an incomplete read even when the
 * cursor itself ended cleanly.
 */
async function collectItemPages(client: WalmartClient, maxPages: number): Promise<ItemPages> {
  const bodies: Record<string, unknown>[] = [];
  let cursor: string | null = null;
  let totalItems: number | null = null;
  const skus = new Set<string>();

  for (let page = 0; page < maxPages; page++) {
    const sentCursor: string | null = cursor;
    let body: Record<string, unknown>;
    try {
      body = recordOf(await client.get<unknown>("/v3/items", { limit: WALMART_ITEMS_PAGE_LIMIT, nextCursor: sentCursor ?? "*" }));
    } catch (error) {
      // Only an empty first page is "nothing to list": Walmart answers an
      // account with nothing with 404 rather than an empty list. A 404 on a
      // later page means the cursor broke mid-read, which is a real error.
      if (page === 0 && isWalmartNotFound(error)) return { bodies, complete: true };
      throw error;
    }

    if (!Array.isArray(body.ItemResponse)) {
      throw new WalmartShapeError("Walmart's items response has no ItemResponse list", null);
    }
    bodies.push(body);
    if (typeof body.totalItems === "number") totalItems = body.totalItems;
    for (const raw of body.ItemResponse) {
      const sku = stringOf(recordOf(raw).sku);
      if (sku) skus.add(sku);
    }

    const nextCursor = body.ItemResponse.length === 0 ? null : stringOf(body.nextCursor);
    // The same cursor sent back again is a stuck pager: it ends the read, incomplete.
    if (nextCursor && nextCursor === sentCursor) return { bodies, complete: false };
    if (!nextCursor) {
      const complete = totalItems === null || skus.size >= totalItems;
      return { bodies, complete };
    }
    cursor = nextCursor;
  }

  return { bodies, complete: false };
}

/** A non-negative integer sum of every amount, or null when any amount is unreadable or the list is empty. */
function sumStrict(amounts: unknown[]): number | null {
  const readable = amounts.length > 0 && amounts.every((amount) => typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0);
  return readable ? (amounts as number[]).reduce((sum: number, amount) => sum + (amount as number), 0) : null;
}

function inventoryBySku(bodies: Record<string, unknown>[]): Map<string, { quantity: number | null; availableQuantity: number | null }> {
  const inventory = new Map<string, { quantity: number | null; availableQuantity: number | null }>();
  for (const body of bodies) {
    for (const raw of listOf(recordOf(body.elements).inventories)) {
      const row = recordOf(raw);
      const sku = stringOf(row.sku);
      if (!sku) continue;
      const nodes = listOf(row.nodes).map((node) => recordOf(node));
      inventory.set(sku, {
        quantity: sumStrict(nodes.map((node) => recordOf(node.inputQty).amount)),
        availableQuantity: sumStrict(nodes.map((node) => recordOf(node.availToSellQty).amount)),
      });
    }
  }
  return inventory;
}

/**
 * Reads inventory one SKU at a time via `GET /v3/inventory`, sequentially
 * (never in parallel) so the client's own 429 handling can pace the
 * requests. Used when the bulk `/v3/inventories` route doesn't exist for
 * this account or environment.
 *
 * A per-SKU 404 that Walmart itself marks NOT_FOUND means no inventory row
 * for that SKU, so it maps to null and the loop continues. A gateway 404
 * (no Walmart error code) or any other error propagates unchanged: it is
 * not "no inventory", it is a broken read.
 */
async function fetchPerSkuInventory(client: WalmartClient, skus: string[]): Promise<Map<string, number | null>> {
  const quantities = new Map<string, number | null>();
  for (const sku of skus) {
    let body: Record<string, unknown>;
    try {
      body = recordOf(await client.get<unknown>("/v3/inventory", { sku }));
    } catch (error) {
      if (isWalmartNotFound(error)) {
        quantities.set(sku, null);
        continue;
      }
      throw error;
    }
    const amount = recordOf(body.quantity).amount;
    quantities.set(sku, typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0 ? amount : null);
  }
  return quantities;
}

/**
 * Every item on the account with its inventory, deduped by SKU (first
 * occurrence wins if Walmart repeats a SKU across pages). Items without a
 * SKU are skipped: the SKU is the listing's identity.
 *
 * Every lifecycle and published status is returned on purpose: dropping
 * retired items would look like a removal downstream. A consumer should
 * treat `lifecycleStatus !== "ACTIVE"` or `publishedStatus !== "PUBLISHED"`
 * as inactive rather than expect this function to filter them out.
 *
 * Inventory normally comes from one bulk `GET /v3/inventories` read
 * (`inventorySource: "bulk"`), giving both `quantity` and
 * `availableQuantity`. If that route answers a gateway 404 (a 404 with no
 * Walmart error code, meaning the route itself doesn't exist for this
 * account or environment) on its first page, this falls back to one
 * `GET /v3/inventory?sku=` read per distinct item SKU, in item order and
 * one at a time (`inventorySource: "per-sku"`); that endpoint reports only
 * `quantity`, so `availableQuantity` is always null in that mode. A first
 * bulk page that Walmart itself answers as NOT_FOUND still means "no
 * inventory" (`inventorySource: "none"`), same as when there are no items
 * at all. Any other bulk or per-SKU error still propagates.
 */
export async function fetchWalmartListings(
  client: WalmartClient,
  options: { maxPages?: number } = {},
): Promise<{ listings: WalmartListing[]; complete: boolean; inventorySource: "bulk" | "per-sku" | "none" }> {
  const maxPages = options.maxPages ?? WALMART_MAX_PAGES;

  const items = await collectItemPages(client, maxPages);

  const orderedSkus: string[] = [];
  const seenSkus = new Set<string>();
  for (const body of items.bodies) {
    for (const raw of listOf(body.ItemResponse)) {
      const sku = stringOf(recordOf(raw).sku);
      if (sku && !seenSkus.has(sku)) {
        seenSkus.add(sku);
        orderedSkus.push(sku);
      }
    }
  }

  let inventoryQuantities: Map<string, { quantity: number | null; availableQuantity: number | null }>;
  let inventoryComplete: boolean;
  let inventorySource: "bulk" | "per-sku" | "none";

  try {
    const inventory = await collectPages(
      client,
      "/v3/inventories",
      (cursor) => (cursor ? { limit: WALMART_INVENTORY_PAGE_LIMIT, nextCursor: cursor } : { limit: WALMART_INVENTORY_PAGE_LIMIT }),
      // An empty page ends the read even when Walmart still hands back a nextCursor.
      (body) => (listOf(recordOf(body.elements).inventories).length === 0 ? null : stringOf(recordOf(body.meta).nextCursor)),
      maxPages,
      { firstPageGatewayFallback: true },
    );
    inventoryQuantities = inventoryBySku(inventory.bodies);
    inventoryComplete = inventory.complete;
    inventorySource = orderedSkus.length === 0 || inventory.notFoundFirstPage ? "none" : "bulk";
  } catch (error) {
    if (!(error instanceof BulkInventoryUnavailable)) throw error;
    const perSkuQuantities = await fetchPerSkuInventory(client, orderedSkus);
    inventoryQuantities = new Map(
      [...perSkuQuantities].map(([sku, quantity]) => [sku, { quantity, availableQuantity: null }]),
    );
    inventoryComplete = true;
    inventorySource = orderedSkus.length === 0 ? "none" : "per-sku";
  }

  const listings = new Map<string, WalmartListing>();
  for (const body of items.bodies) {
    for (const raw of listOf(body.ItemResponse)) {
      const item = recordOf(raw);
      const sku = stringOf(item.sku);
      if (!sku || listings.has(sku)) continue;
      const quantities = inventoryQuantities.get(sku);
      listings.set(sku, {
        sku,
        wpid: stringOf(item.wpid),
        gtin: stringOf(item.gtin),
        upc: stringOf(item.upc),
        productName: stringOf(item.productName),
        publishedStatus: stringOf(item.publishedStatus),
        lifecycleStatus: stringOf(item.lifecycleStatus),
        quantity: quantities?.quantity ?? null,
        availableQuantity: quantities?.availableQuantity ?? null,
      });
    }
  }

  return { listings: [...listings.values()], complete: items.complete && inventoryComplete, inventorySource };
}
