# Live email delivery setup

FutureChange supports direct email delivery through Resend. This is the recommended path for Master Owner enrollment and password-recovery OTPs.

## Required Render environment variables

Add these to the API service environment in Render:

- `RESEND_API_KEY`: the API key created in your Resend account. Keep it private; never commit it to GitHub or paste it into chat.
- `EMAIL_FROM`: a sender identity on a domain verified in Resend, for example `FutureChange Security <security@your-verified-domain>`.

The API reports email delivery as configured only when both values are present. Resend is used ahead of the legacy `EMAIL_DELIVERY_WEBHOOK_URL` adapter when both are configured.

## Resend account setup

1. Create/sign in to a Resend account.
2. Add a domain you control and complete the DNS verification records Resend provides.
3. Create an API key with permission to send email.
4. In Render, open the FutureChange API service, then Environment.
5. Add `RESEND_API_KEY` and `EMAIL_FROM` as secret/environment values, then save.
6. Redeploy the API service so the new environment is loaded.

A sender on an unverified domain will be rejected by Resend. The temporary Resend test sender is not a substitute for a production sender and may be restricted to verified recipients.

## Safe verification

- Open the FutureChange Master Owner recovery screen and confirm it reports email delivery configured.
- Request an OTP for the already-registered Master Owner email.
- Confirm the message arrives, check the code expiry, and complete a test recovery only when intentionally changing the password.
- Check Render logs for delivery errors, but never log or share the API key or OTP value.

This configuration enables real email delivery; it does not change the registered Master Owner email, password, PIN, recovery codes, database, or production account by itself.
