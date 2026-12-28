# spapi-local

A local mock of Amazon's Selling Partner API (SP-API), for developing and testing without a seller account.

It reads [Amazon's own API models](https://github.com/amzn/selling-partner-api-models) and serves every operation in them, close to 400, with the request checks and rate limits they describe. The operations most integrations depend on also remember things: ship an order and it becomes `SHIPPED`, request a report and it moves from `IN_QUEUE` to `DONE`.

For most APIs, including Orders, [Amazon's sandbox](https://developer-docs.amazon/sp-api/docs/sp-api-sandbox) returns fixed answers to fixed requests. Use spapi-local when you need data that changes, or failures you can cause on purpose. Use Amazon's sandbox for a final check against the real service.

## Start

You need Node.js 22.18 or later.

```sh
git clone https://github.com/adincer/spapi-local.git
cd spapi-local
npm install
npm start
```

The server listens on `http://127.0.0.1:4000` with four listed products and ten sample orders. Any access token works:

```sh
curl -H 'x-amz-access-token: test' \
  'http://127.0.0.1:4000/orders/2026-01-01/orders?createdAfter=2020-01-01T00:00:00Z&includedData=FULFILLMENT'
```

Add options after `--`, for example `npm start -- --port 5000 --db data.sqlite`. `npm start -- --help` lists them all.

## Connect your client

Replace two addresses:

| Real | Local |
| --- | --- |
| `https://sellingpartnerapi-na.amazon.com` (or `-eu`, `-fe`) | `http://127.0.0.1:4000` |
| `https://api.amazon.com/auth/o2/token` | `http://127.0.0.1:4000/auth/o2/token` |

The token endpoint accepts any client id, secret and refresh token. **Don't send real credentials.** Nothing here needs them.

<details>
<summary>Amazon's JavaScript SDK</summary>

The SDK's automatic login always calls Amazon, so set a token yourself:

```js
import { Orders_v2026SpApi as Orders } from '@amazon-sp-api-release/amazon-sp-api-sdk-js';

const client = new Orders.ApiClient('http://127.0.0.1:4000');
client.applyXAmzAccessTokenToRequest('test');
const { orders } = await new Orders.SearchOrdersApi(client).searchOrders({ createdAfter: '2020-01-01T00:00:00Z' });
```

</details>

<details>
<summary>python-amazon-sp-api</summary>

```python
from sp_api.api import OrdersV20260101
from sp_api.auth import AccessTokenClient

class LocalLogin(AccessTokenClient):
    scheme = "http://"
    host = "127.0.0.1:4000"

client = OrdersV20260101(
    credentials=dict(refresh_token="r", lwa_app_id="c", lwa_client_secret="s"),
    auth_token_client_class=LocalLogin,
)
client.endpoint = "http://127.0.0.1:4000"
orders = client.search_orders(createdAfter="2020-01-01T00:00:00Z").payload["orders"]
```

</details>

## What it does

**Operations with behaviour**

| API | Operations |
| --- | --- |
| Orders v2026-01-01 | search with filters and paging, get, cancel |
| Orders v0 | `confirmShipment`, including split shipments. The deprecated reads show the same orders |
| Catalog Items 2022-04-01 | get, and search by keyword, ASIN, SKU or barcode |
| Product Pricing v0 and 2022-05-01 | your prices, all offers, Buy Box, featured offer expected price |
| Product Fees v0 | estimates that match what shipments are charged |
| Listings Restrictions 2021-08-01 | the restrictions you set |
| Product Type Definitions 2020-09-01 | the rules you set, which listings must then follow |
| Reports 2021-06-30 | create, get, list, cancel, download, schedules |
| Feeds 2021-06-30 | upload, create, get, list, cancel, download the result. `JSON_LISTINGS_FEED` changes your listings |
| Listings Items 2021-08-01 | put, patch, delete, get, search, validation preview |
| FBA Inventory v1 | summaries, plus the three sandbox operations that add stock |
| Finances 2024-06-19 and v0 | transactions, balances, summaries, event groups |
| Transfers 2024-06-01 | payouts, expected payouts, on-demand payouts, payment methods |
| Sales v1 | order metrics by hour, day, week, month or year in any time zone |
| Shipping v2 and v1 | rates, labels, tracking, cancelling, collection forms, carrier accounts |
| Merchant Fulfillment v0 | eligible services, labels, refunds |
| Easy Ship 2022-03-23 | time slots, scheduling one or many orders, package status |
| Data Kiosk 2023-11-15 | queries that finish with the rows you set |
| Notifications v1 | destinations, subscriptions with event filters, test notifications |
| Messaging v1 | messages an order allows, sending each type, buyer locale |
| Messaging 2026-04-20 | automation configurations |
| Solicitations v1 | review requests, once per order and only in the allowed days |
| Uploads 2020-11-01 | upload destinations for message attachments |
| Tokens 2021-03-01 | restricted data tokens |

**Everything else** checks your request against the model and answers with Amazon's example, or with a body built from the schema when there is no valid example. These answers don't change. The `x-spapi-local-source` response header tells you which kind you got: `stateful`, `sandbox-match`, `model-example` or `generated`.

**Money** follows from shipments. A shipped unit posts its price minus fees, stays deferred for 7 days, and is paid out at the end of a 14-day period. Move the clock forward to see it happen. The fees are simple defaults, 15% referral and 3.50 per FBA unit, and you can change them. Set them before you create orders:

```sh
curl localhost:4000/_local/finance -d '{"referralRate":0.08,"fbaFeePerUnit":4.1,"deferralDays":7,"settlementDays":14}'
curl localhost:4000/_local/transactions -d '{"type":"ServiceFee","amount":-25}'
```

**Products** come from your listings and orders. One SKU keeps one ASIN everywhere. Add what a listing can't say, such as other sellers' offers. The cheapest new offer wins the Buy Box:

```sh
curl localhost:4000/_local/products -d '{"sellerSku":"MUG-BLUE-350","brand":"Acme","salesRank":120,"offers":[{"sellerId":"RIVAL","price":13.9,"fulfilledBy":"AMAZON"}]}'
```

**Shipping** uses an invented carrier with invented prices. Buying a label ships the order, and the parcel moves as the clock does. Labels are real PDF, PNG or ZPL files marked as tests. To lose a parcel:

```sh
curl -X PUT localhost:4000/_local/deliveries/LOCAL123456789012 -d '{"outcome":"Lost"}'
```

**Data Kiosk** doesn't run your GraphQL. Set what a query returns:

```sh
curl localhost:4000/_local/query-results -d '{"match":"salesAndTrafficByAsin","rows":[{"childAsin":"B000000001"}]}'
```

**Notifications** go to a local list instead of SQS or EventBridge. Subscribe as you would with Amazon, then read what was sent from `GET /_local/notifications`, or from `mock.notifications` in JavaScript. The mock sends `ORDER_CHANGE`, `TRANSACTION_UPDATE`, `LISTINGS_ITEM_STATUS_CHANGE`, `LISTINGS_ITEM_MFN_QUANTITY_CHANGE`, `REPORT_PROCESSING_FINISHED`, `FEED_PROCESSING_FINISHED` and `DATA_KIOSK_QUERY_PROCESSING_FINISHED` by itself. You can send any other type by hand:

```sh
curl localhost:4000/_local/notifications -d '{"type":"PRICING_HEALTH"}'
```

**Rate limits** use the rate and burst in each operation's documentation. `searchOrders` allows 20 calls, then one about every three minutes, so expect real 429s. Turn them off with `--rate-limits off`, or refill 100 times faster with `--rate-limits 100`. Some models state no limit, and those operations are never throttled.

**Access tokens** from the token endpoint expire after an hour of server time. Add `--strict-auth` to refuse tokens from anywhere else.

**Mistakes** are pointed out in an `x-spapi-local-warning` header, such as a misspelled query parameter or a call Amazon has deprecated.

## Cause problems on purpose

Control the server over HTTP from any language:

```sh
# The next two getOrder calls return 429
curl localhost:4000/_local/faults -d '{"type":"throttle","operation":"getOrder","times":2}'

# This report type never finishes
curl localhost:4000/_local/report-templates -d '{"reportType":"GET_MERCHANT_LISTINGS_ALL_DATA","outcome":"STUCK"}'

# Jump ahead, so tokens expire and reports complete
curl localhost:4000/_local/clock -d '{"advance":"61m"}'
```

| Endpoint | Purpose |
| --- | --- |
| `POST /_local/orders` | Place an order. All fields are optional: `orderId`, `marketplaceId`, `fulfilledBy`, `status`, `createdTime`, `programs`, `items` |
| `PUT /_local/orders/{orderId}/status` | Move an order to another status |
| `POST /_local/products` | Add or change a product: `asin` or `sellerSku`, `title`, `brand`, `productType`, `identifiers`, `salesRank`, `offers`, and `data` for catalog data in Amazon's format, such as `images` |
| `POST /_local/product-types` | Set the `schema` for a `productType`. A schema downloaded from Amazon works |
| `POST`, `DELETE /_local/restrictions` | Add a restriction for an `asin`, or clear them all |
| `POST /_local/finance` | Set fee rates and payout timing |
| `POST /_local/transactions` | Add a refund, charge or adjustment: `amount`, and optionally `type`, `orderId`, `marketplaceId`, `description`, `postedDate` |
| `GET`, `DELETE /_local/notifications` | Read or clear the last 1,000 notifications sent to your destinations |
| `POST /_local/notifications` | Send a notification of any `type` to its subscribers. Uses Amazon's example unless you give a `payload` |
| `GET /_local/messages` | Buyer messages and review requests that were sent |
| `POST /_local/report-templates` | Set the `content`, `gzip` and `outcome` (`DONE`, `FATAL`, `CANCELLED`, `STUCK`) for a `reportType` |
| `POST /_local/feed-templates` | The same for a `feedType`. A feed whose template has `content` isn't applied |
| `POST /_local/query-results` | Set the `rows` or `outcome` for Data Kiosk queries that contain the text in `match` |
| `PUT /_local/deliveries/{trackingId}` | End a delivery as `Delivered`, `Lost`, `Undeliverable`, `Rejected` or `DeliveryAttempted` |
| `POST /_local/faults` | Add a fault: `throttle`, `expired-token`, `server-error`, `unavailable`, `latency` or `disconnect`. Optional: `operation`, `times`, `after`, `delay`. An operation name such as `getOrder` covers every API that has one; `orders_2026-01-01.getOrder` picks one |
| `GET`, `DELETE /_local/faults` | List or clear faults |
| `POST /_local/clock` | Move time forward |
| `GET /_local/requests` | The last 1,000 API requests, for assertions |
| `GET /_local/operations` | Every operation, with its limit and whether it is stateful |
| `POST /_local/reset` | Start over |

## Use it inside JavaScript tests

The package isn't on npm yet. Install it from a clone with `npm install ../spapi-local` after running `npm run build` there.

```js
import { startSpapiLocal } from 'spapi-local';

const mock = await startSpapiLocal({ now: '2026-03-01T00:00:00Z' });
const { orderId } = mock.placeOrder({ items: [{ sellerSku: 'MUG', quantity: 2 }] });
mock.addFault({ type: 'server-error', operation: 'getOrder', times: 1 });

// Point your code at mock.url, then check what it did.
console.log(mock.requests);
await mock.stop();
```

With a fixed `now` and `seed`, every run produces the same ids and dates.

## Where it differs from Amazon

The models describe requests and responses, not behaviour. These parts are our interpretation:

- Error codes and wording for 403, 429 and 5xx follow what developers have reported publicly. The messages for broken business rules are our own.
- Changes show up immediately. A cancelled order is `CANCELLED` at once, and new orders appear in searches without Amazon's two-minute delay.
- Money is simplified. There is one account type, no tax, no account-level reserve and no 48-hour delay before events appear. Payout dates count from a fixed calendar, not from when an account opened.
- Listings are checked only against product types that you gave a schema. Other types accept anything.
- The catalog holds only products that you added, listed or sold. The 2020-12-01 catalog version still returns Amazon's examples.
- Amazon doesn't publish how it picks the Buy Box. Here it is the lowest price with shipping. Other sellers exist only if you add them.
- Any merchant-fulfilled order can use Easy Ship, in every marketplace. Cancelling a label refunds it but doesn't take back the shipment of the order.
- Data Kiosk checks only that a query's braces match, not its fields.
- Only `JSON_LISTINGS_FEED` is applied. Other feed types are accepted and change nothing.
- Amazon doesn't publish which buyer messages an order allows, so those rules are our guess. Delivery is assumed on the last promised day.
- Notification filters by marketplace and order change type work. Filter expressions and aggregation are stored but ignored.
- Reports contain a placeholder until you set a template.
- Roles and restricted data tokens aren't enforced.
- The deprecated Orders v0 reads work until Amazon [removes them on 27 March 2027](https://developer-docs.amazon/sp-api/docs/sp-api-deprecations). Every answer carries a warning header.

The server has no real authentication, so keep it on your machine. It listens on `127.0.0.1` unless you change `--host`.

## Staying up to date

Every Monday a [workflow](.github/workflows/update-models.yml) compares `models/` with Amazon's repository. When something changed, it opens a pull request that lists new, removed and changed operations, fields and limits, along with the test result. New fields and limits need no code. New behaviour does.

Run `npm run models:sync` to do the same by hand.

## Contributing

Issues and pull requests are welcome, especially where the mock behaves differently from the real API. Please leave out real order data, tokens and seller ids.

`npm test` runs the tests, and `npm run typecheck` checks types. Behaviour lives in [`src/handlers`](src/handlers), one file per API.

## License

[Apache 2.0](LICENSE). The files in `models/` are Amazon's, under the same license. This is an independent project, not affiliated with or endorsed by Amazon.
