import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { loadSession } from "./auth.js";
import { withUserTransaction } from "./tenant-context.js";
import { rankVacancies, type JobMatchScope, type VacancyCandidate } from "./job-matching.js";
import { searchRemotiveJobs } from "./job-source-integrations.js";

export const JOB_AGENT_CONSENT_VERSION = "advance-application-v1";

type AutomationScope = {
  jobTitles: string[];
  keywords: string[];
  locations: string[];
  workModes: Array<"remote" | "hybrid" | "on_site">;
  employmentTypes: string[];
  excludedEmployers: string[];
  approvedSources: string[];
  approvedProfileVersion: string;
  minimumSalary?: number;
  salaryCurrency?: string;
};

type PermissionBody = {
  consentVersion: string;
  consentConfirmed: boolean;
  scope: AutomationScope;
  maxApplicationsPerDay: number;
  maxApplicationsPerWeek: number;
  expiresAt?: string;
};

type JobSearchPreferences = Omit<AutomationScope, "approvedProfileVersion">;

const jobSearchPreferencesSchema = {
  type: "object",
  additionalProperties: false,
  required: ["jobTitles", "keywords", "locations", "workModes", "employmentTypes", "excludedEmployers", "approvedSources"],
  properties: {
    jobTitles: { type: "array", minItems: 1, maxItems: 30, items: { type: "string", minLength: 1, maxLength: 120 } },
    keywords: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 80 } },
    locations: { type: "array", minItems: 1, maxItems: 30, items: { type: "string", minLength: 1, maxLength: 120 } },
    workModes: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: ["remote", "hybrid", "on_site"] } },
    employmentTypes: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", minLength: 1, maxLength: 60 } },
    excludedEmployers: { type: "array", maxItems: 100, items: { type: "string", minLength: 1, maxLength: 160 } },
    approvedSources: { type: "array", minItems: 1, maxItems: 20, uniqueItems: true, items: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{1,79}$" } },
    minimumSalary: { type: "number", minimum: 0 },
    salaryCurrency: { type: "string", pattern: "^[A-Z]{3}$" }
  }
} as const;

const scopeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["jobTitles", "keywords", "locations", "workModes", "employmentTypes", "excludedEmployers", "approvedSources", "approvedProfileVersion"],
  properties: {
    jobTitles: { type: "array", minItems: 1, maxItems: 30, items: { type: "string", minLength: 1, maxLength: 120 } },
    keywords: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 80 } },
    locations: { type: "array", minItems: 1, maxItems: 30, items: { type: "string", minLength: 1, maxLength: 120 } },
    workModes: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: ["remote", "hybrid", "on_site"] } },
    employmentTypes: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", minLength: 1, maxLength: 60 } },
    excludedEmployers: { type: "array", maxItems: 100, items: { type: "string", minLength: 1, maxLength: 160 } },
    approvedSources: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{1,79}$" } },
    approvedProfileVersion: { type: "string", minLength: 1, maxLength: 80 },
    minimumSalary: { type: "number", minimum: 0 },
    salaryCurrency: { type: "string", pattern: "^[A-Z]{3}$" }
  }
} as const;

export async function registerJobApplicationRoutes(app: FastifyInstance, pool: Pool): Promise<void> {
  app.get(
    "/job-search/sources",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      const result = await pool.query(
        `SELECT source_key, display_name, source_type
           FROM job_source_registry
          WHERE status = 'approved' AND terms_reviewed_at IS NOT NULL
          ORDER BY display_name ASC`
      );
      return reply.send({ sources: result.rows });
    }
  );

  app.get(
    "/job-search/preferences",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      const preferences = await withUserTransaction(pool, user.id, async client => {
        const result = await client.query(
          "SELECT preferences, updated_at FROM applicant_job_search_preferences WHERE applicant_user_id = $1",
          [user.id]
        );
        return result.rows[0] ?? null;
      });
      return reply.send({ preferences });
    }
  );

  app.put<{ Body: JobSearchPreferences }>(
    "/job-search/preferences",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 hour" } },
      schema: { body: jobSearchPreferencesSchema }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      if (request.body.minimumSalary !== undefined && !request.body.salaryCurrency) {
        return reply.code(400).send({ error: "A three-letter currency is required when a minimum salary is set." });
      }

      const preferences = await withUserTransaction(pool, user.id, async client => {
        const approved = await client.query(
          `SELECT source_key
             FROM job_source_registry
            WHERE status = 'approved'
              AND terms_reviewed_at IS NOT NULL
              AND source_key = ANY($1::text[])`,
          [request.body.approvedSources]
        );
        if (approved.rows.length !== request.body.approvedSources.length) return null;

        const saved = await client.query(
          `INSERT INTO applicant_job_search_preferences (applicant_user_id, preferences)
           VALUES ($1, $2::jsonb)
           ON CONFLICT (applicant_user_id)
           DO UPDATE SET preferences = EXCLUDED.preferences, updated_at = now()
           RETURNING preferences, updated_at`,
          [user.id, JSON.stringify(request.body)]
        );
        return saved.rows[0];
      });

      if (!preferences) {
        return reply.code(400).send({ error: "Choose only job sources that FutureChange has reviewed and approved." });
      }
      return reply.send({ preferences });
    }
  );

  app.delete(
    "/job-search/preferences",
    { config: { rateLimit: { max: 10, timeWindow: "1 hour" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      await withUserTransaction(pool, user.id, async client => {
        await client.query(
          "DELETE FROM applicant_job_search_preferences WHERE applicant_user_id = $1",
          [user.id]
        );
      });
      return reply.code(204).send();
    }
  );


  app.get(
    "/job-search/live-matches",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const preferences = await withUserTransaction(pool, user.id, async client => {
        const saved = await client.query(
          "SELECT preferences FROM applicant_job_search_preferences WHERE applicant_user_id = $1",
          [user.id]
        );
        return saved.rows[0]?.preferences as JobMatchScope | undefined;
      });
      if (!preferences) {
        return reply.code(400).send({ error: "Save your job-search preferences before searching live vacancies." });
      }

      // The source is usable only after an explicit terms review and approval.
      const source = await pool.query(
        `SELECT source_key FROM job_source_registry
          WHERE source_key = 'remotive' AND status = 'approved'
            AND terms_reviewed_at IS NOT NULL AND approved_at IS NOT NULL`
      );
      if (!source.rowCount) {
        return reply.send({
          sourceApproved: false,
          matches: [],
          message: "The Remotive public job feed is awaiting source and terms approval."
        });
      }

      try {
        const searchTerms = [...preferences.jobTitles, ...preferences.keywords].slice(0, 12).join(" ");
        const liveJobs = await searchRemotiveJobs(searchTerms);
        const now = new Date().toISOString();
        const candidates: VacancyCandidate[] = liveJobs.map(job => ({
          id: String(job.id),
          source_key: "remotive",
          title: job.title,
          employer_name: job.company_name,
          location: job.candidate_required_location || "Remote",
          work_mode: "remote",
          employment_type: job.job_type.replace(/_/g, "-"),
          description: job.description,
          keywords: job.category ? [job.category] : [],
          salary_min: null,
          salary_currency: null,
          job_url: job.url,
          source_verified_at: now
        }));
        const matches = rankVacancies(
          { ...preferences, approvedSources: ["remotive"] },
          candidates
        ).slice(0, 30).map(match => ({
          vacancy: match.vacancy,
          matchScore: match.score,
          matchReasons: match.reasons
        }));
        return reply.send({
          sourceApproved: true,
          source: "remotive",
          matches,
          count: matches.length,
          checkedAt: now,
          submissionEnabled: false
        });
      } catch {
        request.log.warn("Live job source request failed");
        return reply.code(502).send({ error: "The live job source is temporarily unavailable. Your saved applications are unchanged." });
      }
    }
  );

  app.get(
    "/job-applications/matches",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const result = await withUserTransaction(pool, user.id, async client => {
        const savedPreferences = await client.query(
          "SELECT preferences FROM applicant_job_search_preferences WHERE applicant_user_id = $1",
          [user.id]
        );
        let scope = savedPreferences.rows[0]?.preferences as JobMatchScope | undefined;

        // Existing agent permissions remain a backward-compatible source of match filters.
        // Searching vacancies never requires or grants advance application consent.
        if (!scope) {
          const permissionResult = await client.query(
            `SELECT scope
               FROM applicant_automation_permissions
              WHERE applicant_user_id = $1 AND status = 'active'
                AND (expires_at IS NULL OR expires_at > now())
              ORDER BY granted_at DESC
              LIMIT 1`,
            [user.id]
          );
          scope = permissionResult.rows[0]?.scope as JobMatchScope | undefined;
        }

        if (!scope) return { preferencesConfigured: false, matches: [] as unknown[] };

        const candidatesResult = await client.query(
          `SELECT v.id, v.source_key, v.title, v.employer_name, v.location,
                  v.work_mode, v.employment_type, v.description, v.keywords,
                  v.salary_min, v.salary_currency, v.job_url, v.source_verified_at
             FROM job_vacancies v
             JOIN job_source_registry s ON s.source_key = v.source_key
            WHERE v.status = 'open'
              AND s.status = 'approved'
              AND s.terms_reviewed_at IS NOT NULL
              AND v.source_verified_at >= now() - interval '30 days'
              AND (v.expires_at IS NULL OR v.expires_at > now())
              AND v.source_key = ANY($1::text[])
            ORDER BY v.updated_at DESC
            LIMIT 200`,
          [scope.approvedSources]
        );
        const matches = rankVacancies(scope, candidatesResult.rows as VacancyCandidate[])
          .slice(0, 50)
          .map(match => ({
            vacancy: match.vacancy,
            matchScore: match.score,
            matchReasons: match.reasons
          }));
        return { preferencesConfigured: true, matches };
      });

      return reply.send({
        matches: result.matches,
        count: result.matches.length,
        preferencesConfigured: result.preferencesConfigured,
        generatedAt: new Date().toISOString(),
        submissionEnabled: false
      });
    }
  );

  app.post<{ Body: { vacancyId: string } }>(
    "/job-applications/drafts",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["vacancyId"],
          properties: { vacancyId: { type: "string", format: "uuid" } }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const result = await withUserTransaction(pool, user.id, async client => {
        const vacancyResult = await client.query<{
          id: string;
          source_key: string;
          external_job_id: string;
          title: string;
          employer_name: string;
          location: string | null;
          job_url: string;
        }>(
          `SELECT v.id, v.source_key, v.external_job_id, v.title, v.employer_name, v.location, v.job_url
             FROM job_vacancies v
             JOIN job_source_registry s ON s.source_key = v.source_key
            WHERE v.id = $1
              AND v.status = 'open'
              AND s.status = 'approved'
              AND s.terms_reviewed_at IS NOT NULL
              AND v.source_verified_at >= now() - interval '30 days'
              AND (v.expires_at IS NULL OR v.expires_at > now())
            LIMIT 1`,
          [request.body.vacancyId]
        );
        const vacancy = vacancyResult.rows[0];
        if (!vacancy) return { kind: "not_found" as const };

        // A stable applicant/vacancy key makes repeated taps idempotent.
        // Saving a draft never grants permission to submit an application.
        const idempotencyKey = `manual-draft:${vacancy.id}`;
        const inserted = await client.query<{
          id: string;
          job_title: string;
          employer_name: string | null;
          job_location: string | null;
          job_url: string | null;
          status: string;
          submission_mode: string;
          updated_at: string;
        }>(
          `INSERT INTO job_application_records
             (applicant_user_id, source_key, external_job_id, job_title, employer_name,
              job_location, job_url, status, submission_mode, idempotency_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', 'manual', $8)
           ON CONFLICT (applicant_user_id, idempotency_key) DO NOTHING
           RETURNING id, job_title, employer_name, job_location, job_url, status,
                     submission_mode, updated_at`,
          [
            user.id,
            vacancy.source_key,
            vacancy.external_job_id,
            vacancy.title,
            vacancy.employer_name,
            vacancy.location,
            vacancy.job_url,
            idempotencyKey
          ]
        );
        const created = inserted.rows[0];
        if (created) {
          await client.query(
            `INSERT INTO job_application_events
              (application_id, applicant_user_id, event_type, to_status, source_key, details)
             VALUES ($1, $2, 'draft_saved', 'draft', $3, $4::jsonb)`,
            [created.id, user.id, vacancy.source_key, JSON.stringify({ vacancyId: vacancy.id, submissionEnabled: false })]
          );
          await client.query(
            `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome)
             VALUES ($1, 'job_application.draft_saved', 'job_application', $2, 'success')`,
            [user.id, created.id]
          );
          return { kind: "created" as const, application: created };
        }

        const existing = await client.query<{
          id: string;
          job_title: string;
          employer_name: string | null;
          job_location: string | null;
          job_url: string | null;
          status: string;
          submission_mode: string;
          updated_at: string;
        }>(
          `SELECT id, job_title, employer_name, job_location, job_url, status,
                  submission_mode, updated_at
             FROM job_application_records
            WHERE applicant_user_id = $1 AND idempotency_key = $2
            LIMIT 1`,
          [user.id, idempotencyKey]
        );
        return existing.rows[0]
          ? { kind: "existing" as const, application: existing.rows[0] }
          : { kind: "conflict" as const };
      });

      if (result.kind === "not_found") {
        return reply.code(404).send({ error: "This vacancy is no longer available from an approved, recently verified source." });
      }
      if (result.kind === "conflict") {
        return reply.code(409).send({ error: "The draft could not be confirmed. Refresh the application tracker and try again." });
      }
      return reply.code(result.kind === "created" ? 201 : 200).send({
        application: result.application,
        created: result.kind === "created",
        submissionEnabled: false
      });
    }
  );

  app.get<{ Querystring: { status?: string } }>(
    "/job-applications",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            status: { type: "string", enum: ["draft","queued","submitted","received","under_review","interview_requested","assessment_requested","selected","rejected","withdrawn","blocked","failed","status_unknown"] }
          }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      const applications = await withUserTransaction(pool, user.id, async client => {
        const result = await client.query(
          `SELECT id, source_key, external_job_id, job_title, employer_name,
                  job_location, job_url, status, submission_mode, submitted_at,
                  external_confirmation_ref, status_source, created_at, updated_at
             FROM job_application_records
            WHERE applicant_user_id = $1
              AND ($2::text IS NULL OR status = $2)
            ORDER BY updated_at DESC
            LIMIT 100`,
          [user.id, request.query.status ?? null]
        );
        return result.rows;
      });
      return reply.send({ applications });
    }
  );

  app.get<{ Params: { applicationId: string } }>(
    "/job-applications/:applicationId/events",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["applicationId"],
          properties: { applicationId: { type: "string", format: "uuid" } }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      const events = await withUserTransaction(pool, user.id, async client => {
        const owned = await client.query(
          "SELECT id FROM job_application_records WHERE id = $1 AND applicant_user_id = $2",
          [request.params.applicationId, user.id]
        );
        if (!owned.rowCount) return null;
        const result = await client.query(
          `SELECT id, event_type, from_status, to_status, source_key, details, occurred_at
             FROM job_application_events
            WHERE application_id = $1 AND applicant_user_id = $2
            ORDER BY occurred_at DESC
            LIMIT 100`,
          [request.params.applicationId, user.id]
        );
        return result.rows;
      });
      if (!events) return reply.code(404).send({ error: "Application not found for this account." });
      return reply.send({ events });
    }
  );

  app.get(
    "/job-applications/automation-permissions",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const permissions = await withUserTransaction(pool, user.id, async client => {
        const result = await client.query(
          `SELECT id, consent_version, scope, max_applications_per_day,
                  max_applications_per_week,
                  CASE
                    WHEN status = 'active' AND expires_at IS NOT NULL AND expires_at <= now()
                    THEN 'expired'
                    ELSE status
                  END AS status,
                  granted_at, expires_at, paused_at, revoked_at
             FROM applicant_automation_permissions
            WHERE applicant_user_id = $1
            ORDER BY granted_at DESC
            LIMIT 20`,
          [user.id]
        );
        return result.rows;
      });
      return reply.send({ permissions });
    }
  );

  app.post<{ Body: PermissionBody }>(
    "/job-applications/automation-permissions",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 hour" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["consentVersion", "consentConfirmed", "scope", "maxApplicationsPerDay", "maxApplicationsPerWeek"],
          properties: {
            consentVersion: { type: "string", const: JOB_AGENT_CONSENT_VERSION },
            consentConfirmed: { type: "boolean", const: true },
            scope: scopeSchema,
            maxApplicationsPerDay: { type: "integer", minimum: 1, maximum: 100 },
            maxApplicationsPerWeek: { type: "integer", minimum: 1, maximum: 500 },
            expiresAt: { type: "string", format: "date-time" }
          }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      if (request.body.maxApplicationsPerDay > request.body.maxApplicationsPerWeek) {
        return reply.code(400).send({ error: "The daily application limit cannot exceed the weekly limit." });
      }
      if (request.body.scope.minimumSalary !== undefined && !request.body.scope.salaryCurrency) {
        return reply.code(400).send({ error: "A three-letter currency is required when a minimum salary is set." });
      }
      if (request.body.expiresAt && (!Number.isFinite(Date.parse(request.body.expiresAt)) || Date.parse(request.body.expiresAt) <= Date.now())) {
        return reply.code(400).send({ error: "Permission expiry must be a future date and time." });
      }

      try {
        const permission = await withUserTransaction(pool, user.id, async client => {
          const expired = await client.query(
            `UPDATE applicant_automation_permissions
                SET status = 'expired'
              WHERE applicant_user_id = $1 AND status = 'active'
                AND expires_at IS NOT NULL AND expires_at <= now()
              RETURNING id`,
            [user.id]
          );
          for (const row of expired.rows) {
            await client.query(
              `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome)
               VALUES ($1, 'job_agent.permission.expired', 'automation_permission', $2, 'success')`,
              [user.id, row.id]
            );
          }
          const inserted = await client.query(
            `INSERT INTO applicant_automation_permissions
              (applicant_user_id, consent_version, scope, max_applications_per_day,
               max_applications_per_week, expires_at)
             VALUES ($1, $2, $3::jsonb, $4, $5, $6)
             RETURNING id, consent_version, scope, max_applications_per_day,
                       max_applications_per_week, status, granted_at, expires_at`,
            [
              user.id,
              JOB_AGENT_CONSENT_VERSION,
              JSON.stringify(request.body.scope),
              request.body.maxApplicationsPerDay,
              request.body.maxApplicationsPerWeek,
              request.body.expiresAt ?? null
            ]
          );
          const created = inserted.rows[0];
          await client.query(
            `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
             VALUES ($1, 'job_agent.permission.granted', 'automation_permission', $2, 'success', $3::jsonb)`,
            [user.id, created.id, JSON.stringify({
              consentVersion: JOB_AGENT_CONSENT_VERSION,
              maxApplicationsPerDay: request.body.maxApplicationsPerDay,
              maxApplicationsPerWeek: request.body.maxApplicationsPerWeek
            })]
          );
          return created;
        });
        return reply.code(201).send({ permission });
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          return reply.code(409).send({ error: "An active automation permission already exists. Pause or revoke it before granting a new one." });
        }
        throw error;
      }
    }
  );

  app.post<{ Params: { permissionId: string } }>(
    "/job-applications/automation-permissions/:permissionId/pause",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 hour" } },
      schema: { params: { type: "object", additionalProperties: false, required: ["permissionId"], properties: { permissionId: { type: "string", format: "uuid" } } } }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      const permission = await withUserTransaction(pool, user.id, async client => {
        const updated = await client.query(
          `UPDATE applicant_automation_permissions
              SET status = 'paused', paused_at = now()
            WHERE id = $1 AND applicant_user_id = $2 AND status = 'active'
              AND (expires_at IS NULL OR expires_at > now())
            RETURNING id, status, paused_at`,
          [request.params.permissionId, user.id]
        );
        const row = updated.rows[0];
        if (row) await client.query(
          `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome)
           VALUES ($1, 'job_agent.permission.paused', 'automation_permission', $2, 'success')`,
          [user.id, row.id]
        );
        return row;
      });
      if (!permission) return reply.code(404).send({ error: "Active permission not found for this account." });
      return reply.send({ permission });
    }
  );

  app.post<{ Params: { permissionId: string } }>(
    "/job-applications/automation-permissions/:permissionId/revoke",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 hour" } },
      schema: { params: { type: "object", additionalProperties: false, required: ["permissionId"], properties: { permissionId: { type: "string", format: "uuid" } } } }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      const permission = await withUserTransaction(pool, user.id, async client => {
        const updated = await client.query(
          `UPDATE applicant_automation_permissions
              SET status = 'revoked', revoked_at = now()
            WHERE id = $1 AND applicant_user_id = $2 AND status IN ('active','paused')
            RETURNING id, status, revoked_at`,
          [request.params.permissionId, user.id]
        );
        const row = updated.rows[0];
        if (row) await client.query(
          `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome)
           VALUES ($1, 'job_agent.permission.revoked', 'automation_permission', $2, 'success')`,
          [user.id, row.id]
        );
        return row;
      });
      if (!permission) return reply.code(404).send({ error: "Permission not found or already inactive." });
      return reply.send({ permission });
    }
  );
}
