# Architecture — initial proposal

## Direction
A modular monolith initially, with clear domain boundaries and independently scalable workers later.

- Web: React + TypeScript
- API: Node.js + TypeScript (Fastify)
- Data: PostgreSQL
- Private documents: object storage behind an authorization service
- Background work: durable task records plus queue/workers
- Mobile: shared API; Android implementation decision pending

## Core domains
Identity & Access; Workspace Management; Career Profiles; CV & Resume;
Documents; Job Discovery & Matching; Recruitment; Subscription & Billing;
Referral & Rewards; AI Orchestration; Usage Metering; Workflow Jobs;
Monitoring & Notifications; Administration & Audit.

## Multi-tenant safeguards
Every request must establish authenticated user and workspace context.
Authorization must be checked server-side for every resource operation.
Database row-level security is a defense-in-depth layer, not a substitute
for application authorization. Pooled-connection context must be transaction-local
and safely reset. No cross-workspace AI context or document access is permitted.

## Decisions still requiring approval
Hosting topology, AWS service selection, identity provider, Android framework,
regional data strategy, payment providers, AI providers, pricing finalization,
and production retention policies.
