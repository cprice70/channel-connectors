import type { ShopifyAdminClient } from "./admin-client.js";

export const WEBHOOK_CREATE_MUTATION = /* GraphQL */ `
  mutation ChannelWebhookCreate($topic: WebhookSubscriptionTopic!, $uri: String!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: { uri: $uri, format: JSON }) {
      webhookSubscription {
        id
        topic
        uri
      }
      userErrors {
        field
        message
      }
    }
  }
`;

/** GraphQL `WebhookSubscriptionTopic` enum names for the topics a consumer typically subscribes to. For the equivalent REST topic strings, see `SHOPIFY_WEBHOOK_TOPICS` in constants.ts. */
export const SHOPIFY_SUBSCRIPTION_TOPICS = [
  "INVENTORY_LEVELS_UPDATE",
  "PRODUCTS_UPDATE",
  "PRODUCTS_DELETE",
  "LOCATIONS_CREATE",
  "LOCATIONS_UPDATE",
  "APP_UNINSTALLED",
] as const;

/** Shopify only delivers webhooks to public HTTPS URLs, so local installs poll instead. */
export function canReceiveWebhooks(baseUrl: string): boolean {
  const url = new URL(baseUrl);
  return url.protocol === "https:" && !["localhost", "127.0.0.1"].includes(url.hostname);
}

export async function registerWebhooks(
  client: ShopifyAdminClient,
  callbackUrl: string,
): Promise<{ topic: string; ok: boolean; message?: string }[]> {
  const results: { topic: string; ok: boolean; message?: string }[] = [];
  for (const topic of SHOPIFY_SUBSCRIPTION_TOPICS) {
    const data = await client.query<{
      webhookSubscriptionCreate: { userErrors: { message: string }[] };
    }>(WEBHOOK_CREATE_MUTATION, { topic, uri: callbackUrl });
    const errors = data.webhookSubscriptionCreate.userErrors;
    // Re-registering the same topic and address is reported as an error but leaves a working subscription.
    const alreadyExists = errors.some((e) => /already been taken|already exists/i.test(e.message));
    results.push(errors.length === 0 || alreadyExists ? { topic, ok: true } : { topic, ok: false, message: errors.map((e) => e.message).join("; ") });
  }
  return results;
}
