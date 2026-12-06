# Master Owner Business Bank & UPI Connection

The Master Owner dashboard now contains **Business Bank & UPI Connection** under the private Master Owner administration screen.

## What the screen does

- Saves a business bank account through the existing authenticated finance API. Account numbers are encrypted server-side; the browser receives only a masked number.
- Saves a business UPI ID through the existing authenticated finance API.
- Lists saved destinations and their actual backend verification status.
- Shows non-secret RazorpayX readiness flags: API credentials, source account number, webhook secret, live payout activation and legacy validation activation.
- Requires the Master Owner Security PIN before adding a business payout destination.

## Important distinction

A saved bank account or UPI ID is a **payout destination**, not a bank connection or a source-of-funds mandate. Saving a UPI ID does not authorize FutureChange to debit that UPI account, and an IFSC/account number does not grant the app permission to initiate transfers.

For automatic payouts, the business must separately onboard a supported payout provider or a bank that offers an approved corporate payout API. The source current account is linked and approved through that provider/bank's business onboarding process. The provider's API credentials, source account identifier and webhook secret must be provisioned as server-side deployment secrets; they must never be entered into a public browser form or committed to Git.

## Current provider configuration

RazorpayX readiness is reported without returning secret values. The required server-side environment variables are:

- `RAZORPAYX_KEY_ID`
- `RAZORPAYX_KEY_SECRET`
- `RAZORPAYX_SOURCE_ACCOUNT_NUMBER`
- `RAZORPAYX_WEBHOOK_SECRET`
- `RAZORPAYX_LIVE_PAYOUTS_ENABLED` (must remain false until owner release)
- `RAZORPAYX_LIVE_VALIDATION_ENABLED` (only where the exact verification product is approved)
- `RAZORPAYX_ACCOUNT_VALIDATION_PRODUCT` (legacy `razorpayx_lite` gate only)

The current legacy account-validation integration is not a universal new-merchant verification option. Do not mark a bank or UPI destination verified unless an approved provider response is received and persisted. The existing verification endpoints remain fail-closed when a suitable live verification product is not configured.

## What remains external

This screen does not complete bank/provider onboarding, KYC, IP allowlisting, account funding, or live provider testing. Those require the business's chosen bank/provider and its approval. No money movement is enabled by saving a destination. The payout activation gate remains separate.
