import type { ShopifyAdminClient } from "./admin-client.js";

// Validated against the Admin GraphQL schema. Page sizes keep query cost well under the 1,000-point limit.
export const SHOP_QUERY = /* GraphQL */ `
  query ChannelShop {
    shop {
      name
      myshopifyDomain
    }
  }
`;

export const LOCATIONS_QUERY = /* GraphQL */ `
  query ChannelLocations($after: String) {
    locations(first: 50, after: $after, includeInactive: false) {
      nodes {
        id
        name
        isActive
        fulfillsOnlineOrders
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

export const VARIANTS_QUERY = /* GraphQL */ `
  query ChannelVariants($after: String) {
    productVariants(first: 50, after: $after) {
      nodes {
        id
        sku
        barcode
        title
        product {
          id
          title
          status
        }
        inventoryItem {
          id
          tracked
          inventoryLevels(first: 10) {
            nodes {
              location {
                id
              }
              quantities(names: ["available"]) {
                name
                quantity
              }
            }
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

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

export interface ShopifyLocation {
  externalLocationId: string;
  name: string;
  isActive: boolean;
  fulfillsOnlineOrders: boolean;
}

export interface ShopifyVariantStock {
  externalLocationId: string;
  available: number;
}

export interface ShopifyVariant {
  externalVariantId: string;
  externalProductId: string;
  externalInventoryItemId: string;
  /** Trimmed; null when blank. Variants without a SKU can't be matched to marketplace listings. */
  sku: string | null;
  barcode: string | null;
  title: string;
  productStatus: string;
  tracked: boolean;
  stock: ShopifyVariantStock[];
}

export interface RawVariant {
  id: string;
  sku: string | null;
  barcode: string | null;
  title: string;
  product: { id: string; title: string; status: string };
  inventoryItem: {
    id: string;
    tracked: boolean;
    inventoryLevels: { nodes: { location: { id: string }; quantities: { name: string; quantity: number }[] }[] };
  };
}

export async function fetchShop(client: ShopifyAdminClient): Promise<{ name: string; domain: string }> {
  const data = await client.query<{ shop: { name: string; myshopifyDomain: string } }>(SHOP_QUERY);
  return { name: data.shop.name, domain: data.shop.myshopifyDomain };
}

export async function fetchLocations(client: ShopifyAdminClient): Promise<ShopifyLocation[]> {
  const locations: ShopifyLocation[] = [];
  let after: string | null = null;
  do {
    const data: { locations: { nodes: { id: string; name: string; isActive: boolean; fulfillsOnlineOrders: boolean }[]; pageInfo: PageInfo } } =
      await client.query(LOCATIONS_QUERY, { after });
    for (const node of data.locations.nodes) {
      locations.push({
        externalLocationId: node.id,
        name: node.name,
        isActive: node.isActive,
        fulfillsOnlineOrders: node.fulfillsOnlineOrders,
      });
    }
    after = data.locations.pageInfo.hasNextPage ? data.locations.pageInfo.endCursor : null;
  } while (after);
  return locations;
}

export function normalizeVariant(raw: RawVariant): ShopifyVariant {
  const sku = raw.sku?.trim() || null;
  const variantTitle = raw.title && raw.title !== "Default Title" ? raw.title : null;
  return {
    externalVariantId: raw.id,
    externalProductId: raw.product.id,
    externalInventoryItemId: raw.inventoryItem.id,
    sku,
    barcode: raw.barcode?.trim() || null,
    title: variantTitle ? `${raw.product.title} — ${variantTitle}` : raw.product.title,
    productStatus: raw.product.status,
    tracked: raw.inventoryItem.tracked,
    stock: raw.inventoryItem.inventoryLevels.nodes.map((level) => ({
      externalLocationId: level.location.id,
      available: level.quantities.find((q) => q.name === "available")?.quantity ?? 0,
    })),
  };
}

/** Every variant in the store, one page at a time. */
export async function* fetchVariants(client: ShopifyAdminClient): AsyncGenerator<ShopifyVariant> {
  let after: string | null = null;
  do {
    const data: { productVariants: { nodes: RawVariant[]; pageInfo: PageInfo } } = await client.query(VARIANTS_QUERY, { after });
    for (const node of data.productVariants.nodes) yield normalizeVariant(node);
    after = data.productVariants.pageInfo.hasNextPage ? data.productVariants.pageInfo.endCursor : null;
  } while (after);
}
