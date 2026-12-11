import { decimalStringOf, multiplyDecimalString } from "../money.js";
import { AMAZON_ORDERS_API_VERSION, AMAZON_ORDERS_INCLUDED_DATA, AMAZON_ORDERS_PAGE_SIZE } from "./constants.js";
import type { SpApiClient } from "./sp-api.js";

/** Amazon fulfillment statuses after payment is confirmed: the sale counts from here. */
export const COUNTED_ORDER_STATUSES = ["UNSHIPPED", "PARTIALLY_SHIPPED", "SHIPPED"] as const;

/** Amazon's cancelled fulfillment status. */
export const CANCELLED_ORDER_STATUS = "CANCELLED";

/**
 * What an Amazon fulfillment status means for Shopify stock. Amazon's status names
 * live with Amazon's reader, so the shared intake core takes the meaning and never
 * the vocabulary. An unknown status waits rather than counting.
 */
export function amazonOrderAction(status: string): "sale" | "cancel" | "none" {
  if (status === CANCELLED_ORDER_STATUS) return "cancel";
  return (COUNTED_ORDER_STATUSES as readonly string[]).includes(status) ? "sale" : "none";
}

/** SP-API money. v0's OrderTotal uses PascalCase; v2026-01-01's unitPrice uses camelCase. */
interface RawAmazonMoney {
  amount?: string;
  currencyCode?: string;
  Amount?: string;
  CurrencyCode?: string;
}

export interface AmazonOrderItem {
  orderItemId: string;
  sellerSku: string | null;
  asin: string | null;
  quantity: number;
  /** unitPrice x quantity; null when absent, malformed, or priced in a different currency than the order total. */
  price: string | null;
}

export interface AmazonOrder {
  orderId: string;
  /** `fulfillment.fulfillmentStatus`, e.g. PENDING, UNSHIPPED, SHIPPED, CANCELLED; "" when absent. */
  status: string;
  /** MERCHANT or AMAZON; null when absent. */
  fulfilledBy: string | null;
  createdTime: string;
  lastUpdatedTime: string;
  /**
   * From Orders API v0's OrderTotal. v2026-01-01, used for everything else on
   * this order, exposes no order total at all -- confirmed live, not assumed.
   * Null when v0 has no record of this order or its total is malformed.
   */
  totalPrice: string | null;
  currency: string | null;
  /**
   * Amazon's ship-by deadline: `fulfillment.shipByWindow.latestDateTime`, the
   * ISO 8601 string as Amazon sent it. Null when absent or not a readable
   * timestamp; never the window's earliest time or the delivery window.
   * Present on Amazon-fulfilled orders too if Amazon sends it: whether such
   * an order has a deadline for the seller is the consumer's call.
   */
  shipBy: string | null;
  items: AmazonOrderItem[];
}

export interface RawAmazonOrder {
  orderId: string;
  createdTime: string;
  lastUpdatedTime: string;
  fulfillment?: {
    fulfillmentStatus?: string;
    fulfilledBy?: string;
    shipByWindow?: { earliestDateTime?: string; latestDateTime?: string };
  };
  orderItems?: {
    orderItemId: string;
    quantityOrdered: number;
    product?: { sellerSku?: string; asin?: string; price?: { unitPrice?: RawAmazonMoney } };
  }[];
}

interface SearchOrdersResponse {
  orders?: RawAmazonOrder[];
  pagination?: { nextToken?: string };
}

/**
 * SP-API money, validated. Both halves must be usable together: a bare amount
 * with no currency cannot be stored in a column pair that requires each other.
 *
 * SP-API is not consistent about casing across API generations -- v0's
 * OrderTotal uses PascalCase, v2026-01-01's unitPrice uses camelCase -- so both
 * are accepted here rather than maintaining two near-identical parsers.
 */
function amazonMoneyOf(value: RawAmazonMoney | undefined): { amount: string; currency: string } | null {
  if (!value) return null;
  const amount = decimalStringOf(value.amount ?? value.Amount);
  const currencyRaw = value.currencyCode ?? value.CurrencyCode;
  const currency = typeof currencyRaw === "string" ? currencyRaw.trim().toUpperCase() : "";
  return amount !== null && currency !== "" ? { amount, currency } : null;
}

interface V0OrdersResponse {
  payload?: { Orders?: { AmazonOrderId?: string; OrderTotal?: RawAmazonMoney }[]; NextToken?: string };
}

/**
 * Order totals do not exist under v2026-01-01 at all -- confirmed by probing the
 * live API, not assumed. They come from the older Orders API v0 instead: one
 * batched list call per window, never one call per order. v0 operations are
 * scheduled for removal on 2027-03-27 (see AMAZON_ORDERS_API_VERSION); this is
 * the one piece of Amazon money that still needs v0.
 *
 * Pagination follows v0's documented shape: a page beyond the first is
 * requested with only the marketplace id and the token, since v0 rejects a
 * NextToken combined with the original filters. This has not been exercised
 * against the live API (the probing account has too few orders to paginate);
 * watch for a 400 naming NextToken if that ever shows up in production.
 *
 * This snapshot is taken once, before the v2026-01-01 orders are fetched. An
 * order that changes between the two calls can therefore be yielded with fresh
 * line items alongside a totalPrice from a moment earlier -- not misattributed
 * to the wrong order, just possibly stale within its own. That is inherent to
 * joining two independent snapshots and is not fixable by reordering the two
 * calls; the next poll corrects it.
 */
async function fetchV0OrderTotals(
  client: SpApiClient,
  options: { marketplaceId: string; lastUpdatedAfter: string; lastUpdatedBefore: string },
): Promise<Map<string, { amount: string; currency: string } | null>> {
  const totals = new Map<string, { amount: string; currency: string } | null>();
  let nextToken: string | undefined;
  do {
    const page: V0OrdersResponse = await client.get(
      "/orders/v0/orders",
      nextToken
        ? { MarketplaceIds: options.marketplaceId, NextToken: nextToken }
        : {
            MarketplaceIds: options.marketplaceId,
            LastUpdatedAfter: options.lastUpdatedAfter,
            LastUpdatedBefore: options.lastUpdatedBefore,
            MaxResultsPerPage: AMAZON_ORDERS_PAGE_SIZE,
          },
    );
    for (const row of page.payload?.Orders ?? []) {
      if (row.AmazonOrderId) totals.set(row.AmazonOrderId, amazonMoneyOf(row.OrderTotal));
    }
    nextToken = page.payload?.NextToken;
  } while (nextToken);
  return totals;
}

/**
 * A deadline Amazon sent, or null. A wrong deadline is worse than none, so only
 * a full ISO 8601 timestamp that parses is kept; `Date.parse` alone would read
 * "2026" or "1" as dates. The string is trimmed but otherwise passed through
 * untouched, as createdTime and lastUpdatedTime are.
 */
function shipByOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return /^\d{4}-\d{2}-\d{2}T/.test(text) && Number.isFinite(Date.parse(text)) ? text : null;
}

export function normalizeOrder(raw: RawAmazonOrder, total: { amount: string; currency: string } | null): AmazonOrder {
  return {
    orderId: raw.orderId,
    status: raw.fulfillment?.fulfillmentStatus ?? "",
    fulfilledBy: raw.fulfillment?.fulfilledBy ?? null,
    createdTime: raw.createdTime,
    lastUpdatedTime: raw.lastUpdatedTime,
    totalPrice: total?.amount ?? null,
    currency: total?.currency ?? null,
    // Read defensively: the raw type is a description of Amazon's response, not a guarantee.
    shipBy: shipByOf((raw.fulfillment?.shipByWindow as { latestDateTime?: unknown } | null | undefined)?.latestDateTime),
    items: (raw.orderItems ?? []).map((item) => {
      const unitPrice = amazonMoneyOf(item.product?.price?.unitPrice);
      // Amazon's unitPrice is per unit; the extended price is unitPrice x quantity.
      // A line priced in a currency that disagrees with the order total -- or an
      // order whose total is unknown at all -- yields null rather than a number
      // that might be silently wrong. Checking `total !== null` explicitly, rather
      // than folding it into `unitPrice.currency === (total?.currency ?? null)`,
      // means this stays correct even if amazonMoneyOf's own "currency is never
      // empty" guarantee is ever loosened -- no comparison against a marketplace
      // currency should depend on an invariant enforced two functions away.
      const price = unitPrice !== null && total !== null && unitPrice.currency === total.currency
        ? multiplyDecimalString(unitPrice.amount, item.quantityOrdered)
        : null;
      return {
        orderItemId: item.orderItemId,
        sellerSku: item.product?.sellerSku ?? null,
        asin: item.product?.asin ?? null,
        quantity: item.quantityOrdered,
        price,
      };
    }),
  };
}

/** Orders updated in a time window, with their items, for one marketplace (Orders API v2026-01-01 searchOrders, plus v0 for order totals). */
export async function* fetchAmazonOrders(
  client: SpApiClient,
  options: { marketplaceId: string; lastUpdatedAfter: string; lastUpdatedBefore: string },
): AsyncGenerator<AmazonOrder> {
  const totals = await fetchV0OrderTotals(client, options);
  let paginationToken: string | undefined;
  do {
    const page: SearchOrdersResponse = await client.get(`/orders/${AMAZON_ORDERS_API_VERSION}/orders`, {
      marketplaceIds: options.marketplaceId,
      lastUpdatedAfter: options.lastUpdatedAfter,
      lastUpdatedBefore: options.lastUpdatedBefore,
      includedData: [...AMAZON_ORDERS_INCLUDED_DATA],
      maxResultsPerPage: AMAZON_ORDERS_PAGE_SIZE,
      paginationToken,
    });
    for (const order of page.orders ?? []) yield normalizeOrder(order, totals.get(order.orderId) ?? null);
    paginationToken = page.pagination?.nextToken;
  } while (paginationToken);
}
