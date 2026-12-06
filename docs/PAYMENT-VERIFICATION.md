# FutureChange Payment Verification

## Non-negotiable activation rule

A paid plan is activated only after the authenticated backend confirms the provider order ID, payment ID, amount, INR currency, and captured status against Razorpay's API. A browser redirect, user-entered UTR, screenshot, or webhook notification by itself is not payment proof.

## Supported modes

| Mode | Configuration | Behaviour |
|---|---|---|
| Local simulator | `PAYMENT_GATEWAY_MODE=sandbox`, no Razorpay credentials, `PAYMENT_SANDBOX_WEBHOOK_SECRET` | Generates clearly labelled synthetic sandbox orders/proofs. Never represents real money. |
| Razorpay test | `PAYMENT_GATEWAY_MODE=sandbox`, all three `rzp_test_` credentials | Creates real Razorpay test orders and verifies payments through Razorpay's API. Synthetic proof endpoint is disabled. |
| Razorpay live | `PAYMENT_GATEWAY_MODE=live`, all three `rzp_live_` credentials | Creates real orders and checks captured payment status with Razorpay. Production rejects test key IDs. |

The three Razorpay secrets are:
- `RAZORPAY_KEY_ID`
- `RAZORPAY_KEY_SECRET`
- `RAZORPAY_WEBHOOK_SECRET`

Store them only in the deployment secret manager or private server environment. Never commit them, place them in Vite variables, or send them in chat.

## Razorpay webhook

Configure the HTTPS webhook URL:

`https://YOUR_API_HOST/finance/webhooks/gateway`

Subscribe to:
- `payment.captured`
- `payment.failed`

Use the webhook secret from the same Razorpay mode as the API key pair. The API captures the original request bytes and validates `x-razorpay-signature` before accepting the payload. Captured webhook events are stored as pending verification; the backend then independently retrieves the payment from Razorpay before ledger posting and subscription activation. A webhook event alone never activates access.

If the customer closes checkout before the browser callback, the authenticated verification endpoint can reconcile an order using the payment ID recorded from the signed webhook. The provider API must still confirm the captured payment.

## Owner reporting

The Master Owner financial report is served by `GET /owner/finance/overview` and displays:
- verified subscription-payment count and revenue;
- pending subscription payments and all pending transactions;
- failed transactions;
- recent payment records and their verification timestamps;
- gateway and bank-verification adapter availability; and
- ledger balance status.

Pending payments are not included in verified subscription totals. The dashboard is a deterministic report of backend records; AI must summarize these records without overriding their verification status.

## Still blocked / release gates

- Bank-account ownership verification is a separate integration. `bank_verification_configured` remains false; no bank account is marked live-verified by this adapter.
- The browser checkout UI and end-to-end customer flow still require integration and test coverage.
- Webhook delivery, retries, duplicate event handling, refunds, and scheduled reconciliation need provider-account integration tests.
- A genuine Razorpay test account must be configured and exercised before considering the provider test stage complete.
- Live payments require independent security review, production secret configuration, reconciliation tests, and explicit Master Owner release approval.

Do not enable live payments or deploy this branch as production billing until every release gate is closed.
