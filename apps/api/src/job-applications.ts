import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { loadSession } from "./auth.js";
import { withUserTransaction } from "./tenant-context.js";
import { rankVacancies, type JobMatchScope, type VacancyCandidate } from "./job-matching.js";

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
    "/job-applications/matches",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const result = await withUserTransaction(pool, user.id, async client => {
        const permissionResult = await client.query(
          `SELECT id, scope
             FROM applicant_automation_permissions
            WHERE applicant_user_id = $1 AND status = 'active'
              AND (expires_at IS NULL OR expires_at > now())
            ORDER BY granted_at DESC
            LIMIT 1`,
          [user.id]
        );
        const permission = permissionResult.rows[0];
        if (!permission) return { permission: null, matches: [] as unknown[] };

        const scope = permission.scope as JobMatchScope;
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
        return { permission, matches };
      });

      if (!result.permission) {
        return reply.code(409).send({ error: "An active advance-application permission is required before matching can use your saved preferences." });
      }
      return reply.send({
        matches: result.matches,
        count: result.matches.length,
        generatedAt: new Date().toISOString(),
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
