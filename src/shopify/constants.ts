/** Pin one stable Admin GraphQL version; bump deliberately each quarter. */
export const SHOPIFY_ADMIN_API_VERSION = "2026-07";

/** REST-style topic strings, e.g. for the legacy webhooks API. For registering subscriptions via the Admin GraphQL API, use the `WebhookSubscriptionTopic` enum values in `SHOPIFY_SUBSCRIPTION_TOPICS` (webhook-subscriptions.ts) instead. */
export const SHOPIFY_WEBHOOK_TOPICS = [
  "inventory_levels/update",
  "products/update",
  "products/delete",
  "locations/create",
  "locations/update",
  "app/uninstalled",
] as const;

/** Mandatory for public apps. */
export const SHOPIFY_COMPLIANCE_TOPICS = ["customers/data_request", "customers/redact", "shop/redact"] as const;

export function adminGraphqlUrl(shopDomain: string): string {
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shopDomain)) {
    throw new Error(`Invalid Shopify shop domain: ${shopDomain}`);
  }
  return `https://${shopDomain}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`;
}
