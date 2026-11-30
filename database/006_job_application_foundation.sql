-- FutureChange Stage 2: applicant-controlled AI job application foundation.
-- All career/application records remain owned by the individual applicant.
-- This migration stores consent scope and application history, never external credentials.

CREATE TABLE applicant_automation_permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  applicant_user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  consent_version text NOT NULL CHECK (length(consent_version) BETWEEN 1 AND 40),
  scope jsonb NOT NULL CHECK (jsonb_typeof(scope) = 'object'),
  max_applications_per_day integer NOT NULL CHECK (max_applications_per_day BETWEEN 1 AND 100),
  max_applications_per_week integer NOT NULL CHECK (max_applications_per_week BETWEEN 1 AND 500),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','revoked','expired')),
  granted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  paused_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at IS NULL OR expires_at > granted_at),
  CHECK (max_applications_per_day <= max_applications_per_week),
  CHECK ((status <> 'revoked') OR revoked_at IS NOT NULL),
  UNIQUE (id, applicant_user_id)
);

CREATE UNIQUE INDEX idx_applicant_one_active_automation_permission
  ON applicant_automation_permissions(applicant_user_id)
  WHERE status = 'active';

CREATE INDEX idx_applicant_automation_permissions_history
  ON applicant_automation_permissions(applicant_user_id, granted_at DESC);

CREATE TABLE job_application_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  applicant_user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  permission_id uuid,
  source_key text NOT NULL CHECK (length(source_key) BETWEEN 1 AND 120),
  external_job_id text,
  job_title text NOT NULL CHECK (length(job_title) BETWEEN 1 AND 240),
  employer_name text,
  job_location text,
  job_url text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN (
    'draft','queued','submitted','received','under_review',
    'interview_requested','assessment_requested','selected',
    'rejected','withdrawn','blocked','failed','status_unknown'
  )),
  submission_mode text NOT NULL CHECK (submission_mode IN ('manual','advance_permission')),
  idempotency_key text NOT NULL,
  submitted_at timestamptz,
  external_confirmation_ref text,
  status_source text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (applicant_user_id, idempotency_key),
  UNIQUE (id, applicant_user_id),
  FOREIGN KEY (permission_id, applicant_user_id)
    REFERENCES applicant_automation_permissions(id, applicant_user_id)
    ON DELETE SET NULL (permission_id),
  CHECK (job_url IS NULL OR job_url ~ '^https?://'),
  CHECK (submitted_at IS NULL OR status IN (
    'submitted','received','under_review','interview_requested',
    'assessment_requested','selected','rejected','withdrawn'
  ))
);

CREATE INDEX idx_job_applications_applicant_status
  ON job_application_records(applicant_user_id, status, updated_at DESC);

CREATE INDEX idx_job_applications_permission
  ON job_application_records(permission_id, created_at DESC);

CREATE TABLE job_application_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL,
  applicant_user_id uuid NOT NULL,
  event_type text NOT NULL CHECK (length(event_type) BETWEEN 1 AND 100),
  from_status text,
  to_status text,
  source_key text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (application_id, applicant_user_id)
    REFERENCES job_application_records(id, applicant_user_id)
    ON DELETE CASCADE
);

CREATE INDEX idx_job_application_events_applicant_time
  ON job_application_events(applicant_user_id, occurred_at DESC);

CREATE INDEX idx_job_application_events_application_time
  ON job_application_events(application_id, occurred_at DESC);

COMMENT ON TABLE applicant_automation_permissions IS
  'Versioned, applicant-owned advance authorization for bounded job-application automation; revocation stops future submissions.';
COMMENT ON TABLE job_application_records IS
  'Applicant-owned job application records. Agency access requires a separate explicit data-access grant.';
COMMENT ON TABLE job_application_events IS
  'Application activity/status history for applicant review and notification processing; immutability controls are a later hardening task.';
