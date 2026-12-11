import { isWalmartNotFound, type WalmartClient } from "./client.js";

/**
 * Proves the credentials work: minting a token and one items call. Resolves,
 * or throws the client's error (WalmartAuthError for rejected credentials).
 */
export async function verifyWalmartConnection(client: WalmartClient): Promise<void> {
  try {
    await client.get("/v3/items", { limit: 1 });
  } catch (error) {
    if (isWalmartNotFound(error)) return;
    throw error;
  }
}
