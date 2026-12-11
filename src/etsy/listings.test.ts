import { describe, expect, it, vi } from "vitest";
import { EtsyApiError, type EtsyClient, type EtsyQuery } from "./client.js";
import { fetchEtsyListings, type EtsyListingVariation, type EtsySkippedListing } from "./listings.js";

interface FakeOffering {
  quantity?: number;
  is_enabled?: boolean;
  is_deleted?: boolean;
}
interface FakeProduct {
  product_id: number;
  sku?: string | null;
  is_deleted?: boolean;
  offerings?: FakeOffering[];
  property_values?: { property_name?: string; values?: string[] }[];
}
interface FakeListing {
  listing_id: number;
  title?: string | null;
  url?: string | null;
  inventory?: { products?: FakeProduct[] } | null;
}

const offering = (quantity: number, overrides: Partial<FakeOffering> = {}): FakeOffering => ({ quantity, is_enabled: true, is_deleted: false, ...overrides });
const product = (id: number, overrides: Partial<FakeProduct> = {}): FakeProduct => ({
  product_id: id,
  sku: `SKU-${id}`,
  is_deleted: false,
  offerings: [offering(4)],
  property_values: [],
  ...overrides,
});
const listing = (id: number, overrides: Partial<FakeListing> = {}): FakeListing => ({
  listing_id: id,
  title: `Listing ${id}`,
  url: `https://www.etsy.com/listing/${id}`,
  inventory: { products: [product(id * 10)] },
  ...overrides,
});

/** Pages `listings[state]` by the requested limit and offset; `inventory` answers the per-listing fallback. */
function fakeClient(routes: { listings?: Record<string, FakeListing[]>; inventory?: Record<string, () => unknown> } = {}) {
  const get = vi.fn(async (path: string, query?: EtsyQuery): Promise<unknown> => {
    if (path === "/shops/555001/listings") {
      const all = routes.listings?.[String(query?.state)] ?? [];
      const offset = Number(query?.offset ?? 0);
      const limit = Number(query?.limit ?? 100);
      return { count: all.length, results: all.slice(offset, offset + limit) };
    }
    const inventory = /^\/listings\/(\d+)\/inventory$/.exec(path);
    if (inventory) {
      const route = routes.inventory?.[inventory[1]!];
      if (!route) throw new Error(`unexpected inventory ${path}`);
      return route();
    }
    throw new Error(`unexpected get ${path}`);
  });
  const probe = vi.fn(async (): Promise<void> => {
    throw new Error("fetchEtsyListings must never probe");
  });
  const client: EtsyClient = { get: get as unknown as EtsyClient["get"], probe };
  return { get, probe, client };
}

async function collect(variations: AsyncGenerator<EtsyListingVariation>): Promise<EtsyListingVariation[]> {
  const out: EtsyListingVariation[] = [];
  for await (const variation of variations) out.push(variation);
  return out;
}

describe("fetchEtsyListings", () => {
  it("pages both states with inventory included and stops on a short page", async () => {
    const fake = fakeClient({ listings: { active: [listing(1), listing(2), listing(3)], sold_out: [listing(4)] } });

    const variations = await collect(fetchEtsyListings(fake.client, { shopId: "555001", pageSize: 2 }));

    expect(variations.map((v) => v.listingId)).toEqual(["1", "2", "3", "4"]);
    expect(variations.map((v) => v.state)).toEqual(["active", "active", "active", "sold_out"]);
    expect(fake.get.mock.calls).toEqual([
      ["/shops/555001/listings", { state: "active", limit: 2, offset: 0, includes: "Inventory" }],
      ["/shops/555001/listings", { state: "active", limit: 2, offset: 2, includes: "Inventory" }],
      ["/shops/555001/listings", { state: "sold_out", limit: 2, offset: 0, includes: "Inventory" }],
    ]);
    expect(fake.probe).not.toHaveBeenCalled();
  });

  it("falls back to the per-listing inventory call when the page omits inventory", async () => {
    const fake = fakeClient({
      listings: { active: [listing(1, { inventory: null }), listing(2)] },
      inventory: { "1": () => ({ products: [product(11, { sku: "FROM-FALLBACK" })] }) },
    });

    const variations = await collect(fetchEtsyListings(fake.client, { shopId: "555001", states: ["active"] }));

    expect(variations.map((v) => v.sku)).toEqual(["FROM-FALLBACK", "SKU-20"]);
    expect(fake.get).toHaveBeenCalledWith("/listings/1/inventory");
  });

  it("counts only enabled, undeleted offerings and drops deleted products", async () => {
    const fake = fakeClient({
      listings: {
        active: [
          listing(1, {
            inventory: {
              products: [
                product(11, { offerings: [offering(3), offering(4)] }),
                product(12, { offerings: [offering(9, { is_enabled: false })] }),
                product(13, { offerings: [offering(5, { is_deleted: true })] }),
                product(14, { is_deleted: true }),
                product(15, { offerings: [] }),
              ],
            },
          }),
        ],
      },
    });

    const variations = await collect(fetchEtsyListings(fake.client, { shopId: "555001", states: ["active"] }));

    expect(variations.map((v) => [v.productId, v.quantity])).toEqual([
      ["11", 7],
      ["12", 0],
      ["13", 0],
      ["15", 0],
    ]);
  });

  it("appends the variation's values to the title and keeps a blank SKU blank", async () => {
    const fake = fakeClient({
      listings: {
        active: [
          listing(1, {
            title: "Mug",
            inventory: {
              products: [
                product(11, {
                  sku: "  MUG-BLUE-L  ",
                  property_values: [
                    { property_name: "Color", values: ["Blue"] },
                    { property_name: "Size", values: ["Large"] },
                  ],
                }),
                product(12, { sku: "   ", property_values: [{ property_name: "Color", values: ["Red"] }] }),
                product(13, { sku: null }),
              ],
            },
          }),
        ],
      },
    });

    const variations = await collect(fetchEtsyListings(fake.client, { shopId: "555001", states: ["active"] }));

    expect(variations).toEqual([
      { listingId: "1", productId: "11", sku: "MUG-BLUE-L", title: "Mug — Blue, Large", state: "active", quantity: 4, url: "https://www.etsy.com/listing/1" },
      { listingId: "1", productId: "12", sku: "", title: "Mug — Red", state: "active", quantity: 4, url: "https://www.etsy.com/listing/1" },
      { listingId: "1", productId: "13", sku: "", title: "Mug", state: "active", quantity: 4, url: "https://www.etsy.com/listing/1" },
    ]);
  });

  it("imports a listing with no variations from its single offering", async () => {
    const fake = fakeClient({
      listings: {
        active: [
          listing(9, {
            title: "Poster",
            inventory: { products: [{ product_id: 90, sku: "POSTER", offerings: [{ quantity: 12, is_enabled: true, is_deleted: false }] }] },
          }),
        ],
      },
    });

    await expect(collect(fetchEtsyListings(fake.client, { shopId: "555001", states: ["active"] }))).resolves.toEqual([
      { listingId: "9", productId: "90", sku: "POSTER", title: "Poster", state: "active", quantity: 12, url: "https://www.etsy.com/listing/9" },
    ]);
  });

  it("reports and skips a listing whose inventory can't be read, and keeps going", async () => {
    const fake = fakeClient({
      listings: { active: [listing(1, { inventory: undefined }), listing(2)] },
      inventory: {
        "1": () => {
          throw new EtsyApiError(404, "Listing not found");
        },
      },
    });
    const skipped: EtsySkippedListing[] = [];

    const variations = await collect(fetchEtsyListings(fake.client, { shopId: "555001", states: ["active"], onSkippedListing: (s) => skipped.push(s) }));

    expect(variations.map((v) => v.listingId)).toEqual(["2"]);
    expect(skipped).toEqual([{ listingId: "1", reason: "Listing not found" }]);
  });

  it("reports and skips a listing when the inventory fallback has no products array", async () => {
    const fake = fakeClient({
      listings: { active: [listing(1, { inventory: undefined }), listing(2)] },
      inventory: { "1": () => ({}) },
    });
    const skipped: EtsySkippedListing[] = [];

    const variations = await collect(fetchEtsyListings(fake.client, { shopId: "555001", states: ["active"], onSkippedListing: (s) => skipped.push(s) }));

    expect(variations.map((v) => v.listingId)).toEqual(["2"]);
    expect(skipped).toEqual([{ listingId: "1", reason: expect.any(String) }]);
  });

  it("caps the pages read per state and reports the cut-off state as skipped", async () => {
    // A short timeout so an uncapped loop fails fast instead of hanging the run.
    // Always returns exactly one full page, so an uncapped loop never stops.
    const get = vi.fn(async (path: string, query?: EtsyQuery): Promise<unknown> => {
      if (path !== "/shops/555001/listings") throw new Error(`unexpected get ${path}`);
      const offset = Number(query?.offset ?? 0);
      return { results: [listing(offset + 1)] };
    });
    const client: EtsyClient = { get: get as unknown as EtsyClient["get"], probe: vi.fn() };
    const skipped: EtsySkippedListing[] = [];

    const variations = await collect(
      fetchEtsyListings(client, { shopId: "555001", states: ["active"], pageSize: 1, onSkippedListing: (s) => skipped.push(s) }),
    );

    expect(variations.length).toBe(200);
    expect(skipped).toEqual([{ listingId: expect.stringContaining("active"), reason: expect.any(String) }]);
  }, 5000);
});
