export type WalmartEnvironment = "production" | "sandbox";

/** API hosts per environment. Every path is under /v3, pinned. */
export const WALMART_HOSTS = Object.freeze<Record<WalmartEnvironment, string>>({
  production: "https://marketplace.walmartapis.com",
  sandbox: "https://sandbox.walmartapis.com",
});

/** Sent as WM_SVC.NAME on every request, as Walmart requires. */
export const WALMART_SERVICE_NAME = "Walmart Marketplace";

export const WALMART_ORDERS_PAGE_LIMIT = 200;
/** Conservative until the sandbox confirms Walmart's maximum for /v3/items. */
export const WALMART_ITEMS_PAGE_LIMIT = 50;
export const WALMART_INVENTORY_PAGE_LIMIT = 50;
/** Walmart stops paging an order query at 20,000 results without saying so: an observed/assumed limit, not documented. */
export const WALMART_ORDERS_RESULT_CAP = 20_000;
/** A pager that has not finished by this many pages is treated as incomplete. */
export const WALMART_MAX_PAGES = 500;

/**
 * Walmart returns only seller-fulfilled orders unless asked otherwise. Orders
 * fulfilled by Walmart (WFS) or a third party need shipNodeType `WFSFulfilled`
 * or `3PLFulfilled` requested explicitly.
 */
export const WALMART_DEFAULT_SHIP_NODE_TYPES = ["SellerFulfilled"] as const;

/**
 * How far back createdStartDate reaches on the first page of a read. Without
 * it, Walmart may default createdStartDate to 7 days back, which would hide
 * late changes to orders created earlier than that.
 */
export const WALMART_ORDER_HISTORY_DAYS = 180;
