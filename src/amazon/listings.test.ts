import { describe, expect, it } from "vitest";
import { fetchAmazonListings, normalizeListing } from "./listings.js";
import type { SpApiClient } from "./sp-api.js";

const mfnItem = {
  sku: "TEE-BLK-M",
  summaries: [{ marketplaceId: "ATVPDKIKX0DER", asin: "B0EXAMPLE1", itemName: "Logo Tee Black M", status: ["BUYABLE", "DISCOVERABLE"] }],
  attributes: {
    externally_assigned_product_identifier: [{ marketplace_id: "ATVPDKIKX0DER", type: "upc", value: "012345678905" }],
  },
  fulfillmentAvailability: [{ fulfillmentChannelCode: "DEFAULT", quantity: 7 }],
};

describe("normalizeListing", () => {
  it("reads ASIN, title, status, MFN quantity and barcode", () => {
    expect(normalizeListing(mfnItem)).toEqual({
      sku: "TEE-BLK-M",
      asin: "B0EXAMPLE1",
      title: "Logo Tee Black M",
      statuses: ["BUYABLE", "DISCOVERABLE"],
      fulfillmentType: "mfn",
      quantity: 7,
      barcode: "012345678905",
    });
  });

  it("marks FBA listings and doesn't report a merchant quantity for them", () => {
    const listing = normalizeListing({ sku: "TEE-BLK-M-FBA", fulfillmentAvailability: [{ fulfillmentChannelCode: "AMAZON_NA", quantity: 40 }] });
    expect(listing).toMatchObject({ fulfillmentType: "fba", quantity: null, asin: null, barcode: null, statuses: [] });
  });
});

describe("fetchAmazonListings", () => {
  it("requests summaries, attributes and availability, following nextToken", async () => {
    const calls: unknown[] = [];
    const pages = [
      { items: [mfnItem], pagination: { nextToken: "page-2" } },
      { items: [{ ...mfnItem, sku: "MUG-01" }], pagination: {} },
    ];
    const client: SpApiClient = {
      async get<T>(path: string, query?: unknown) {
        calls.push({ path, query });
        return pages.shift() as T;
      },
    };

    const skus: string[] = [];
    for await (const listing of fetchAmazonListings(client, "A2EXAMPLE1234")) skus.push(listing.sku);

    expect(skus).toEqual(["TEE-BLK-M", "MUG-01"]);
    expect(calls).toEqual([
      {
        path: "/listings/2021-08-01/items/A2EXAMPLE1234",
        query: { marketplaceIds: "ATVPDKIKX0DER", includedData: ["summaries", "attributes", "fulfillmentAvailability"], pageSize: 20, pageToken: undefined },
      },
      {
        path: "/listings/2021-08-01/items/A2EXAMPLE1234",
        query: { marketplaceIds: "ATVPDKIKX0DER", includedData: ["summaries", "attributes", "fulfillmentAvailability"], pageSize: 20, pageToken: "page-2" },
      },
    ]);
  });
});
