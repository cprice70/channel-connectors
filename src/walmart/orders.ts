import { decimalStringFromJsonNumber, sumDecimalStrings } from "../money.js";
import { isWalmartNotFound, type WalmartClient, type WalmartQuery } from "./client.js";
import {
  WALMART_DEFAULT_SHIP_NODE_TYPES,
  WALMART_MAX_PAGES,
  WALMART_ORDER_HISTORY_DAYS,
  WALMART_ORDERS_PAGE_LIMIT,
  WALMART_ORDERS_RESULT_CAP,
} from "./constants.js";
import { dateOf, listOf, recordOf, stringOf } from "./shape.js";

/** Walmart sent something the connector cannot read without guessing. */
export class WalmartShapeError extends Error {
  constructor(
    message: string,
    /** The order's purchaseOrderId, when it was readable; null when even that couldn't be read. */
    readonly purchaseOrderId: string | null = null,
  ) {
    super(message);
    this.name = "WalmartShapeError";
  }
}

export class WalmartResultCapError extends Error {
  constructor(readonly totalCount: number) {
    super(`Walmart matched ${totalCount} orders, more than the ${WALMART_ORDERS_RESULT_CAP} it pages through. Narrow the window.`);
    this.name = "WalmartResultCapError";
  }
}

export interface WalmartOrderLineStatus {
  status: string;
  quantity: number | null;
}

export interface WalmartOrderLine {
  lineNumber: string;
  sku: string | null;
  productName: string | null;
  /** Ordered quantity, from orderLineQuantity. */
  quantity: number;
  /**
   * Sum of the line's PRODUCT charges, excluding tax and shipping: the
   * extended line price. (per-line vs per-unit chargeAmount unverified;
   * confirm with the sandbox probe)
   */
  price: string | null;
  statuses: WalmartOrderLineStatus[];
  /** True when every status on the line is Cancelled. */
  cancelled: boolean;
  /** Sum of statusQuantity over statuses with status "Cancelled", ignoring null quantities. */
  cancelledQuantity: number;
  statusDate: Date | null;
}

/** A Walmart purchase order with buyer and address data removed. */
export interface WalmartOrder {
  purchaseOrderId: string;
  customerOrderId: string;
  orderDate: Date;
  /**
   * Walmart orders have no last-modified field: the latest of orderDate and
   * every line's statusDate. A refund that doesn't change a line's status
   * won't move this.
   */
  updatedAt: Date;
  shipNodeType: string | null;
  /**
   * Every charge on every line plus its tax. Null when any amount is
   * unreadable or currencies differ. Gross, before refunds.
   */
  totalPrice: string | null;
  currency: string | null;
  /**
   * Walmart's ship-by deadline, from `shippingInfo.estimatedShipDate`: the
   * instant behind the "Ship by" date Seller Center shows. Null when absent
   * or unreadable; never worked out from the order or delivery date.
   */
  shipBy: Date | null;
  lines: WalmartOrderLine[];
}

type Money = { amount: string | null; currency: string | null };

function moneyOf(value: unknown): Money {
  const money = recordOf(value);
  return { amount: decimalStringFromJsonNumber(money.amount), currency: stringOf(money.currency) };
}

/** A string or number that parses to a finite number, or null. Number(null) is 0, not a real quantity. */
function finiteNumberOf(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * A deadline Walmart sent, or null. Stricter than `dateOf`, because a wrong
 * deadline is worse than none: only a positive epoch-millisecond number or a
 * full ISO timestamp is read. `new Date("0")` is a valid date in the year
 * 2000, so a bare numeric string is refused rather than guessed at.
 */
function shipByOf(value: unknown): Date | null {
  if (typeof value === "number") return value > 0 ? dateOf(value) : null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value.trim())) return dateOf(value.trim());
  return null;
}

export function normalizeWalmartOrder(raw: unknown): WalmartOrder {
  const order = recordOf(raw);
  const purchaseOrderId = stringOf(order.purchaseOrderId);
  const customerOrderId = stringOf(order.customerOrderId);
  const orderDate = dateOf(order.orderDate);
  if (!purchaseOrderId || !customerOrderId || !orderDate) {
    throw new WalmartShapeError(
      `Walmart returned an order without a purchaseOrderId, customerOrderId or orderDate (PO ${purchaseOrderId ?? "unknown"}).`,
      purchaseOrderId,
    );
  }

  const everyAmount: Money[] = [];

  const lines = listOf(recordOf(order.orderLines).orderLine).map((rawLine): WalmartOrderLine => {
    const line = recordOf(rawLine);
    const lineNumber = stringOf(line.lineNumber);
    const quantity = Number(recordOf(line.orderLineQuantity).amount);
    if (!lineNumber || !Number.isSafeInteger(quantity) || quantity < 1) {
      throw new WalmartShapeError(`Walmart order ${purchaseOrderId} has a line without a line number or a whole quantity.`, purchaseOrderId);
    }

    const productAmounts: (string | null)[] = [];
    for (const rawCharge of listOf(recordOf(line.charges).charge)) {
      const charge = recordOf(rawCharge);
      const money = moneyOf(charge.chargeAmount);
      everyAmount.push(money);
      if (stringOf(charge.chargeType) === "PRODUCT") productAmounts.push(money.amount);

      const taxAmount = recordOf(charge.tax).taxAmount;
      if (taxAmount !== undefined && taxAmount !== null) everyAmount.push(moneyOf(taxAmount));
    }

    const statuses = listOf(recordOf(line.orderLineStatuses).orderLineStatus).map((rawStatus): WalmartOrderLineStatus => {
      const status = recordOf(rawStatus);
      return { status: stringOf(status.status) ?? "Unknown", quantity: finiteNumberOf(recordOf(status.statusQuantity).amount) };
    });

    const cancelledQuantity = statuses
      .filter((status) => status.status === "Cancelled")
      .reduce((sum, status) => sum + (status.quantity ?? 0), 0);

    const item = recordOf(line.item);
    return {
      lineNumber,
      sku: stringOf(item.sku),
      productName: stringOf(item.productName),
      quantity,
      price: productAmounts.length === 0 ? null : sumDecimalStrings(productAmounts),
      statuses,
      cancelled: statuses.length > 0 && statuses.every((status) => status.status === "Cancelled"),
      cancelledQuantity,
      statusDate: dateOf(line.statusDate),
    };
  });

  const currencies = new Set(everyAmount.map((money) => money.currency));
  const currency = currencies.size === 1 ? [...currencies][0]! : null;
  const totalPrice = everyAmount.length === 0 || currency === null ? null : sumDecimalStrings(everyAmount.map((money) => money.amount));
  const statusTimes = lines.flatMap((line) => (line.statusDate ? [line.statusDate.getTime()] : []));

  return {
    purchaseOrderId,
    customerOrderId,
    orderDate,
    updatedAt: new Date(Math.max(orderDate.getTime(), ...statusTimes)),
    shipNodeType: stringOf(recordOf(order.shipNode).type),
    totalPrice,
    currency: totalPrice === null ? null : currency,
    // The one key read out of shippingInfo. The buyer's details beside it are never touched.
    shipBy: shipByOf(recordOf(order.shippingInfo).estimatedShipDate),
    lines,
  };
}

/** One ship node type's full paged read, oldest page first. */
async function* readShipNodeOrders(
  client: WalmartClient,
  window: { start: Date; end: Date },
  shipNodeType: string,
  maxPages: number,
  onSkipped: ((error: WalmartShapeError) => void) | undefined,
): AsyncGenerator<WalmartOrder> {
  const historyFloor = window.end.getTime() - WALMART_ORDER_HISTORY_DAYS * 86_400_000;
  const createdStartDate = new Date(Math.min(window.start.getTime(), historyFloor)).toISOString();
  let path = "/v3/orders";
  let query: WalmartQuery | undefined = {
    lastModifiedStartDate: window.start.toISOString(),
    lastModifiedEndDate: window.end.toISOString(),
    createdStartDate,
    limit: WALMART_ORDERS_PAGE_LIMIT,
    productInfo: "false",
    shipNodeType,
  };

  let usedCursor: string | null = null;

  for (let page = 0; page < maxPages; page++) {
    let body: unknown;
    try {
      body = await client.get<unknown>(path, query);
    } catch (error) {
      // Only an empty first page is "no orders": Walmart answers a window that
      // matches nothing with 404 rather than an empty list. A 404 on a later
      // page means the cursor broke mid-read, which is a real error to surface.
      if (page === 0 && isWalmartNotFound(error)) return;
      throw error;
    }

    const list = recordOf(recordOf(body).list);
    const meta = recordOf(list.meta);
    if (page === 0 && typeof meta.totalCount === "number" && meta.totalCount > WALMART_ORDERS_RESULT_CAP) {
      throw new WalmartResultCapError(meta.totalCount);
    }

    const elements = recordOf(list.elements);
    if (!Array.isArray(elements.order)) {
      // A page-level break, not one bad order: this throws even when
      // onSkipped is set. totalCount === 0 is Walmart's genuine "nothing
      // here" answer; anything else missing the order list is unreadable.
      if (meta.totalCount !== 0) {
        throw new WalmartShapeError("Walmart's orders response has no order list", null);
      }
    } else {
      for (const raw of elements.order) {
        try {
          yield normalizeWalmartOrder(raw);
        } catch (error) {
          // Loud but not blocking, as fetchEtsyOrders is for an unreadable
          // receipt: one order in a page that can't be read shouldn't cost the
          // rest of the window. Without a handler the caller hasn't opted into
          // that trade-off, so the read still fails loudly by default.
          if (error instanceof WalmartShapeError && onSkipped) {
            onSkipped(error);
            continue;
          }
          throw error;
        }
      }
    }

    // nextCursor is a ready-made query string for the next page.
    const next = stringOf(meta.nextCursor);
    if (next && next === usedCursor) {
      throw new Error("Walmart repeated an orders cursor; paging is stuck.");
    }
    if (!next) return;
    usedCursor = next;
    path = `/v3/orders${next.startsWith("?") ? next : `?${next}`}`;
    query = undefined;
  }

  throw new Error(`Walmart orders did not finish paging within ${maxPages} pages.`);
}

/**
 * Every order last modified inside the window, oldest page first, across
 * every ship node type requested. Walmart answers a window with no orders
 * with 404 rather than an empty list, on the first page of each type's read.
 */
export async function* fetchWalmartOrders(
  client: WalmartClient,
  window: { start: Date; end: Date },
  options: {
    maxPages?: number;
    /** Defaults to seller-fulfilled only; pass WFSFulfilled / 3PLFulfilled to include those too. */
    shipNodeTypes?: readonly string[];
    /**
     * Called instead of throwing when one order in a page can't be normalized.
     * Loud but not blocking: the read keeps going and the caller decides how
     * to surface the skip.
     */
    onSkipped?: (error: WalmartShapeError) => void;
  } = {},
): AsyncGenerator<WalmartOrder> {
  const maxPages = options.maxPages ?? WALMART_MAX_PAGES;
  const shipNodeTypes = options.shipNodeTypes ?? WALMART_DEFAULT_SHIP_NODE_TYPES;

  for (const shipNodeType of shipNodeTypes) {
    yield* readShipNodeOrders(client, window, shipNodeType, maxPages, options.onSkipped);
  }
}
