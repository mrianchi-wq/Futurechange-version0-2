# FutureChange Platform

**Build Your Career. Shape Your Future.**

Stage 2 development foundation for the FutureChange AI Career & Recruitment Technology platform.

## Current development status
- Active development is on `stage-2-security-foundation`; `main` is intentionally preserved.
- Authentication, Master Owner security controls (including `011` email/phone identity verification & lost-contact recovery), HTTP/CSRF/header hardening, workspace/organization onboarding, membership lifecycle, invitation workflows, individual private resources with purpose-bound `data_access_grants` enforcement, and applicant-controlled automation permissions have Stage 2/3 implementations.
- Database migrations `001`–`012` include a restricted runtime role (`futurechange_app`, `NOBYPASSRLS`), PostgreSQL Row-Level Security (`ENABLE` + `FORCE ROW LEVEL SECURITY`) with creator-bootstrap and qualified policy fixes (`012_rls_policy_fixes.sql`), append-only audit triggers, and real PostgreSQL integration tests.
- Stage 3 verification passed against an isolated PostgreSQL 15.20 instance (`001`–`012` applied cleanly, `database/tests/security-schema-assertions.sql` passed, and `PG_INTEGRATION_REQUIRED=1 npm test --workspace @futurechange/api` passed 74/74 checks).
- **Not production-ready:** No persistent database, hosting, cloud resource, or deployment is configured; `DATABASE_URL` is unset in the AI Studio preview environment.
- The job-application agent does not submit applications yet. Submission workers, source integrations, submission-time quota enforcement, and tracking/notification workflows remain future work.
- Shared production rate limiting (Redis/external store), browser E2E security tests, email/SMS provider configuration for live OTPs/invitations, statement-level append-only trigger hardening (currently `FOR EACH ROW`), backup/restore testing, and independent security review remain release blockers.

See [Stage 2 Security Implementation Plan](docs/SECURITY-IMPLEMENTATION-PLAN.md) and [Tenant Isolation Rollout](docs/TENANT-ISOLATION-ROLLOUT.md) for implementation details and release gates.

## Structure
- `apps/web`: React + TypeScript web application
- `apps/api`: Node.js + TypeScript API
- `packages/shared`: shared API types
- `database`: PostgreSQL foundation schema
- `docs`: architecture, security, approvals and roadmap

## Prerequisites
Node.js 20+, npm 10+, Docker (optional for local PostgreSQL).

## Local setup
1. Copy `.env.example` to `.env` and review every value.
2. Install dependencies: `npm install`
3. Run web and API in development: `npm run dev`
4. Optional database: `docker compose up -d db`

Do not put credentials or production data in this repository.

## Approval boundary
This package is prepared locally. Creating a remote repository, pushing commits,
connecting cloud services, changing approved requirements, provisioning resources,
and deploying require explicit owner approval.
