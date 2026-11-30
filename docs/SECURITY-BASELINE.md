# Security baseline — requirements, not yet implemented

- Server-side authorization on every request; deny by default.
- Tenant/workspace isolation with automated negative tests.
- Strong password/session policy or managed identity provider; secure recovery.
- Secrets only in managed secret storage; never commit `.env`.
- Private object storage and short-lived signed URLs after authorization.
- Rate limiting, input validation, output encoding and audit events.
- Payment webhook signature verification and idempotency.
- Prompt-injection defenses for uploaded documents and retrieved content.
- AI tools must use scoped permissions; sensitive actions require human approval.
- Backups, restore drills, incident response and data deletion workflows.
