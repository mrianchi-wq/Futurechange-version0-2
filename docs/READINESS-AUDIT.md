# FutureChange v0.2 readiness audit

Status: engineering preparation in progress. This is not a production launch approval.

## Implemented foundations observed in the repository

- React/Vite web application and Fastify API workspaces.
- PostgreSQL migrations through 017 and disposable PostgreSQL 16 CI integration.
- Password hashing, sessions, account email verification flows, Master Owner enrollment and step-up controls.
- Workspace membership, invitation, private-resource and data-access grant foundations.
- Applicant-owned job-search preferences, read-only matching against reviewed vacancy sources, and separate applicant automation permission and job-application record/event foundations. Job discovery does not require advance application consent.
- Database Row-Level Security and a restricted non-login `futurechange_app` role.
- API liveness/readiness endpoints, HTTP security headers, origin/CSRF checks, graceful shutdown and PostgreSQL TLS modes.
- API container build, container health check, encrypted database backup and guarded restore preparation.
- Dedicated `futurechange_runtime` login-role bootstrap that inherits the restricted database role.

## Launch blockers requiring implementation or live verification

1. **Build reproducibility — resolved on the working branch:** committed npm v3 workspace lockfile (`package-lock.json`); CI verifies clean `npm ci` installs, and the production API container builds using `npm ci`.
2. **Real delivery:** configure and test HTTPS email and SMS gateways for account verification and Master Owner identity verification. A webhook placeholder is not a delivery integration.
3. **Deployment infrastructure:** configure a production reverse proxy, TLS certificates, exact frontend origins, firewall/SSH controls, persistent PostgreSQL storage and secret injection for the chosen host.
4. **Database operations:** apply migrations only to a staging database first; validate runtime grants and RLS using the dedicated login; verify backup decryption and complete a restore drill.
5. **Distributed rate limiting:** current in-memory rate limits do not coordinate across multiple API instances. Use a shared store before horizontal scaling.
6. **Monitoring and recovery:** add external uptime checks, resource/database alerts, backup scheduling, off-server retention, log retention, incident response and a tested recovery procedure.
7. **Product completeness:** this repository does not yet establish production-ready AI resume generation, live job data ingestion/provider integrations, automated job-submission workers, billing/payment processing, wallet/ledger/reconciliation, referral rewards, or fully tested notification workflows. Do not advertise these as live until implemented and verified.
8. **Quality and capacity:** complete end-to-end browser tests, security review, accessibility/mobile checks, realistic load tests, and a staged launch with monitoring before accepting real customers.

## Owner approval gates

- No cloud resources, accounts, payment methods, paid services, DNS, domain purchase, public deployment, or persistent production database changes without explicit owner approval.
- No merge to `main` without explicit owner approval.
- No real user data import until privacy, retention, security and backup controls are verified.

## Definition of ready

FutureChange is launch-ready only when all launch blockers above are closed, CI is green on the final release commit, staging acceptance tests pass, the owner has reviewed the release candidate, and production infrastructure has been explicitly approved and verified. A successful source build alone is not launch readiness.

## Latest verified engineering check

GitHub Actions workflow run 47298114942 completed successfully on the production-readiness branch. The `verify`, `database-migrations`, and `container-build` jobs all passed, including clean npm lockfile installation, TypeScript checks, API tests (including email/SMS webhook contract tests and independent job-search preference tests), web/API builds (including the independent job-search preferences UI), operational shell validation, production environment preflight, PostgreSQL 16 migrations 001–017, schema/security assertions, restricted runtime-login checks, PostgreSQL integration tests, and the API container build. This verifies the tested source revision in CI only; it does not verify live email/SMS delivery, live vacancy ingestion, approved source management, a real production host, or full product workflows.


The dependency-lockfile work was completed in workflow run 47295179128: the generated lockfile was committed to `fix/production-readiness`, and all three jobs passed, including clean dependency installation, PostgreSQL 16 integration/security checks, and the API container build.
