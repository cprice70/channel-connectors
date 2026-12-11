/** The marketplaces this package speaks to. Consumers model their own wider channel sets. */
export type ConnectorChannel = "amazon" | "etsy" | "shopify" | "walmart";

/** Amazon fulfillment classification: merchant-fulfilled or Fulfilled by Amazon. */
export type FulfillmentType = "mfn" | "fba";
