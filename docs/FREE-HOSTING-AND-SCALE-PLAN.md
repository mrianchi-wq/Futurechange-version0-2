# FutureChange free-first hosting and scale plan

Status: preparation only. No hosting account has been connected, no cloud resources have been provisioned, and no persistent database has been created or changed.

## Goals

- Launch with the lowest practical hosting cost.
- Keep the existing React/Vite frontend, Fastify API, and PostgreSQL data model.
- Keep the API stateless so more API instances can be added later.
- Keep PostgreSQL data separate from application releases and preserve migration scripts.
- Make a later move to paid Oracle/AWS/another provider possible without rewriting product features.
- Never silently exceed free quotas or incur charges.

## Proposed starting topology

1. **Frontend: Cloudflare Pages**
   - Serve the built static web application over HTTPS.
   - Use a custom domain only after the owner approves its purchase or DNS change.
   - Configure the API base URL through build-time environment configuration.
   - Cloudflare Pages is a static hosting layer; it does not replace the Fastify API or PostgreSQL database.

2. **API and PostgreSQL: Oracle Cloud Infrastructure Always Free VM**
   - Run the existing Node.js/Fastify API and PostgreSQL 16 on a persistent Linux VM using containers.
   - Keep PostgreSQL data on a persistent volume, not in the application container.
   - Expose only HTTPS through a reverse proxy; do not expose PostgreSQL publicly.
   - Restrict SSH and database administration access.
   - Oracle's published Always Free compute allowance includes up to 2 Ampere A1 OCPUs and 12 GB RAM, subject to home-region availability and account eligibility. These are fixed resource limits, not a capacity guarantee or service-level agreement.

3. **Backups**
   - Schedule encrypted PostgreSQL backups to storage independent of the VM.
   - Keep a documented restore procedure and periodically test restoration.
   - Never treat a running database volume as a backup.

## Important capacity reality

- “Thousands of registered accounts” is not the same as “thousands of people active at the same second.”
- A small VM may support an early low-traffic launch, but actual capacity depends on concurrent requests, database queries, uploads, email, AI calls, and background jobs.
- We must run load tests using realistic traffic before claiming support for any user count.
- The Always Free VM has fixed CPU, memory, disk, and network limits. It cannot guarantee high availability or unlimited growth.
- Cloudflare Workers have their own request and CPU quotas; this plan uses Pages for static assets rather than moving the existing Fastify server into a Worker.
- If free capacity is exhausted, the safe behavior is to alert and stop or queue noncritical work rather than silently incur charges.

## Upgrade path

When usage requires it, upgrade the VM size or move the API and PostgreSQL to managed services. Because the app remains a standard Node.js API with PostgreSQL and additive SQL migrations, the application should not need a rewrite. Before any move, test a backup restore, run migrations against a staging database, and verify authentication, tenant isolation, RLS, and API health checks.

## Production safeguards required before public launch

- Configure secrets outside Git; never commit real credentials.
- Set exact allowed web origins and trusted proxy settings.
- Require database TLS for remote connections and verify the certificate.
- Apply migrations only after a backup and explicit owner approval.
- Enable firewall rules, HTTPS, security updates, monitoring, log redaction, and rate limits.
- The current API rate limiter uses the process-local default store. It is acceptable only for a single API instance; before running multiple API replicas, move rate-limit state to a shared Redis-compatible store and test coordinated limits.
- Add encrypted off-server backups and restore drills.
- Load-test API and database using realistic concurrent workloads.
- Review data privacy, retention, consent, email delivery, and incident response.
- Do not use this free-first setup as proof that payment or financial features are production-ready. The current repository must first be audited for the complete approved financial system and payment-provider integrations.

## Approval gates

This document does not authorize:
- Creating or upgrading an Oracle/AWS/Cloudflare account.
- Adding a payment method, purchasing a domain, or incurring any charge.
- Creating cloud resources, changing DNS, or deploying publicly.
- Applying migrations to a persistent database or importing real user data.
- Changing the approved product architecture or merging this work into `main`.

Preparation implementation now includes a portable API Dockerfile with a health check, Docker build context exclusions, encrypted PostgreSQL backup and guarded restore scripts, a dedicated restricted runtime-login bootstrap, production email/SMS configuration placeholders, and an operational runbook. CI now checks clean npm lockfile installs, the container build, shell syntax, PostgreSQL migrations, schema assertions, and the restricted runtime role. Workflow run 47295179128 passed all three jobs, including clean lockfile installs and the API container build. A production compose/reverse-proxy topology remains deferred until TLS certificate handling and provider-specific networking are defined and tested. The current application is not yet a complete career SaaS: the API foundation covers authentication, workspaces, private-resource access and job-application permission/record foundations, but production integrations and several advertised product workflows still need implementation and end-to-end tests. Request owner approval before provisioning any hosting.
