# CUTCRAFT Payment Gateway

A Node.js gateway that creates UPI payment orders and checks Gmail for FamApp/FamPay payment notification emails. An order is marked paid only from a matching email fetched by the configured Gmail IMAP account. Browser redirects and Android/device webhook payloads are not payment evidence.

## Install and run

Requires Node.js 18 or newer and npm.

```sh
git clone https://github.com/king-man-design/CUTCRAFT-gateway.git
cd CUTCRAFT-gateway
npm install
cp .env.example .env
```

Edit `.env` and configure a random API key at least 32 characters long, along with the Supabase URL and server-only secret key:

```env
API_KEY=<random-secret-of-at-least-32-characters>
SUPABASE_URL=https://bvgwmwxkjkbtgainwehz.supabase.co
SUPABASE_SECRET_KEY=<server-only-supabase-secret>
```

Start the gateway:

```sh
npm start
```

The server listens on `PORT` (default `3000`). It refuses to start if `API_KEY` is missing or shorter than 32 characters, or if the Supabase URL/secret key is missing. Database errors are surfaced rather than silently ignored.

When upgrading an existing database, orders and transactions are preserved. Orders created before per-order tokens were introduced have no token hash, so their status/cancellation routes cannot be authorized with a newly issued token; review/fulfill those legacy orders administratively or let them expire.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port; default `3000`. |
| `API_KEY` | Server-to-server API key; required, at least 32 characters. Generate a random secret, for example with `openssl rand -hex 32`. |
| `UPI_ID` | Merchant UPI ID embedded in payment links. |
| `MERCHANT_NAME` | Merchant name embedded in payment links; default `CUTCRAFT`. |
| `ORDER_EXPIRY_MINUTES` | Pending order expiry duration; default `10`. |
| `MAX_ORDER_AMOUNT` | Maximum order amount in INR; default `100000`. |
| `GMAIL_USER` | Gmail account used by the IMAP poller. |
| `GMAIL_APP_PASSWORD` | Google App Password for that account. |
| `GMAIL_ALLOWED_SENDERS` | Comma-separated exact sender addresses and/or domains, e.g. `payments@example.com,@example.com`. Only messages from these envelope senders can be considered. Configure the actual FamApp payment-alert sender(s); no sender is trusted by default. |
| `EMAIL_POLL_SECONDS` | Gmail polling interval in seconds; default `10`. |
| `ALLOWED_ORIGINS` | Comma-separated exact browser origins, e.g. `https://store.example.com`. Empty means browser origins are not allowed. |
| `SUPABASE_URL` | Supabase project URL. |
| `SUPABASE_SECRET_KEY` | Supabase secret API key, used only by the backend. Never expose it in frontend code or commit a real value. |

Apply `supabase/migrations/20261225170000_gateway_supabase_persistence.sql` to the existing project before deploying this version. The migration only adds order/transaction fields needed to preserve the current API response and expiry behavior, plus an atomic payment-processing function; it does not drop, rename, or recreate tables and does not disable RLS.

The API key and Supabase secret are backend secrets: **never put them in browser JavaScript, a public storefront, or API responses**. `POST /api/orders` and administrative endpoints remain API-key protected for server-to-server use. Public storefronts can create orders through `POST /api/public/orders`, which performs the same server-side validation and is limited to 10 requests per client IP per 15-minute window. The browser receives only an order-specific token for that order's status and cancellation operations.

## Gmail IMAP setup

1. Use the Gmail account that receives your FamApp/FamPay payment alerts.
2. Enable 2-Step Verification on that Google account.
3. Create a Google App Password from the Google Account security settings. Use the generated password (spaces may be omitted) as `GMAIL_APP_PASSWORD`; do not use your normal Google password.
4. Set `GMAIL_USER` and `GMAIL_APP_PASSWORD` in the deployment environment, and set `GMAIL_ALLOWED_SENDERS` to the exact sender address or domain shown on genuine payment emails.
5. Confirm IMAP access is available for the account. The poller checks Gmail Inbox and Spam, and processes a message ID only once.

Email sender allowlisting is a conservative filter, not cryptographic payment confirmation. This gateway parses email notification content and does not validate bank settlement, DKIM, or a UPI provider API. Test with genuine payment emails and manually review ambiguous matches before fulfilling an order.

## Render deployment

1. Apply the Supabase migration above while preserving RLS.
2. Create a Render **Web Service** from this repository with the Node runtime. The default build command is `npm install`; set the start command to `npm start`.
3. Add the environment variables above in the Render dashboard. Use a strong randomly generated `API_KEY`, the Supabase URL and secret key, your UPI details, Gmail credentials, actual `GMAIL_ALLOWED_SENDERS`, and the exact `ALLOWED_ORIGINS` frontend URL(s), including `https://`.
4. Deploy and verify `GET /health`. Do not treat the health check or a redirect to the storefront as proof of payment.

## API

All amounts are INR, positive, limited to two decimal places, and capped by `MAX_ORDER_AMOUNT`.

### Create an order

`POST /api/public/orders` is for storefronts and does not require a private key. It is rate-limited and applies the same amount, metadata, and order-token validation. `POST /api/orders` remains restricted to trusted server-to-server callers with `x-api-key: <API_KEY>`.

```json
{
  "amount": 100,
  "uniquePaise": true,
  "note": "CUTCRAFT order"
}
```

The `201` response contains the order and `orderToken`. Save that token for the customer; it is returned once and only its SHA-256 hash is stored. Do not log or expose the token. `uniquePaise` defaults to `true`; the final amount never exceeds `MAX_ORDER_AMOUNT`.

### Check order status

`GET /api/orders/:orderId` requires `x-order-token: <orderToken>`.

### Cancel an order

`POST /api/orders/:orderId/cancel` requires the same order-specific `x-order-token` header.

### Administrative endpoints

`GET /api/orders` and `GET /api/transactions` require `x-api-key: <API_KEY>`.

### Health

`GET /health` is public and does not report payment status.

### Legacy Android notification webhook

`POST /api/webhook/notification` is retained for endpoint compatibility but returns `410 Gone`. Caller-submitted notification text must not mark orders paid. Payments are considered only from Gmail IMAP messages passing the configured sender allowlist.

## Testing

```sh
npm test
```

The tests cover API authentication, public order rate limiting, order-token behavior, amount validation, Supabase REST persistence with a mocked Supabase service, exact payment-reference matching, duplicate transaction references, and processed-email idempotency. They do not connect to the live Supabase project or Gmail and do not establish that live payment notifications are correctly parsed.
