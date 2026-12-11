/** Version 1 supports the US marketplace only. */
export const AMAZON_US_MARKETPLACE_ID = "ATVPDKIKX0DER";
export const AMAZON_NA_ENDPOINT = "https://sellingpartnerapi-na.amazon.com";
export const AMAZON_NA_AWS_REGION = "us-east-1";

export const SUPPORTED_AMAZON_MARKETPLACES = [AMAZON_US_MARKETPLACE_ID] as const;

/** SP-API notifications a consumer subscribes to for merchant-fulfilled stock. */
export const AMAZON_NOTIFICATION_TYPES = ["ORDER_CHANGE", "LISTINGS_ITEM_MFN_QUANTITY_CHANGE"] as const;

/** Orders API version in use; v0 operations are removed on 2027-03-27. */
export const AMAZON_ORDERS_API_VERSION = "2026-01-01";

/** searchOrders page size (API maximum). */
export const AMAZON_ORDERS_PAGE_SIZE = 100;

/** Datasets requested with orders: status and who fulfills it. Never buyer, recipient, payment or tax data. */
export const AMAZON_ORDERS_INCLUDED_DATA = ["FULFILLMENT"] as const;

/** Listings Items API version in use. */
export const AMAZON_LISTINGS_API_VERSION = "2021-08-01";

/** Listings Items API fulfillment channel code for merchant-fulfilled offers. */
export const MFN_FULFILLMENT_CHANNEL_CODE = "DEFAULT";
