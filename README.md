# FutureChange Platform

**Build Your Career. Shape Your Future.**

Version 0.2 development foundation for the FutureChange AI Career & Recruitment Technology platform.

## Current development status
- Active development is on `main` for version 0.2; feature work is isolated on review branches until verified.
- The repository contains migrations `001`–`014`, covering the initial platform foundation, authentication and Master Owner controls, tenant/workspace security, private resources, job-application foundations, financial ledger/wallet foundations, and AI chatbot persistence.
- The API includes authentication, tenant/workspace, job-application, finance, and AI-chat routes. The presence of routes and schema does not by itself mean every end-to-end provider integration or user workflow is production-ready.
- The GitHub Actions security workflow runs TypeScript checks, API tests, API/web builds, migration application, schema assertions, and local PostgreSQL integration tests.
- The remote Neon integration test requires two repository secrets: `NEON_TEST_DIRECT_URL` (isolated disposable test database administrator) and `NEON_TEST_RUNTIME_URL` (separate restricted runtime login). See [Neon test database setup](docs/NEON-TEST-DATABASE.md). The Neon run previously reached SQL execution but failed while trying to alter a pre-existing runtime role; the test harness is being changed to use the separately provisioned restricted login instead.
- **Not production-ready:** No production hosting, cloud resource, or deployment has been approved or configured. Do not use the disposable Neon test database for real customer data.
- The job-application agent still needs submission workers, live source integrations, submission-time quota enforcement, and tracking/notification workflows.
- Live email/SMS delivery, payment-provider verification and settlement integrations, production-grade shared rate limiting, browser E2E tests, backup/restore validation, monitoring, and independent security review remain release gates.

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
