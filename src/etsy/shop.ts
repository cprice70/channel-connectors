import type { EtsyClient } from "./client.js";

export interface EtsyOwnShop {
  userId: string;
  /** Null when the Etsy user has no shop. */
  shopId: string | null;
  shopName: string | null;
}

/** The shop owned by the user the access token belongs to (getMe, then getShop). */
export async function fetchEtsyOwnShop(client: EtsyClient): Promise<EtsyOwnShop> {
  const me = await client.get<{ user_id: number; shop_id?: number | null }>("/users/me");
  const userId = String(me.user_id);
  // Etsy doesn't document getMe for users without a shop; treat missing and null alike.
  if (me.shop_id === undefined || me.shop_id === null) return { userId, shopId: null, shopName: null };
  const shop = await client.get<{ shop_id: number; shop_name: string }>(`/shops/${me.shop_id}`);
  return { userId, shopId: String(me.shop_id), shopName: shop.shop_name };
}
