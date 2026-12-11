import type { ShopifyAdminClient } from "./admin-client.js";

// Validated against the 2026-07 Admin schema. 25 orders x 30 lines keeps the
// query cost at 750, under the 1,000-point limit.
export const ORDERS_QUERY = /* GraphQL */ `
  query ChannelOrders($query: String!, $after: String) {
    orders(first: 25, after: $after, query: $query, sortKey: UPDATED_AT) {
      nodes {
        id
        legacyResourceId
        name
        number
        sourceName
        sourceIdentifier
        tags
        createdAt
        updatedAt
        cancelledAt
        displayFinancialStatus
        displayFulfillmentStatus
        totalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
        channelInformation {
          channelDefinition {
            handle
            channelName
          }
        }
        lineItems(first: 30) {
          nodes {
            id
            sku
            name
            quantity
            originalTotalSet {
              shopMoney {
                amount
                currencyCode
              }
            }
            variant {
              id
            }
            product {
              id
            }
          }
          pageInfo {
            hasNextPage
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

const MAX_PAGES = 200;

type RawMoney = { shopMoney: { amount: string; currencyCode: string } };

export interface RawShopifyLineItem {
  id: string;
  sku: string | null;
  name: string;
  quantity: number;
  originalTotalSet: RawMoney;
  variant: { id: string } | null;
  product: { id: string } | null;
}

export interface RawShopifyOrder {
  id: string;
  legacyResourceId: string;
  name: string;
  number: number;
  sourceName: string | null;
  sourceIdentifier: string | null;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  cancelledAt: string | null;
  displayFinancialStatus: string | null;
  displayFulfillmentStatus: string | null;
  totalPriceSet: RawMoney;
  channelInformation: { channelDefinition: { handle: string; channelName: string } | null } | null;
  lineItems: { nodes: RawShopifyLineItem[]; pageInfo: { hasNextPage: boolean } };
}

export interface ShopifyOrderLine {
  lineId: string;
  /** Trimmed; null when blank. */
  sku: string | null;
  title: string;
  quantity: number;
  /** Extended price (unit price x quantity, before discounts) as a decimal string; null when malformed. */
  price: string | null;
  /** Variant GID, the same id listings carry as externalVariantId; null when the variant was deleted. */
  externalVariantId: string | null;
  /** Product GID; null when the product was deleted. */
  externalProductId: string | null;
}

/** A Shopify order with buyer data never requested. */
export interface ShopifyOrder {
  /** Numeric order id (legacyResourceId). */
  externalOrderId: string;
  /** The order number without the store's prefix, e.g. "1042" for "#1042" when the prefix is "#". */
  orderNumber: string;
  /** Display name, e.g. "#1042". */
  name: string;
  /** Where the order was created, e.g. "web", "pos", or a sales channel app's name. */
  sourceName: string | null;
  /** The order's ID on the platform that created it (e.g. TikTok's order ID); null when Shopify doesn't say. */
  sourceIdentifier: string | null;
  /**
   * The order's tags as Shopify sent them. Sales channel apps keep metadata here
   * (e.g. TikTok's "TikTokOrderID:<id>"), and some also write the buyer's name,
   * so read the tag you need and never store or log the list.
   */
  tags: string[];
  /** The sales channel's handle, e.g. "online_store"; null when Shopify doesn't say. */
  channelHandle: string | null;
  financialStatus: string | null;
  fulfillmentStatus: string | null;
  totalPrice: string | null;
  currency: string | null;
  createdAt: Date;
  updatedAt: Date;
  cancelledAt: Date | null;
  lines: ShopifyOrderLine[];
}

/** Shopify sent an order the connector can't read without guessing. */
export class ShopifyOrderShapeError extends Error {
  constructor(
    message: string,
    readonly externalOrderId: string | null,
  ) {
    super(message);
    this.name = "ShopifyOrderShapeError";
  }
}

function decimalOrNull(amount: string): string | null {
  return /^-?\d+(\.\d+)?$/.test(amount) ? amount : null;
}

export function normalizeShopifyOrder(raw: RawShopifyOrder): ShopifyOrder {
  if (raw.lineItems.pageInfo.hasNextPage) {
    throw new ShopifyOrderShapeError(`Order ${raw.name} has more than 30 lines; refusing to read it partially.`, raw.legacyResourceId);
  }

  return {
    externalOrderId: raw.legacyResourceId,
    orderNumber: String(raw.number),
    name: raw.name,
    sourceName: raw.sourceName,
    sourceIdentifier: raw.sourceIdentifier?.trim() || null,
    tags: raw.tags,
    channelHandle: raw.channelInformation?.channelDefinition?.handle ?? null,
    financialStatus: raw.displayFinancialStatus,
    fulfillmentStatus: raw.displayFulfillmentStatus,
    totalPrice: decimalOrNull(raw.totalPriceSet.shopMoney.amount),
    currency: raw.totalPriceSet.shopMoney.currencyCode,
    createdAt: new Date(raw.createdAt),
    updatedAt: new Date(raw.updatedAt),
    cancelledAt: raw.cancelledAt ? new Date(raw.cancelledAt) : null,
    lines: raw.lineItems.nodes.map((line) => ({
      lineId: line.id,
      sku: line.sku?.trim() || null,
      title: line.name,
      quantity: line.quantity,
      price: decimalOrNull(line.originalTotalSet.shopMoney.amount),
      externalVariantId: line.variant?.id ?? null,
      externalProductId: line.product?.id ?? null,
    })),
  };
}

/**
 * Every order last updated inside the window, oldest first. An order that
 * can't be read goes to onSkipped when given (the read keeps going);
 * otherwise it throws.
 */
export async function* fetchShopifyOrders(
  client: ShopifyAdminClient,
  window: { start: Date; end: Date },
  options: { onSkipped?: (error: ShopifyOrderShapeError) => void } = {},
): AsyncGenerator<ShopifyOrder> {
  const query = `updated_at:>='${window.start.toISOString()}' AND updated_at:<'${window.end.toISOString()}'`;
  let after: string | null = null;

  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
    const data: { orders: { nodes: RawShopifyOrder[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } =
      await client.query(ORDERS_QUERY, { query, after });

    for (const raw of data.orders.nodes) {
      try {
        yield normalizeShopifyOrder(raw);
      } catch (error) {
        if (error instanceof ShopifyOrderShapeError && options.onSkipped) {
          options.onSkipped(error);
          continue;
        }
        throw error;
      }
    }

    const { hasNextPage, endCursor } = data.orders.pageInfo;
    if (!hasNextPage || !endCursor) return;
    if (endCursor === after) throw new Error("Shopify repeated an orders cursor; paging is stuck.");
    after = endCursor;
  }

  throw new Error(`Shopify orders did not finish paging within ${MAX_PAGES} pages.`);
}
