# Receiving webhooks

A shop can have its orders announced to other systems: a packing tool, a spreadsheet, accounting. Stockroom sends an HTTP `POST` with a signed JSON message to an address you choose, shortly after something happens.

Messages follow the [Standard Webhooks](https://www.standardwebhooks.com/) specification, so its libraries can check them for you. The reasons behind the design are in [ADR 0024](adr/0024-outgoing-webhooks.md).

## Set it up

1. In the dashboard, open your organisation and go to **Webhooks** (owners and admins).
2. Enter the address of your receiver and choose its events. The address must start with `https://`, use the standard port, and be on the public internet. A shop can have 5.
3. Copy the **signing secret** (`whsec_…`). It is shown only once.
4. Open the endpoint and press **Send test event**. The result appears under "Deliveries".

## The message

```http
POST /stockroom HTTP/1.1
content-type: application/json
user-agent: Stockroom-Webhooks/1
webhook-id: msg_6b211bc714ce2de3a1784e04
webhook-timestamp: 1797331911
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=
```

```json
{
  "type": "order.paid",
  "timestamp": "2026-12-15T10:51:51.285Z",
  "version": 1,
  "shopId": "6b211bc314ce2de3a1784df8",
  "data": {
    "order": {
      "id": "6b211bc514ce2de3a1784dfe",
      "number": 1001,
      "source": "checkout",
      "status": "paid",
      "currency": "USD",
      "totalMinor": 1500,
      "lines": [
        {
          "variantId": "6b211bc414ce2de3a1784dfb",
          "productId": "6b211bc414ce2de3a1784dfa",
          "sku": "HOOK-1",
          "name": "Coat Hook",
          "title": "Brass",
          "unitPriceMinor": 750,
          "quantity": 2,
          "lineTotalMinor": 1500
        }
      ],
      "placedAt": "2026-12-15T10:50:12.004Z"
    },
    "previousStatus": "pending"
  }
}
```

| `type`            | When                                                                 |
| ----------------- | -------------------------------------------------------------------- |
| `order.created`   | an order was placed, by a customer or by staff                       |
| `order.paid`      | its payment was confirmed, or staff marked it paid                   |
| `order.fulfilled` | staff marked it fulfilled                                            |
| `order.cancelled` | it was cancelled, or its hold ran out                                |
| `order.refunded`  | its refund was confirmed                                             |
| `webhook.test`    | someone pressed "Send test event"; `data` holds only a short message |

- **Amounts** (`…Minor`) are whole numbers in the currency's smallest unit: `1500` in USD is $15.00, in JPY it is ¥1500.
- **The order is a snapshot** from the moment of the event. A message that arrives late still says what was true then.
- **There is no customer name or email address** in it. The order's `id` and `number` are enough to find the order in the dashboard.
- **New fields may appear** without notice: ignore what you don't know. `version` goes up only when a field changes its meaning or disappears.

## Check the signature

Anyone who knows your address can send to it. The signature proves that a message is from Stockroom and unchanged.

It is an HMAC-SHA256 over `<webhook-id>.<webhook-timestamp>.<body>`. The key is the part of the secret after `whsec_`, decoded from base64; the result is base64 too. Three things matter:

- Use the body **exactly as received**, before any JSON parsing.
- `webhook-signature` can hold **several signatures**, separated by spaces, while a secret is being replaced. One match is enough.
- Refuse a timestamp more than **5 minutes** off, so that a recorded message can't be used again later.

A complete receiver for Node, without packages:

```js
// receiver.mjs: WEBHOOK_SECRET=whsec_... node receiver.mjs
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const key = Buffer.from(process.env.WEBHOOK_SECRET.replace('whsec_', ''), 'base64');
const seen = new Set(); // In real life: a unique column in your database.

function isFromStockroom(headers, body) {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) < 5 * 60)) return false;
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest();
  return String(headers['webhook-signature'])
    .split(' ')
    .filter((signature) => signature.startsWith('v1,'))
    .map((signature) => Buffer.from(signature.slice(3), 'base64'))
    .some((given) => given.length === expected.length && timingSafeEqual(given, expected));
}

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString('utf8');

  if (!isFromStockroom(req.headers, body)) return res.writeHead(400).end('bad signature');
  if (!seen.has(req.headers['webhook-id'])) {
    seen.add(req.headers['webhook-id']);
    const event = JSON.parse(body);
    console.log(event.type, event.data.order?.number ?? '');
  }
  res.writeHead(204).end();
}).listen(4000);
```

## Answer

- **Any `2xx` within 10 seconds** means "received". Do long work afterwards.
- **Anything else is a failure,** redirects included: we don't follow them.
- **`410 Gone`** means "stop": the endpoint is turned off at once.

We keep the first 1 kB of your answer in the delivery log, where the shop's owners and admins can read it. Don't put secrets in it.

## Repeats, order and retries

- **The same message can arrive twice,** for example when your answer got lost. Its `webhook-id` is the same every time: remember the ids you have handled, and answer `2xx` to a repeat without acting on it. If two of your endpoints get the same event, they get the same id.
- **Messages can arrive out of order.** Compare `timestamp`, or look at `data.previousStatus`.
- **A failed delivery is tried 8 times over about 28 hours:** at once, then after about 5 seconds, 5 minutes, 30 minutes, 2, 5, 10 and 10 hours. A test event is tried only once.
- **After the last attempt it is marked "Failed".** You find these with the filter above the delivery list, and **Send again** starts over with the same id and content.
- **Three failed deliveries in a row turn the endpoint off.** The dashboard and the audit log say so. Events that happen while it is off are not sent later, so turn it on again soon after fixing your receiver.
- The delivery log is kept for 30 days.

## Replace the secret

Press **Replace secret** if it may have leaked, or as a routine. For 24 hours every message carries two signatures, one from each secret, so nothing is refused while you change over. After that only the new one counts. Replacing it twice within a day drops the oldest at once.

## Try it on your own machine

With Stockroom running locally and `WEBHOOKS_ALLOW_PRIVATE=true` in `apps/api/.env`, an endpoint may be `http://localhost:4000/`. The setting is for development only: the API refuses to start with it in production.
