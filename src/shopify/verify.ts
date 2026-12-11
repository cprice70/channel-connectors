import type { ShopifyAdminClient } from "./admin-client.js";

export const VERIFY_QUERY = /* GraphQL */ `
  query ChannelVerify {
    shop {
      name
      myshopifyDomain
    }
    currentAppInstallation {
      accessScopes {
        handle
      }
    }
  }
`;

/**
 * Proves the app can reach the store and reports what it was granted, so a
 * caller can refuse to connect when a required scope is missing.
 */
export async function verifyShopifyConnection(client: ShopifyAdminClient): Promise<{ name: string; domain: string; scopes: string[] }> {
  const data = await client.query<{
    shop: { name: string; myshopifyDomain: string };
    currentAppInstallation: { accessScopes: { handle: string }[] };
  }>(VERIFY_QUERY);
  return {
    name: data.shop.name,
    domain: data.shop.myshopifyDomain,
    scopes: data.currentAppInstallation.accessScopes.map((scope) => scope.handle),
  };
}
