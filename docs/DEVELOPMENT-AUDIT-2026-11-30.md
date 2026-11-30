# FutureChange v0.2 — Development Audit (2026-11-30)

## Repository baseline

- Active repository: `mrianchi-wq/Futurechange-version0-2`.
- Baseline commit inspected: `8926ede00b11307313da3530d6013db98c0ea8df`.
- Working branch: `work/stage-2-ci-verification`.
- Original reference repository: `mrianchi-wq/FutureChange`; it remains unchanged.
- The original repository's `main` is behind its Stage 2 reference branch. The v0.2 repository contains additional application, security, database, and frontend work. Do not replace v0.2 with the older original main branch or copy files across without a path-by-path review.

## Verified implementation present in v0.2

- React + TypeScript web application and Fastify + TypeScript API.
- Argon2id password and Owner PIN hashing; opaque session cookies with server-side session records.
- Master Owner setup, login, recovery-code, scoped one-time action grants, and identity challenge routes.
- HTTP origin/CSRF checks, security response headers, and rate limiting.
- Workspace and organization onboarding, invitations, memberships, individual-owned private resources, and explicit data-access grants.
- Applicant-controlled, versioned advance-automation permissions with pause/revoke controls.
- Read-only job matching against approved and recently verified job sources.
- PostgreSQL migrations `001`–`016`, including restricted runtime-role setup, RLS policies, private resources, Owner identity challenges, and verified-email invitation enforcement.
- Automated API tests and PostgreSQL integration tests are present.

Presence in source is not equivalent to production readiness. No persistent production database, hosting, cloud resource, or deployment is configured.

**Latest completed verification (2026-11-30):** GitHub Actions completed successfully for commit `9343e482416244bf07ca71ecfb602dea1efcc9c3`: workspace type checks, API tests, API/web builds, all 16 migrations on disposable PostgreSQL 16, schema assertions, and PostgreSQL integration tests passed. Tests cover Master Owner role escalation attempts, agency-admin role restrictions, final-owner protection, invitation acceptance/revocation, and email verification before invitation acceptance using a test delivery provider. CI verifies only the disposable test environment, not a production database or deployment.

## First verification corrections applied on this branch

1. GitHub Actions now runs on pushes to `main` and `work/**`, on pull requests targeting `main`, and by manual dispatch.
2. The PostgreSQL CI migration loop now applies additive migrations `011` through `016`, including platform, membership, invitation actor, and verified-email controls.
3. Database assertions now require the Owner identity challenge table, phone identity columns, migration 011 through 016 tracking records, and a non-login restricted runtime role.
4. The README now describes the actual v0.2 repository status and the current working-branch model.
5. PostgreSQL integration tests verify creator workspace bootstrap under forced RLS and preserve concealed 404 responses for private resources that are not visible under an active grant.
6. Migration 014 applies forced RLS to platform roles, limits Master Owner bootstrap to the new owner identity, removes runtime role-update/delete privileges, restricts agency-admin role grants and invitations, protects the final active workspace owner, narrows writable membership/invitation columns, and blocks unimplemented workspace/organization mutations.
7. Migration 015 binds invitation acceptance to the matching verified account email and invitation revocation to an active workspace manager; integration tests reject managers accepting invitations on behalf of recipients.
8. Migration 016 adds a hashed, expiring account-email verification challenge; authenticated request/confirm endpoints verify ordinary account email ownership, invitation acceptance rejects unverified accounts, and the web onboarding view provides code request/confirmation controls. The integration test exercises code delivery and confirmation through a test provider.

## Security and product review queue

The following items remain for focused review; they are not yet confirmed vulnerabilities.

- Continue expanding PostgreSQL tests for pooled transaction-context cleanup and additional malformed/expired token edge cases.
- Review runtime database privileges on `app_users` and `owner_identity_challenges`: identity verification timestamps and OTP challenge records still need narrower database-level mutation/read controls before production. Current verification endpoints and RLS helper protect normal API flows, but broad legacy runtime grants mean this is not yet a hostile-SQL-proof boundary.
- Add end-to-end tests for Owner identity enrollment, OTP expiry/replay/lockout, contact changes, and recovery paths.
- Verify that the runtime database connection uses the restricted application role and never the migration/owner role in a deployed environment.
- Replace process-local rate limiting with a shared store before horizontal scaling.
- Configure and test secure email/SMS delivery before relying on verification or invitation workflows.
- The Job Application Agent does not submit applications yet. Submission workers, supported source integrations, submission-time quota checks, tracking, and notifications remain future work. Never bypass CAPTCHA, 2FA, or source-site security controls.
- Review all documentation for migration and implementation status drift.

## Approval and preservation boundaries

- Keep work on a reviewable branch; do not merge to `main` without explicit approval.
- Do not provision cloud resources, incur service costs, connect production credentials, or deploy without separate explicit approval.
- Do not apply migrations to a persistent or production database without separate explicit approval.
- Do not change approved product/commercial requirements without owner approval.
- The Master Owner must personally create and control the Master Owner password and Security PIN. Never ask for or store either secret in chat, and never generate or set them on the owner's behalf.
