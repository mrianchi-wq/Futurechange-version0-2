# FutureChange Platform

**Build Your Career. Shape Your Future.**

Stage 2 development foundation for the FutureChange AI Career & Recruitment Technology platform.

## Current development status
- Active development is on `stage-2-security-foundation`; `main` is intentionally preserved.
- Authentication, Master Owner security controls, HTTP/CSRF/header hardening, workspace/organization onboarding, membership lifecycle, invitation workflows, individual private resources with purpose-bound `data_access_grants` enforcement, and applicant-controlled automation permissions have Stage 2 implementations.
- Database migrations `001`–`010` include a restricted runtime role (`futurechange_app`, `NOBYPASSRLS`), PostgreSQL Row-Level Security (`ENABLE` + `FORCE ROW LEVEL SECURITY`) on tenant/applicant tables, append-only audit triggers, and real PostgreSQL integration tests in CI.
- **Not production-ready:** No persistent database, hosting, cloud resource, or deployment is configured; PostgreSQL integration tests and migrations `009`–`010` must be verified against a live PostgreSQL 16 engine (e.g. CI).
- The job-application agent does not submit applications yet. Submission workers, source integrations, submission-time quota enforcement, and tracking/notification workflows remain future work.
- Shared production rate limiting (Redis/external store), browser E2E security tests, email delivery for invitations/verification, backup/restore testing, and independent security review remain release blockers.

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
