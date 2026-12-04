# FutureChange Platform

**Build Your Career. Shape Your Future.**

FutureChange is an AI Career & Recruitment Technology platform for individuals, recruitment agencies, and businesses.

## Repository and development status

- This repository is the active **FutureChange v0.2** development codebase.
- The current approved engineering work is on `fix/production-readiness`; `main` remains unchanged.
- The original `mrianchi-wq/FutureChange` repository is retained as a separate reference and is not modified by work in this repository.
- The v0.2 source includes authentication, Master Owner security controls, HTTP/CSRF/header hardening, workspace and organization onboarding, invitations, individual private resources, purpose-bound data-access grants, applicant-owned job-search preferences that do not require automation consent, applicant-controlled automation permissions, read-only job matching, and PostgreSQL Row-Level Security.
- Database migrations `001`–`016` are present. CI applies the migrations to a disposable PostgreSQL 16 database and verifies the security schema.
- **Not production-ready:** no persistent database, hosting, cloud resource, or deployment is configured. CI verification does not mean a production environment exists or has been security-reviewed.

See [the development readiness audit](docs/READINESS-AUDIT.md) for verified engineering foundations and remaining release blockers.

## Applicant Job Application Agent

The applicant may grant advance permission within explicit job filters, approved sources, a profile version, expiry, and daily/weekly limits. Permission can be paused or revoked. The current product supports permission management and read-only matching only; it does **not** submit applications automatically yet.

Submission workers, supported source integrations, submission-time quota enforcement, CAPTCHA/2FA-safe workflows, tracking and notification services remain future work. The system must never bypass CAPTCHA, 2FA, or a job site's security controls.

## Project structure

- `apps/web`: React + TypeScript web application
- `apps/api`: Node.js + TypeScript Fastify API
- `packages/shared`: shared API types
- `database`: additive PostgreSQL migrations and schema assertions
- `docs`: architecture, security, approvals, ownership, and roadmap

## Local setup

Prerequisites: Node.js 20+, npm 10+, and optionally Docker for local PostgreSQL.

1. Copy `.env.example` to `.env` and review every value.
2. Install dependencies: `npm install`
3. Start web and API development servers: `npm run dev`
4. Optional local database: `docker compose up -d db`

Do not put credentials, recovery codes, real applicant data, or production data in this repository.

## Verification

The GitHub Actions security workflow runs workspace type checks, API tests, API/web production builds, applies migrations `001`–`016` to a disposable PostgreSQL 16 database, runs schema assertions, checks restricted runtime-role permissions, validates operational scripts and production environment preflight, and builds the API container.

## Data ownership and security principles

- Individuals retain ownership of personal career profiles, resumes, and private documents.
- Agencies and businesses control their own recruitment records, clients, notes, and vacancies.
- Organization membership does not transfer ownership of an individual's data.
- Workspace invitations can only be accepted after the invited account verifies control of the matching email address.
- Access to an individual's private resources requires explicit, revocable, purpose-bound permission.
- Tenant isolation is enforced in application queries and PostgreSQL RLS policies.
- Master Owner administration does not silently grant unrestricted access to individual-owned private content.
- The user personally creates and controls the Master Owner password and Security PIN. Neither is generated, requested, stored in chat, or set by an assistant or developer.

## Approval boundary

Development changes must remain within the approved product requirements and be reviewable on a working branch. Separate explicit owner approval is required before:
- changing approved architecture or commercial requirements;
- provisioning cloud resources, connecting paid services, or incurring costs;
- applying migrations to a persistent or production database;
- merging into `main`, releasing, or deploying;
- processing real personal, recruitment, or payment data.
