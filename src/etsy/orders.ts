import type { EtsyClient } from "./client.js";
import { decimalFromScaledInteger } from "../money.js";

/** Etsy receipt statuses where payment is confirmed: the sale counts from here. */
export const ETSY_SALE_STATUSES = ["paid", "completed"] as const;

/** Etsy's spelling of the cancelled status. A cancel puts a counted sale's stock back. */
export const ETSY_CANCELED_STATUS = "canceled";

/** Etsy's cap on `limit` for the receipts endpoint, which is also the default. */
const MAX_PAGE_SIZE = 100;

/**
 * 200 pages at the 100 page size is 20,000 receipts changed in one poll window.
 * Reaching it means something is wrong with the window or the feed, so the read
 * stops with an error rather than letting the cursor move past unread receipts.
 */
const MAX_PAGES = 200;

export interface EtsyOrderLine {
  transactionId: string;
  listingId: string;
  /** Etsy's product_id: the variation, which is how a line finds its listing row. */
  productId: string;
  /** Trimmed; "" when Etsy has none. Etsy allows a listing with no SKU. */
  sku: string;
  quantity: number;
  /** Extended price for this line as a decimal string; null when Etsy's money is missing or malformed. */
  price: string | null;
}

export interface EtsyOrder {
  receiptId: string;
  /** Etsy's own status text, trimmed. */
  status: string;
  /** From the status: paid/completed sell, canceled returns, anything else waits. */
  action: "sale" | "cancel" | "none";
  createdAt: Date;
  updatedAt: Date;
  /** Receipt grandtotal as a decimal string; null when absent or malformed. */
  totalPrice: string | null;
  /** ISO currency code, uppercased; null whenever totalPrice is null. */
  currency: string | null;
  /**
   * Etsy's ship-by deadline: the earliest `expected_ship_date` across the
   * receipt's transactions. Null when no transaction carries a usable one;
   * never worked out from processing days.
   */
  shipBy: Date | null;
  lines: EtsyOrderLine[];
}

/** A receipt, transaction, listing or product id: Etsy sends them as numbers or strings. */
function idOf(value: unknown): string | null {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return null;
}

/** Etsy timestamps are Unix epoch seconds, UTC. */
function timeOf(value: unknown): Date | null {
  const secs = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(secs) && secs > 0 ? new Date(secs * 1000) : null;
}

/** A quantity that isn't a positive whole number sells nothing, so it counts as zero. */
function quantityOf(value: unknown): number {
  const quantity = typeof value === "number" ? value : Number(value);
  return Number.isFinite(quantity) && quantity > 0 ? Math.floor(quantity) : 0;
}

/**
 * Etsy money: { amount, divisor, currency_code }, where the value is amount / divisor.
 *
 * `multiplier` turns a per-unit price into the extended price for a line. It is
 * applied to the integer amount before scaling, so nothing rounds on the way.
 *
 * Returns null rather than a zero when anything is missing or malformed: these
 * values land in revenue columns, where a wrong number cannot be spotted and a
 * null can be rejected.
 */
export function etsyMoneyOf(value: unknown, multiplier = 1): { amount: string; currency: string } | null {
  if (typeof value !== "object" || value === null) return null;
  if (!Number.isInteger(multiplier) || multiplier < 1) return null;

  const money = value as Record<string, unknown>;
  const amount = money.amount;
  const divisor = money.divisor;
  // The amount must be a whole number *before* the multiplication: a fractional
  // amount can land on an integer product (12.5 * 2 = 25) and pass every check
  // downstream, rendering a plausible but wrong price.
  if (typeof amount !== "number" || !Number.isSafeInteger(amount)) return null;
  if (typeof divisor !== "number") return null;
  if (typeof money.currency_code !== "string" || money.currency_code.trim() === "") return null;

  const scaled = decimalFromScaledInteger(amount * multiplier, divisor);
  return scaled === null ? null : { amount: scaled, currency: money.currency_code.trim().toUpperCase() };
}

/**
 * What a receipt status means for Shopify stock. Etsy's status names live here,
 * with Etsy's reader, and the shared intake core never sees them.
 */
function actionOf(status: string): "sale" | "cancel" | "none" {
  const normalized = status.toLowerCase();
  if ((ETSY_SALE_STATUSES as readonly string[]).includes(normalized)) return "sale";
  return normalized === ETSY_CANCELED_STATUS ? "cancel" : "none";
}

function lineOf(raw: Record<string, unknown>, orderCurrency: string | null): EtsyOrderLine | null {
  const transactionId = idOf(raw.transaction_id);
  const listingId = idOf(raw.listing_id);
  // Without both ids a line has no ledger key and no way to find its listing.
  if (!transactionId || !listingId) return null;
  const quantity = quantityOf(raw.quantity);
  // Etsy's transaction price is per unit; consumers store the extended price.
  const linePrice = etsyMoneyOf(raw.price, quantity);
  // A line denominated differently from the receipt would be stored under the
  // order's currency code, silently mixing two currencies. Etsy uses one currency
  // per receipt, so a mismatch means the shape changed: prefer null to a wrong number.
  const price = linePrice !== null && linePrice.currency === orderCurrency ? linePrice.amount : null;
  return {
    transactionId,
    listingId,
    productId: idOf(raw.product_id) ?? "",
    sku: typeof raw.sku === "string" ? raw.sku.trim() : "",
    quantity,
    price,
  };
}

/**
 * The receipt's deadline: the earliest `expected_ship_date` (epoch seconds) on
 * any of its transactions. Every transaction counts, including one the reader
 * cannot key into a line, because the deadline belongs to the receipt. A
 * missing, zero or unreadable date is skipped rather than read as 1970.
 */
function shipByOf(transactions: unknown[]): Date | null {
  let earliest: Date | null = null;
  for (const entry of transactions) {
    if (typeof entry !== "object" || entry === null) continue;
    const date = timeOf((entry as Record<string, unknown>).expected_ship_date);
    if (date && (earliest === null || date < earliest)) earliest = date;
  }
  return earliest;
}

/**
 * One receipt reduced to what this reader records, or null when the shape is unusable
 * (no receipt id, or no readable created or updated time).
 *
 * This is the boundary buyer data never crosses: only the fields named below are
 * read, so the receipt's `name`, `buyer_email`, `first_line`, `second_line`,
 * `city`, `state`, `zip`, `country_iso` and `formatted_address` are dropped here
 * and cannot be stored, logged or returned. A test compares the exact key set.
 */
export function normalizeReceipt(raw: unknown): EtsyOrder | null {
  if (typeof raw !== "object" || raw === null) return null;
  const receipt = raw as Record<string, unknown>;
  const receiptId = idOf(receipt.receipt_id);
  // Etsy's receipt carries both spellings of each timestamp.
  const createdAt = timeOf(receipt.create_timestamp ?? receipt.created_timestamp);
  const updatedAt = timeOf(receipt.update_timestamp ?? receipt.updated_timestamp);
  if (!receiptId || !createdAt || !updatedAt) return null;

  const status = typeof receipt.status === "string" ? receipt.status.trim() : "";
  const transactions = Array.isArray(receipt.transactions) ? receipt.transactions : [];
  const grandtotal = etsyMoneyOf(receipt.grandtotal);
  return {
    receiptId,
    status,
    action: actionOf(status),
    createdAt,
    updatedAt,
    totalPrice: grandtotal?.amount ?? null,
    currency: grandtotal?.currency ?? null,
    shipBy: shipByOf(transactions),
    lines: transactions
      .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
      .map((entry) => lineOf(entry, grandtotal?.currency ?? null))
      .filter((line): line is EtsyOrderLine => line !== null),
  };
}

/**
 * Every receipt Etsy changed at or after `minLastModified`, as an EtsyOrder.
 * Read-only: one GET per page of the shop's receipts and nothing else.
 *
 * There is no `max_last_modified`: the intake cursor never advances past the
 * window it was given, so reading a little past the window end only costs a
 * re-read, which the ledger key makes free.
 */
export async function* fetchEtsyOrders(
  client: EtsyClient,
  opts: { shopId: string; minLastModified: Date; pageSize?: number },
): AsyncGenerator<EtsyOrder> {
  const pageSize = Math.min(Math.max(opts.pageSize ?? MAX_PAGE_SIZE, 1), MAX_PAGE_SIZE);
  const path = `/shops/${encodeURIComponent(opts.shopId)}/receipts`;
  // Etsy's filter is in whole seconds: floor it so a receipt changed inside the
  // window's first second can't fall outside the window.
  const minLastModified = Math.floor(opts.minLastModified.getTime() / 1000);

  for (let page = 0, offset = 0; ; page++, offset += pageSize) {
    if (page >= MAX_PAGES) {
      // Unlike the listings import, an order poll can't treat a cut-off read as
      // partial and carry on: the cursor would advance past receipts nobody read.
      // Throwing leaves the cursor where it was, so the next poll retries the same
      // window. The message carries the shop id only, never a response body.
      throw new Error(`Etsy returned more than ${MAX_PAGES * pageSize} changed receipts for shop ${opts.shopId}; stopping without reading the rest.`);
    }
    const body = await client.get<{ results?: unknown }>(path, { min_last_modified: minLastModified, limit: pageSize, offset });
    const results = Array.isArray(body.results) ? body.results : [];
    for (const raw of results) {
      const order = normalizeReceipt(raw);
      // A receipt in an unreadable shape is skipped: intake marks nothing
      // removed, so an incomplete read costs nothing but that receipt.
      if (order) yield order;
    }
    if (results.length < pageSize) break;
  }
}
