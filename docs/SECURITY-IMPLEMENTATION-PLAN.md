# FutureChange — Stage 2 security foundation

**Status:** Development implementation and automated verification are in progress on `stage-2-security-foundation`. This branch is not production-ready. No production database, hosting, or deployment has been configured.

## Approved security requirements

- Individuals own their career profiles, resumes, and private documents.
- Agencies/businesses control their recruitment records, clients, notes, and vacancies.
- Linking an individual to an organization does not transfer ownership.
- Agency access to individual-owned data requires explicit, revocable, purpose-bound permission.
- Agency A must never access Agency B's records.
- Platform roles are separate from workspace membership roles.
- Master Owner administration does not silently grant unrestricted access to individual-owned private content.
- Owner and administrative actions are audited.
- The user personally creates and controls the Master Owner password and Security PIN. Neither may be generated, requested, stored, or set by an assistant or developer.

## Current branch implementation

### Authentication and sessions

- One-time Master Owner bootstrap route guarded by private `OWNER_SETUP_TOKEN` deployment configuration.
- Owner-selected password hashed with Argon2id.
- Email/password login with generic failure responses and dummy Argon2 verification for unknown accounts.
- Random opaque session tokens; only SHA-256 digests are stored.
- HttpOnly, SameSite=Strict session cookies; Secure in production.
- Server-side session lookup, expiry, logout and revocation.
- Basic per-route IP rate limiting. The current limiter is process-local and is not sufficient for horizontally scaled production.

### Master Owner Security PIN

- Separate PIN credential stored only as an Argon2id hash.
- Owner-only PIN enrollment, with password reauthentication before setup.
- PIN status endpoint and web setup/verification screen.
- PIN verification requires a defined action scope.
- Successful verification issues a random five-minute, single-use grant in an HttpOnly cookie. Only its SHA-256 digest is stored.
- Grants are bound to the exact active session-token digest and requested scope.
- `consumeOwnerActionGrant(pool, request, reply, requiredScope)` locks and rechecks the active session inside a transaction, then atomically consumes an unused, unexpired grant.
- Logout revokes outstanding grants and clears the grant cookie.
- Grant success/failure and PIN setup/verification events are audited.

**Enforcement status:** The existing Master Owner security mutations now consume a fresh `owner.security.manage` grant before changing the Security PIN, changing the Owner password, regenerating offline recovery codes, or revoking another login session. Viewing the Owner security audit also consumes a fresh grant. The web interface requests a new PIN verification before these actions. Future platform-administration mutations (settings, accounts, organizations, monitoring, billing, and data-access administration) must call `consumeOwnerActionGrant` with their exact scope before those routes are implemented or exposed. PIN verification is not a universal authorization barrier for routes that do not explicitly enforce it.

### Tenant onboarding routes

- Added authenticated `GET /workspaces`, listing only the current user's personal workspace and workspaces where the user has an active membership.
- Added authenticated `POST /organizations`, creating the organization, corresponding workspace, and initial active owner membership in one transaction.
- The authenticated user ID is derived from the verified server-side session; request-supplied user IDs are ignored.
- Organization creation is rate-limited and audited.
- Workspace owners/admins can issue invitations under role restrictions; owners alone can invite workspace admins.
- Invitees must authenticate with an account email matching the invitation. Existing membership records are not silently reactivated.
- Owners/admins can revoke pending invitations. Role-change and membership-removal endpoints remain future work.

### Tenant transaction context

- Added `withUserTransaction(pool, authenticatedUserId, operation)`.
- It validates the authenticated user UUID, starts a transaction, sets `app.current_user_id` with parameterized transaction-local `set_config(..., true)`, executes work on the same client, commits/rolls back, and releases the client.
- The authenticated user ID must come from the verified server-side session, never from request body or headers.
- Tenant-scoped code must use the provided transaction client for every query; it must not fall back to unscoped `pool.query`.

This helper is used by workspace listing, organization creation, invitations, invitation acceptance/revocation and individual data-access grant operations. RLS policies have not yet been enabled. The RLS rollout constraints and test matrix are documented in `docs/TENANT-ISOLATION-ROLLOUT.md`.

## Database migrations

The branch contains additive migrations:

1. `001_initial_foundation.sql` — users, organizations, workspaces, memberships, explicit data-access grants.
2. `002_security_foundation.sql` — password hashes, sessions, platform roles, audit events.
3. `003_owner_security_pin.sql` — Owner PIN hash and failed-attempt lockout state.
4. `004_owner_action_grants.sql` — hashed, session-bound, scoped, single-use Owner action grants.
5. `005_workspace_invitations.sql` — expiring, revocable, email-bound invitations with hashed tokens.
6. `006_job_application_foundation.sql` — applicant-owned, versioned advance-automation permissions, application records and status/activity events.
7. `007_job_matching_catalog.sql` — reviewed job-source registry and vacancy catalogue for read-only applicant matching.
8. `008_owner_password_recovery.sql` — one-time offline Master Owner recovery-code digests.

A GitHub Actions PostgreSQL service job has been added to apply these migrations to a disposable PostgreSQL 16 database and assert that the expected security tables and single-active-Owner index exist. This CI database is ephemeral and is not a user or production database.

## Automated verification

The GitHub Actions workflow `.github/workflows/security-foundation.yml` runs:
- workspace TypeScript checks;
- API tests;
- API and web production builds;
- disposable PostgreSQL migration and schema assertions.

At the latest verified run recorded in this plan's 2026-11-29 update (GitHub Actions run 46273676498), all 44 API tests passed, TypeScript checks passed, API and web production builds passed, and the PostgreSQL 16 CI job applied the current migrations including 008 to an ephemeral database and passed the schema assertions. This run verifies commit `ac3fba106c8e2024ebd83fdb03d5d17364abaab1` only; it does not represent a persistent or production database.

## Workspace invitations and individual data permissions

- Added a dedicated workspace-invitations table with email binding, a seven-day expiry, revocation and acceptance timestamps, a unique pending-invitation constraint, and SHA-256 token digests only.
- Workspace owners can invite admins, members and viewers. Workspace admins can invite members and viewers, but cannot grant admin access.
- Invitation acceptance requires an authenticated account whose verified email matches the invited email. Existing membership records are not silently reactivated.
- Owners and admins can revoke pending invitations. Invitation creation, acceptance, denial and revocation are audited.
- The raw 256-bit invitation token is returned once to the authorized inviter for secure sharing. No email delivery provider is configured; do not share tokens in public channels.
- Individuals can explicitly grant an organization access to a specified resource for a stated purpose, optionally with an expiry. Individuals can list and revoke only their own grants.
- The authenticated user's ID is always used as the grant owner; caller-supplied identity fields do not change ownership.
- These grant routes record consent but do not yet expose private documents to organizations. Resource-serving routes must separately enforce active, matching, purpose-bound grants.

## Applicant-controlled AI job application permission foundation

- Product owner approved advance permission (Option B): an applicant may authorize bounded automatic submissions in advance rather than approving every application individually.
- Migration 006 stores versioned permission scope, approved profile version, daily/weekly limits, expiry and active/paused/revoked/expired state. It also creates applicant-owned application and status-event tables.
- Authenticated API routes now list permission history, create a permission only with the current consent version and explicit confirmation, pause an active permission, and revoke an active or paused permission.
- Permission ownership is derived only from the verified session. Grant/pause/revoke operations are audited. A unique partial index permits at most one active permission per applicant; stale expired active permissions are transitioned before a new grant is created.
- The API foundation does not yet submit applications. Applicant-facing settings UI, matching/eligibility engine, quota enforcement at submission time, worker/queue, supported job-source integration, application tracking endpoints and notifications remain unimplemented.
- No persistent database has been migrated and no external job-board credentials or integrations have been configured.

## Remaining security work

1. Add successful-path, replay, expiry and concurrency tests for the protected Owner credential/security routes; the current route-level negative test confirms that missing PIN grants block the three credential mutations.
2. Implement controlled membership role changes/removal and secure email delivery for invitations; current invite creation, acceptance and revocation are in place.
3. Add PostgreSQL integration tests for PIN lockout concurrency, grant expiry/revocation, session revocation and audit records.
4. Design and implement RLS only after a restricted application DB role is designed. The application role must not own protected tables and must not have `BYPASSRLS`. Do not add permissive placeholder policies.
5. Connect explicit access grants to private-resource serving routes before enabling policies that depend on them.
6. Add dedicated route-level and concurrency/replay tests for Master Owner password change, recovery-code regeneration and recovery consumption. Offline recovery codes are implemented; an email-based reset-token flow is not configured or required by the current offline recovery design.
7. Add session rotation after authentication/privilege changes and a complete CSRF/origin strategy.
8. Replace process-local rate limiting with a shared production store only after infrastructure approval.
9. Complete a security review and recovery/restore tests.

## RLS and tenant-isolation guardrails

Before enabling RLS on tenant-owned tables:
- derive the user UUID from a verified server-side session;
- execute each tenant-scoped operation in one transaction using `withUserTransaction`;
- use a restricted application DB role without table ownership or `BYPASSRLS`;
- apply both `USING` and `WITH CHECK` policies;
- authorize organization records through active workspace membership;
- keep personal workspace data controlled by its individual owner;
- require a current, unrevoked, purpose-bound `data_access_grants` record for agency access to individual-owned documents;
- ensure platform role alone does not grant access to personal documents.

Required negative tests:
- Agency A cannot select, insert, update, or delete Agency B records.
- A user cannot access another individual's personal workspace.
- An agency cannot access an individual's private data without a matching active grant.
- Revoked/expired grants immediately deny access.
- Request-supplied user or organization IDs cannot change the authenticated database context.
- Transaction commit and rollback clear the transaction-local context before a pooled connection is reused.

## Explicitly not done

- No Master Owner password, setup secret, or PIN has been created by the assistant.
- No PIN has been created in a running FutureChange instance.
- No migrations have been applied to a persistent or production database.
- No production database, cloud resource, secret manager, or deployment has been provisioned.
- No real user or Master Owner account has been created.
- Existing Owner credential/security mutations use scoped PIN grants; future platform-administration mutation routes still require exact-scope enforcement before exposure.
- No RLS policy is enabled.
- No merge to `main` or production release has occurred.

**Release gate:** Keep all work on `stage-2-security-foundation`. Do not merge to `main`, provision infrastructure, apply migrations to a persistent database, or deploy until the user explicitly approves the relevant gate.


## Security progress update — 2026-11-29

The following additional controls have now been added on `stage-2-security-foundation`:

- Login failure counters now enforce a rolling threshold: ten failures within the 15-minute window trigger a 15-minute account lock. Locked-account attempts still perform Argon2id verification and return the same generic login failure response. The lockout behavior has an automated API test.
- Master Owner password change is available in the private Owner interface. It requires the current password, enforces a different replacement password, stores an Argon2id hash, revokes all previous login sessions and Owner grants, and issues a fresh session to the current device.
- Master Owner offline recovery codes are supported. The Owner can generate ten random one-time codes after password reauthentication. Only SHA-256 digests are stored. Regeneration invalidates unused prior codes.
- Master Owner password recovery accepts the Owner email and one unused recovery code, sets a new Argon2id password hash, invalidates all recovery codes, revokes every prior session and Owner grant, and issues a fresh session. Recovery responses do not reveal whether an email/code pair belongs to an Owner account.
- Migration 008 adds the recovery-code table and CI applies it to disposable PostgreSQL.
- Dependabot weekly update monitoring and a scheduled CodeQL workflow have been added for npm dependencies, GitHub Actions dependencies, and JavaScript/TypeScript static security analysis.

Recovery codes are an offline recovery factor, not an email reset service. The Owner must generate and securely store them before losing account access. They are displayed only once and cannot be retrieved by the platform.

The password-change and recovery API/UI code is subject to CI verification; do not represent the entire security program as production-ready. The following remain release blockers:

1. Add dedicated route-level tests for password change, recovery-code generation and recovery consumption, including concurrent/replay attempts.
2. Add PostgreSQL integration tests for session revocation, audit history, PIN lockout concurrency and grant expiry.
3. Implement a restricted runtime database role and complete the documented RLS rollout with negative cross-tenant tests. RLS is still not enabled.
4. Finish membership role change/removal workflows and ensure data-access grants are enforced by actual private-resource routes.
5. Connect each future sensitive Owner business operation to its exact grant scope. No platform settings, account, organization, billing or data-access administration mutation should be exposed without this enforcement.
6. Add production-grade shared rate limiting, CSRF/origin validation, secret-manager configuration, backup/restore and incident-response controls after infrastructure design and approval.
7. Complete independent security review and production readiness testing.

Latest workflow evidence should be checked against the current branch head before any release claim. All migrations remain CI-only; no persistent database or cloud resource has been changed.


## Stage 2 Security Completion update — 2026-11-29

The following changes have been implemented on `stage-2-security-foundation`:

- Master Owner Security PIN changes now require a fresh, single-use `owner.security.manage` grant as well as password reauthentication.
- Master Owner password changes now require a fresh, single-use `owner.security.manage` grant as well as current-password reauthentication.
- Offline recovery-code regeneration now requires a fresh, single-use `owner.security.manage` grant as well as current-password reauthentication.
- Existing session revocation and security-audit access continue to consume scoped grants.
- The web interface requests a fresh PIN for each sensitive Owner action and clears the PIN input after verification.
- A route-level negative test checks that all three credential mutations return 403 and perform no credential/recovery-code writes when a PIN grant is missing.
- Successful-path tests cover PIN rotation, Owner password change and recovery-code regeneration with scoped grants; they verify Argon2id password/PIN hashes and SHA-256-only recovery-code storage.
- A recovery replay test verifies that a consumed offline code cannot be reused to change the password or create another session.
- Login now atomically rechecks the account lockout state after password verification and before creating a session, closing a race where a concurrent failed login could lock the account after an initially unlocked read.
- A regression test simulates that concurrent lockout and confirms no new session is issued.
- The web form has a shared Security PIN field for the next sensitive action and clears it after verification.

The offline recovery endpoint remains available without a PIN because it is the emergency path for an Owner who has lost access to the authenticated account. It still requires a valid unused recovery code and revokes previous sessions.

**CI verification:** GitHub Actions run [46282428075](https://github.com/mrianchi-wq/FutureChange/actions/runs/46282428075) passed for code commit `dfbe98843989d258f70e3b1d51b2e9996e4bf312`: all 49 API tests passed, TypeScript checks passed, API and web production builds passed, and the PostgreSQL 16 disposable migration/schema job passed. This verifies the code commit above; it is not a production security certification. A later documentation-only commit records this result. The CodeQL analysis for the newest documentation commit should still be checked before release claims.

This is development hardening only; it does not configure a live Owner account or create a password, PIN, or recovery code.

## Follow-up review — 2026-11-29

The latest branch review confirms the recovery-code migration is included in the disposable PostgreSQL CI schema assertions, and the documented verification baseline is 44 passing API tests plus a successful CodeQL workflow. The following are still explicitly unverified and must remain release blockers:

- Dedicated route-level tests for the Master Owner password-change endpoint.
- Dedicated route-level tests for recovery-code regeneration and recovery consumption, including concurrent use of the same code and replay after successful consumption.
- PostgreSQL concurrency tests for PIN failed-attempt lockout and authorization-grant issuance/consumption.
- A focused review of login lockout behavior under simultaneous correct and incorrect login attempts.
- End-to-end browser tests proving that Owner password/PIN/recovery-code inputs and one-time recovery-code displays are cleared at the expected lifecycle boundaries.

Do not interpret a green build, unit/API test suite, or CodeQL run as a penetration test or as evidence that tenant isolation is production-enforced.

## Stage 2 Hardening Completion update — 2026-11-30

Tasks 1–5 of the Stage 2 Security Foundation have been implemented on `stage-2-security-foundation`:

- **Task 1 (Auth, PIN & route hardening):** PIN verification uses row locking (`SELECT ... FOR UPDATE`), 15-minute decay, and atomic post-verify lock enforcement; session creation records sanitized `user_agent`; sessions rotate on PIN setup/change and prior cookies revoke on re-login; setup token comparison digests values before `timingSafeEqual`; `GET /auth/owner/security/audit` moved to `POST`; `GET /job-applications/automation-permissions` is strictly read-only; recovery-code endpoint performs lookup before Argon2id hashing and applies hourly denial throttling; web UI clears displayed recovery codes and PIN inputs after lifecycle completion.
- **Task 2 (CSRF & HTTP security):** Added `apps/api/src/http-security.ts` enforcing Origin/Referer/`Sec-Fetch-Site`/`X-Requested-With` CSRF validation, strict CORS allowlists (no wildcard), security headers (`nosniff`, `DENY`, `no-referrer`, CSP, conditional HSTS), `Cache-Control: no-store` on sensitive endpoints, safe `TRUST_PROXY` parsing, global fallback rate limiting, and same-origin Vite dev proxies (`changeOrigin: false`).
- **Task 3 (Real PostgreSQL integration suite):** Added `apps/api/tests/pg-integration.test.ts` (`npm run test:pg --workspace @futurechange/api`) testing concurrent PIN lockout, simultaneous recovery-code replay and session revocation, `withUserTransaction` context isolation/rollback cleanup, cross-tenant RLS under the restricted `futurechange_runtime_test` (`futurechange_app`) role, `data_access_grants` enforcement, and append-only audit protections. Updated `.github/workflows/security-foundation.yml` to apply `009`/`010`, verify schema assertions, and run `test:pg` against PostgreSQL 16.
- **Task 4 (Database security & RLS):** Added `009_database_security_and_rls.sql` and `010_private_resources_and_cleanup.sql` implementing case-insensitive email uniqueness (`idx_app_users_email_lower`), non-owner `futurechange_app` (`NOBYPASSRLS`), `ENABLE` + `FORCE ROW LEVEL SECURITY` on 9 tenant/applicant tables, append-only triggers on `audit_events` and `job_application_events`, `schema_migrations`, `individual_private_resources`, and `cleanup_expired_security_artifacts()`.
- **Task 5 (Membership & data-access lifecycle):** Added `GET/PATCH/DELETE /workspaces/:workspaceId/members*`, `GET /workspaces/:workspaceId/invitations`, and `/private-resources*` enforcing active, purpose-bound, unrevoked, unexpired `data_access_grants` plus active organization membership, with ownership verification on `POST /data-access-grants`.

**Note on verification scope (Stage 2 checkpoint):** Initial Stage 2 verification passed 62 mocked unit tests while `pg-integration.test.ts` skipped when `DATABASE_URL` was absent.

## Stage 3 Database Security & Runtime Verification update — 2026-11-30

Stage 3 verified migrations `001`–`012` and real PostgreSQL runtime behavior against an isolated local PostgreSQL 15.20 instance (without touching any production system or persistent database):

- **Parameter typing fixes (`apps/api/src/auth.ts`):** Updated five `audit_events` metadata inserts (`owner.bootstrap.completed`, `auth.registered`, `owner.security_pin.verified`, `owner.identity.lost_contact_requested`, `owner.identity.lost_contact_completed`) from untyped `jsonb_build_object(..., $N)` to `$2::jsonb` with `JSON.stringify(...)`, resolving PostgreSQL `42P18` errors under real `pg` execution.
- **RLS policy fixes (`database/012_rls_policy_fixes.sql`):**
  - Added `public.workspace_has_any_membership(uuid)` (`SECURITY DEFINER`, `EXECUTE` granted to `futurechange_app`) and updated `workspace_select_owner_or_member` so organization creators can `SELECT` a newly created workspace during `INSERT ... RETURNING` only prior to initial membership creation.
  - Qualified `workspace_memberships.workspace_id` and `workspace_memberships.role` in `membership_insert_controlled` to prevent subquery column shadowing.
  - Qualified `individual_private_resources.owner_user_id`, `.id`, and `.resource_type` in `private_resource_org_grant_select` so active `data_access_grants` expose granted resources accurately under SQL RLS.
- **CI, schema assertions, and integration expansion:** Updated `database/tests/security-schema-assertions.sql`, `.github/workflows/security-foundation.yml`, and `apps/api/tests/pg-integration.test.ts` to cover migrations `011`–`012`, Master Owner enrollment/login step-up/lost-contact recovery/concurrent PIN lockout/recovery replay, positive and negative cross-tenant RLS isolation, invitation abuse denial, private-resource grant/revocation SQL + route checks, `job_application_records`/`job_application_events` isolation, and append-only triggers.
- **Isolated PostgreSQL 15.20 verification results:** All 12 migrations (`001`–`012`), `database/tests/security-schema-assertions.sql`, `PG_INTEGRATION_REQUIRED=1 npm run test:pg --workspace @futurechange/api` (4/4), `PG_INTEGRATION_REQUIRED=1 npm test --workspace @futurechange/api` (74/74, 0 skipped), `npm test --workspace @futurechange/api` without `DATABASE_URL` (70/70 passed, 1 expected PG skip), workspace typechecks, and API/web builds passed.

**Remaining release blockers:**
1. `trg_audit_events_append_only` and `trg_job_application_events_append_only` use `FOR EACH ROW` triggers; while `futurechange_app` lacks `UPDATE`/`DELETE` privileges, statement-level (`FOR EACH STATEMENT`) triggers would also block 0-row admin `UPDATE`/`DELETE` statements.
2. Process-local in-memory rate limiting must be replaced with a shared store (e.g. Redis) before horizontally scaled production deployment.
3. Live email/SMS delivery webhooks (currently tested via adapter/spy), backup/restore drills, browser E2E security tests, persistent database provisioning, and independent security review remain unconfigured/unapproved release gates.
