# channel-connectors

Marketplace API clients for Amazon SP-API, Etsy Open API v3, Shopify Admin GraphQL and Walmart
Marketplace.

Reading is the main job: these clients fetch marketplace data and normalize it. Writes are
limited to setting a listing's quantity (`setAmazonQuantity`, `setEtsyQuantities`,
`setWalmartQuantity`) and registering Shopify webhook subscriptions (`registerWebhooks`).
Nothing here reads `process.env`, touches a database or logs. Callers pass configuration and
injectable `fetch` / `sleep` / `now`, and handle persistence, cursors and retries themselves.

## Install

Install from this repository at a release tag:

    npm install github:cprice70/channel-connectors#v0.9.1

The package builds itself on install, so the consuming project needs no extra setup. It is
ESM only and has no runtime dependencies.

## Usage

    import { createSpApiClient, createLwaTokenProvider } from "@cprice70/channel-connectors/amazon";
    import { createEtsyClient } from "@cprice70/channel-connectors/etsy";
    import { createShopifyAdminClient } from "@cprice70/channel-connectors/shopify";
    import { createWalmartClient, createWalmartTokenProvider } from "@cprice70/channel-connectors/walmart";

### Order money (0.2.0)

`AmazonOrder` and `EtsyOrder` carry `totalPrice` and `currency`; `AmazonOrderItem`
and `EtsyOrderLine` carry `price`. All are `string | null`.

- Amounts are **decimal strings**, never numbers, because consumers store them in
  NUMERIC columns and a float cannot represent 0.1 exactly.
- `price` is the **extended** price for the line, not the unit price. Both channels
  send a per-unit price and the reader multiplies it by the line quantity.
- `AmazonOrder.totalPrice` comes from Orders API v0, not v2026-01-01, which
  exposes no order total at all. One extra list call per poll window, never one
  per order.
- Null means the marketplace did not supply a usable value, or a line's currency
  disagreed with its order's. The readers never substitute zero: a wrong number
  cannot be detected downstream, a null can.

### Walmart (0.3.1)

Authenticates with the seller's own client ID and secret (client-credentials grant); there is no
OAuth redirect. `fetchWalmartListings` returns each listing's `quantity` (the seller-set
`inputQty`, summed across ship nodes) alongside `availableQuantity` (Walmart's sellable
`availToSellQty`, summed the same way); both are `null` when there is no readable inventory row.
Listings fall back to per-SKU `GET /v3/inventory` reads when the bulk `/v3/inventories` endpoint
is unavailable for the account, and in that mode report only `quantity`.

### Ship-by date (0.9.0)

`AmazonOrder`, `WalmartOrder` and `EtsyOrder` carry `shipBy`: the deadline the marketplace
itself sets for shipping the order. `ShopifyOrder` has none.

| Order | Type | Read from |
|---|---|---|
| `AmazonOrder.shipBy` | `string \| null` (ISO 8601, as Amazon sent it) | `fulfillment.shipByWindow.latestDateTime` |
| `WalmartOrder.shipBy` | `Date \| null` | `shippingInfo.estimatedShipDate` |
| `EtsyOrder.shipBy` | `Date \| null` | the earliest `expected_ship_date` across the receipt's transactions |

- It is an **instant, not a calendar day**. Each marketplace's seller site shows it as a
  "Ship by" date in the marketplace's own time zone: Amazon sends 11:59:59 PM Pacific and
  Etsy 11:59 PM Eastern on that day, while Walmart sends a cutoff earlier in the evening
  (US time). Compare it with the current time; do not truncate it to a UTC date.
- Null means the marketplace gave no usable deadline. The readers **never compute one** from
  the order date, handling time, processing days or the delivery window: a wrong deadline
  cannot be detected downstream, a null can.
- An unreadable value is null and the order is still returned. A deadline never makes a
  reader throw or skip an order.
- `AmazonOrder.shipBy` is not cleared for Amazon-fulfilled orders (`fulfilledBy: "AMAZON"`).
  The seller ships nothing on those, so a consumer listing its own deadlines should ignore it.
- Walmart's reader takes that one date out of `shippingInfo` and nothing else from it.
- No extra requests: each value is already in the response the reader fetches.

Each field was checked against live orders and the marketplace's seller site on 2026-12-01.
Walmart had no open order that day, so it was checked on ten past orders instead.

## License

[GNU Affero General Public License v3.0](LICENSE).
