# FutureChange Payment Verification

## Non-negotiable activation rule

A paid plan is activated only after the authenticated backend confirms the provider order ID, payment ID, amount, INR currency, and captured status against Razorpay's API. A browser redirect, user-entered UTR, screenshot, or webhook notification by itself is not payment proof.

## Supported modes

| Mode | Configuration | Behaviour |
|---|---|---|
| Local simulator | `PAYMENT_GATEWAY_MODE=sandbox`, no Razorpay credentials, `PAYMENT_SANDBOX_WEBHOOK_SECRET` | Generates clearly labelled synthetic sandbox orders/proofs. Never represents real money. |
| Razorpay test | `PAYMENT_GATEWAY_MODE=sandbox`, an `rzp_test_` API key ID, its API key secret, and a separately configured webhook signing secret | Creates real Razorpay test orders and verifies payments through Razorpay's API. Synthetic proof endpoint is disabled. A hosted test service may use `NODE_ENV=production` for secure server defaults while remaining in sandbox mode; test keys never enable live payments. |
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

### Duplicate and out-of-order webhook protection

Each signed Razorpay delivery is recorded in the tenant-scoped `payment_webhook_events` inbox before its payment-order state is changed. Razorpay's `x-razorpay-event-id` header is recorded as a delivery identifier, but it is not itself covered by the body HMAC. Therefore the database enforces uniqueness on both the provider/event ID and the SHA-256 hash of the exact signed request bytes. Exact-body replays remain deduplicated even if an intermediary changes the unsigned event-ID header; when the header is absent, the payload hash is also used as the deterministic event key. Retries do not repeat payment-state changes or duplicate audit entries.

The inbox stores only event metadata and a payload hash, not the raw payment payload. It is protected by forced row-level security. Reuse of an event ID with different payload/order data, or a captured event that conflicts with an already-associated payment ID, is flagged for review and rejected. A late `payment.failed` delivery cannot downgrade an order already carrying a captured payment ID into a failed state, and a captured delivery cannot reopen an already refunded or reversed order. Captured events remain pending until provider API confirmation.

## Owner reporting

The Master Owner financial report is served by `GET /owner/finance/overview` and displays:
- verified subscription-payment count and revenue;
- pending subscription payments and all pending transactions;
- failed transactions;
- recent payment records and their verification timestamps;
- gateway and bank-verification adapter availability; and
- ledger balance status.

Pending payments are not included in verified subscription totals. The dashboard is a deterministic report of backend records; AI must summarize these records without overriding their verification status.


## Customer checkout flow

Authenticated users can open **Plans & Billing**, select an active subscription plan, optionally enter a referral code, and create an idempotent payment order. With Razorpay credentials configured, the web client opens the hosted Razorpay Checkout script using the public key ID and provider order ID; the checkout callback is submitted to `POST /finance/payments/verify`. The server independently retrieves the payment from Razorpay and only then activates the subscription and credits eligible referral rewards.

When the API reports `sandbox_simulation_enabled: true`, the page offers only the local sandbox simulation path. This is a development-only test path, not a customer payment method. The API disables it when Razorpay test credentials are configured and in production. A closed checkout or delayed provider confirmation is shown as pending; the browser must never infer successful payment from a redirect or client-side callback alone.

## Still blocked / release gates

- Bank and UPI ownership verification are fail-closed. The API returns HTTP 503 until a real provider adapter is configured; synthetic sandbox references are never accepted as proof of ownership. RazorpayX Account Validation is a possible provider path, but Razorpay documents that it is available only for RazorpayX Lite, is not available in test mode, and requires source-IP allowlisting. The returned validation must be completed and its account/VPA status and registered beneficiary name must be checked before setting `verified`.
- Automated payouts remain disabled. `payout_provider_configured` is explicitly false, and the Master Owner settlement action returns HTTP 503 rather than generating a placeholder UTR or marking money paid. RazorpayX supports a separate test mode for payout flows; live payouts require RazorpayX onboarding/KYC, an allowlisted server IP, a funded business account, and explicit owner release approval.
- Provider-backed Razorpay refunds now use the payment refund API with a stable `X-Refund-Idempotency` key. The internal ledger and subscription are changed only after the provider returns a matching refund in `processed` status. A pending refund is stored as `refund_pending`; repeating the owner refund action fetches the provider refund status before finalizing. Failed or mismatched refunds do not reverse the ledger. Migration `016_financial_provider_refunds.sql` stores provider refund IDs and status.
- Scheduled reconciliation is not yet implemented. The owner refund action currently supports an explicit status re-check for an already-created refund, but there is no scheduled worker yet to reconcile all open payments, refunds, and payouts.
- A customer-facing Plans & Billing screen is now wired to create subscription orders, launch Razorpay Checkout when provider keys are configured, submit the provider callback to backend verification, and display pending versus verified outcomes.
- The local sandbox simulator is exposed to the UI only when the API explicitly reports `sandbox_simulation_enabled`; it is visibly labelled as synthetic and never represents a real charge.
- The browser checkout flow still requires automated browser coverage and a genuine Razorpay test-account run.
- Webhook deduplication, event collision handling, out-of-order event guards, and tenant isolation are implemented with PostgreSQL integration assertions; end-to-end delivery against a genuine Razorpay test account and scheduled reconciliation still need provider-account testing.
- A genuine Razorpay test account must be configured and exercised before considering the provider test stage complete.
- Live payments require independent security review, production secret configuration, reconciliation tests, and explicit Master Owner release approval.

Do not enable live payments or deploy this branch as production billing until every release gate is closed.


## RazorpayX payouts and beneficiary verification

The server-side RazorpayX adapter is implemented in `apps/api/src/razorpayx-provider.ts`. It uses RazorpayX Contacts, Fund Accounts, Account Validations and Payout APIs. The Master Owner withdrawal-processing endpoint now has a `submit_payout` action: it requires an already verified beneficiary with a stored provider fund-account ID, reserves a stable idempotency key and payload hash before calling the provider, submits or fetches the same payout on retry, and settles the double-entry ledger only when the provider returns `processed` with a UTR. Provider-confirmed failed/rejected/cancelled/reversed states trigger a compensating wallet-credit entry. Payout creation uses the documented `X-Payout-Idempotency` header; retries reuse the same key and exact amount/beneficiary/mode payload.

Required server-only secrets/configuration:
- `RAZORPAYX_KEY_ID`
- `RAZORPAYX_KEY_SECRET`
- `RAZORPAYX_SOURCE_ACCOUNT_NUMBER` (RazorpayX Customer Identifier or supported current-account source number, as specified for the merchant's activated product)
- `RAZORPAYX_WEBHOOK_SECRET`
- `RAZORPAYX_LIVE_PAYOUTS_ENABLED=true` (explicit owner-controlled activation gate)
- `RAZORPAYX_LIVE_VALIDATION_ENABLED=true` (explicit owner-controlled activation gate)\n- `RAZORPAYX_ACCOUNT_VALIDATION_PRODUCT=razorpayx_lite` (required only for the legacy Lite validation endpoint; do not set for a new merchant unless Razorpay explicitly activates that product)

These values must be stored only in the production secret manager. Never put them in browser/Vite variables, commit them, or send them in chat. The adapter remains unavailable when any required credential is missing, and outbound live payouts/validations remain disabled unless their separate activation flag is explicitly enabled.

Important provider eligibility constraints:
- RazorpayX payout APIs require the merchant's approved RazorpayX product, funding source and IP allowlisting. A payout is not complete when it is merely created: FutureChange must wait for a provider terminal status and provider UTR before settling the wallet hold.
- Razorpay's published legacy Account Validation API states that it is not available in test mode and that the legacy flow is limited to RazorpayX Lite. Its documentation also says RazorpayX Lite is not available to new merchants. New merchants must confirm the supported account-validation product and endpoint during onboarding; FutureChange must not infer that current-account onboarding automatically enables the legacy endpoint.
- The documented penny-drop flow can move a real small amount from the business funding source. The user must be told about any real verification transfer and the applicable fee before initiating it.
- A provider validation transaction with status `completed` is not by itself proof that an account is valid. FutureChange must inspect `validation_results.account_status`, the registered name and the name-match result before marking a beneficiary verified.

The schema migration `017_razorpayx_payout_reconciliation.sql` adds provider reference fields, payout idempotency tracking, provider webhook event storage and reconciliation run/discrepancy tables. It does not itself enable transfers or mark any beneficiary verified. The `submit_payout` action still cannot run until a beneficiary has a provider fund-account ID and verified status, the server secrets are provisioned, the source IP is allowlisted and the explicit live payout gate is enabled.

## Reconciliation and payout state rules

Provider webhooks must be signature-verified and deduplicated by provider event ID. Payouts in `queued`, `pending` or `processing` remain unsettled. Only a provider-confirmed terminal `processed` state with matching payout ID, amount, currency and UTR can settle a withdrawal. `reversed`, `failed`, `rejected` or `cancelled` require a verified provider state before reversing the wallet hold. The signed webhook endpoint `POST /finance/webhooks/razorpayx` now deduplicates provider events, checks the event against the stored withdrawal amount/reference/beneficiary, rejects stale or conflicting transitions, and posts settlement or reversal ledger entries only for matching provider-confirmed statuses. A scheduled reconciliation worker and live provider-account webhook delivery test are still required before this is production-complete.


## Master Owner business bank and UPI settings

The private Master Owner dashboard includes a **Business Bank & UPI Connection** section for saving masked business payout destinations and checking non-secret RazorpayX provider readiness. See [Master Owner Bank & UPI Connection](./MASTER-OWNER-BANK-UPI-CONNECTION.md) for the distinction between saved payout details and an actually approved bank/provider API connection.
