export const ETSY_AUTHORIZE_URL = "https://www.etsy.com/oauth/connect";
export const ETSY_TOKEN_URL = "https://api.etsy.com/v3/public/oauth/token";
/** Etsy Open API v3. */
export const ETSY_API_BASE = "https://api.etsy.com/v3/application";

/**
 * Access for the connection, listings, quantity checks, order intake and quantity
 * updates. Etsy binds scopes to the token, so adding one means the seller reconnects.
 */
export const ETSY_SCOPES = ["shops_r", "listings_r", "listings_w", "transactions_r"] as const;

/** The scope a token needs to change listing quantities. */
export const ETSY_WRITE_SCOPE = "listings_w";

/** Etsy refresh tokens last 90 days; every refresh issues a new one. */
export const ETSY_REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * The most Etsy accepts as one offering's quantity. Unverified against Etsy's own
 * documentation: the Listings tutorial (https://developers.etsy.com/documentation/tutorials/listings/)
 * names no ceiling, and the `quantity` field in Etsy's OpenAPI document
 * (https://www.etsy.com/openapi/generated/oas/3.0.0.json) is an integer with no stated
 * maximum. 999 comes from third-party integrators reporting Etsy rejecting larger values
 * with "Quantity cannot be greater than 999" (e.g. https://help.nembol.com/troubleshooting/errors-with-listings/etsy-error-quantity-cannot-be-999/).
 * Planned quantities for Etsy are capped here.
 */
export const ETSY_MAX_QUANTITY = 999;
