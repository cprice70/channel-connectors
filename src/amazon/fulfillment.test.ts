import { describe, expect, it } from "vitest";
import { amazonOrderItemEventKey, listingFulfillmentType, orderFulfillmentType } from "./fulfillment.js";

describe("orderFulfillmentType", () => {
  it("recognizes merchant-fulfilled orders in both Orders API versions", () => {
    expect(orderFulfillmentType("MERCHANT")).toBe("mfn");
    expect(orderFulfillmentType("MFN")).toBe("mfn");
  });

  it("treats FBA and anything unexpected as fba so Shopify is never touched", () => {
    expect(orderFulfillmentType("AMAZON")).toBe("fba");
    expect(orderFulfillmentType("AFN")).toBe("fba");
    expect(orderFulfillmentType(undefined)).toBe("fba");
    expect(orderFulfillmentType("SOMETHING_NEW")).toBe("fba");
  });
});

describe("listingFulfillmentType", () => {
  it("classifies a DEFAULT-only listing as mfn", () => {
    expect(listingFulfillmentType([{ fulfillmentChannelCode: "DEFAULT" }])).toBe("mfn");
  });

  it("classifies an Amazon channel code as fba", () => {
    expect(listingFulfillmentType([{ fulfillmentChannelCode: "AMAZON_NA" }])).toBe("fba");
  });

  it("refuses to sync a listing that mixes both", () => {
    expect(
      listingFulfillmentType([{ fulfillmentChannelCode: "DEFAULT" }, { fulfillmentChannelCode: "AMAZON_NA" }]),
    ).toBe("fba");
  });

  it("treats a listing with no availability as fba", () => {
    expect(listingFulfillmentType([])).toBe("fba");
  });
});

describe("amazonOrderItemEventKey", () => {
  it("builds distinct keys for sale and cancel", () => {
    expect(amazonOrderItemEventKey("113-0000000-0000002", "10000000000001", "sale")).toBe(
      "amzn:order-item:113-0000000-0000002:10000000000001",
    );
    expect(amazonOrderItemEventKey("113-0000000-0000002", "10000000000001", "cancel")).toBe(
      "amzn:order-item:113-0000000-0000002:10000000000001:cancel",
    );
  });
});
