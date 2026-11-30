# FutureChange AI Job Application Agent

**Status:** Approved product direction; applicant-owned database foundation, authenticated permission-management API, and first applicant/owner settings UI are committed on `stage-2-security-foundation`. The first deterministic matching engine and read-only match endpoint are committed; submission workers/integrations, trusted status ingestion, and notifications remain future work.  
**Approval:** The product owner selected advance permission (Option B): the AI may submit matching applications automatically within permission granted in advance by the individual applicant. Per-application approval is not the default.

## 1. Product objective

Help an individual discover suitable jobs, prepare truthful application materials, submit applications on supported services within the applicant's configured rules, track progress, and receive status notifications.

## 2. Applicant-controlled advance permission

Before automated submission is enabled, the applicant must review and explicitly enable an authorization setting. The authorization must be clear, granular, revocable, and recorded with a version and timestamp.

The applicant should be able to configure:
- Target job titles, role categories, and keywords.
- Preferred locations, remote/hybrid/on-site preference, and acceptable travel or relocation.
- Minimum salary or compensation expectations, currency, and pay period.
- Employment type, experience level, industries, and other matching criteria.
- Maximum applications per day and per week.
- Approved CV/profile version and truthful reusable application answers.
- Approved job sources/platforms, where integrations are supported.
- Optional exclusions, such as employers, industries, locations, or roles.

The agent may submit without asking for approval on each application only while the application falls within the active permission. A material change to the permission must require the applicant to review and confirm the updated scope.

## 3. Safe automated submission rules

- Never invent qualifications, education, employment history, certifications, salary history, references, identity details, or answers.
- Use applicant-provided and verified profile information only.
- Do not answer unknown or ambiguous questions by guessing. Pause that application and ask the applicant to supply the missing information.
- Do not submit applications outside the configured filters or volume limits.
- Do not bypass CAPTCHA, 2FA, access controls, bot protections, or website restrictions.
- Automate only through supported integrations or permitted website workflows, respecting each service's terms and technical restrictions.
- Do not impersonate the applicant beyond the explicitly authorized application workflow.
- Keep credentials and access tokens out of chat, source code, logs, and ordinary application records. Use approved secure authorization flows and secret storage.
- Provide a visible pause/stop control and a way to revoke permission immediately.
- If permission expires, is revoked, or a safety check fails, stop further submissions.

## 4. Workflow

1. Applicant creates or imports their career profile and CV.
2. AI identifies matching vacancies from supported sources.
3. AI checks each vacancy against the applicant's active criteria and remaining application quota.
4. AI prepares the application using approved, truthful profile data.
5. AI submits automatically when all checks pass and the destination permits the workflow.
6. AI records the application, destination, submission time, job details, and outcome/confirmation reference where available.
7. Applicant can review the activity history and stop future submissions at any time.

## 5. Application tracking and notifications

The applicant dashboard should track statuses such as:
- Draft / preparation needed
- Ready / queued
- Submitted
- Application received
- Under review
- Interview requested
- Assessment requested
- Selected / offer received
- Rejected
- Withdrawn
- Status unknown / update unavailable

Notify applicants about meaningful status changes, interview invitations, assessment deadlines, requests for information, and application failures through in-app notifications, with email and push notifications when those channels are configured.

FutureChange can report a selection or rejection only when the status is supplied by an employer, agency, supported recruitment platform, or a reliable supported communication integration. It must not infer a hiring decision from silence.

## 6. Integration and compliance boundaries

- Prefer official APIs and partner integrations.
- Use browser automation only on supported websites and only where their terms and access controls permit it.
- Handle login, consent, and account linking through secure user-authorized flows.
- Do not defeat bot checks, CAPTCHAs, 2FA, rate limits, or other security controls.
- Record which source supplied a vacancy and which integration submitted an application.
- Provide clear disclosure when an application is AI-assisted or submitted automatically where required by the destination or applicable law.
- Keep applicant-owned career data under the individual's control. Agency access remains subject to explicit, revocable, purpose-bound permission.

## 7. Auditability and privacy

Maintain an applicant-visible history of:
- The active permission scope and changes to it.
- Jobs considered, matched, skipped, and the reason for each decision.
- Applications prepared and submitted, including destination and timestamp.
- Errors, blocked submissions, missing information, and actions requiring applicant input.
- Permission pause, resume, expiry, and revocation events.

Minimize retained data, apply tenant isolation, and protect private CVs and documents. Do not expose an individual's application history to an agency or employer unless the individual has authorized that access.

## 8. Implementation sequence

1. [Complete: schema/API foundation] Add versioned permission, application, and event tables plus authenticated permission grant/list/pause/revoke endpoints.
2. [Foundation committed] Build applicant settings and the advance-permission consent/revocation UI; connect it to authenticated list/grant/pause/revoke API routes.
3. [Matching foundation committed] Build deterministic matching and eligibility filters against an approved vacancy catalogue; quota enforcement at submission time remains future work.
4. Build application preparation and truthful-answer validation.
5. Add one supported, permitted submission integration at a time after its terms and technical requirements are reviewed.
6. Build application tracking and status ingestion.
7. Connect Monitoring & Notification Intelligence for status, deadline, and failure alerts.
8. Add abuse, privacy, tenant-isolation, revocation, quota, and integration failure tests.

## 9. Current implementation checkpoint

Migration `database/006_job_application_foundation.sql` adds:
- Versioned applicant automation permission records with JSON scope, daily/weekly limits, active/paused/revoked/expired states, and a database constraint allowing at most one active permission per applicant.
- Applicant-owned job application records with supported-source identifiers, status, submission mode, idempotency key, and confirmation metadata.
- Applicant-linked application status/activity events for history and notification processing.
- Indexes for applicant history and status queries.

The PostgreSQL CI workflow applies migration 006 to its disposable database and asserts these tables and the single-active-permission index. The API now provides authenticated endpoints to list permission history, grant a versioned advance permission, pause an active permission, and revoke an active or paused permission. Consent version, explicit confirmation, approved profile version/source allowlist, filters, salary currency, daily/weekly limits, and future expiry are validated. Permission records are always scoped to the authenticated applicant, and grant/pause/revoke actions are audited. The single-active-permission database index prevents overlapping active grants. These endpoints do not yet perform job matching or submit applications. No applicant-facing consent screen, automation worker, job-board integration, notification provider, or live submission behavior exists yet. No persistent database has been migrated.


### Job matching and trusted vacancy catalogue checkpoint

Migration `database/007_job_matching_catalog.sql` adds a reviewed job-source registry and vacancy catalogue. A source cannot be marked approved without recorded terms review and approval timestamps. Applicant-facing APIs are read-only; no public route can approve sources or insert vacancies. Vacancy records require an HTTP(S) job URL, source verification timestamp, valid status, work mode, employment type and unique source/external-job identity.

The API exposes an authenticated, rate-limited `GET /job-applications/matches` endpoint. It requires an active, unexpired applicant permission and only considers vacancies whose source is approved, terms review is recorded, source verification is no older than 30 days, vacancy remains open/unexpired, and source key is in that applicant's approved list. The deterministic matcher filters role, keywords, location/remote preference, work mode, employment type, excluded employers and optional minimum salary/currency, then returns ranked matches with reasons. The applicant dashboard displays the results and links to the vacancy.

This is vacancy discovery only. No live source feed has been connected and the catalogue will remain empty until a reviewed integration or authorized ingestion process populates it. Match scores are ranking aids, not guarantees. The endpoint does not create application records, reserve quota, or submit applications. A separate atomic submission/eligibility service must re-check current permission and daily/weekly quota immediately before any future submission.

## 10. Not yet implemented or authorized

This document records the approved product direction and development foundations; it does not mean automated applications are live. No job-board integration, browser automation, external account connection, email/push delivery provider, or production service has been configured by this document. Each integration must be reviewed for terms, security, privacy, and technical feasibility before activation. Cloud provisioning and production deployment remain separate approval gates.
