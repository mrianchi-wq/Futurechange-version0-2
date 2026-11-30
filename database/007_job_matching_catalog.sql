-- FutureChange Stage 2: trusted vacancy catalogue for matching.
-- Vacancy ingestion is restricted to reviewed partner integrations/admin tooling.
-- No public applicant endpoint can insert or promote a source.

CREATE TABLE job_source_registry (
  source_key text PRIMARY KEY CHECK (source_key ~ '^[a-z0-9][a-z0-9._-]{1,79}$'),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 160),
  source_type text NOT NULL CHECK (source_type IN ('partner_api','employer_feed','agency_feed','approved_public_feed')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','paused','revoked')),
  terms_reviewed_at timestamptz,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'approved' OR (terms_reviewed_at IS NOT NULL AND approved_at IS NOT NULL))
);

CREATE TABLE job_vacancies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_key text NOT NULL REFERENCES job_source_registry(source_key) ON UPDATE CASCADE ON DELETE RESTRICT,
  external_job_id text NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 240),
  employer_name text NOT NULL CHECK (length(employer_name) BETWEEN 1 AND 200),
  location text,
  work_mode text NOT NULL CHECK (work_mode IN ('remote','hybrid','on_site')),
  employment_type text NOT NULL CHECK (length(employment_type) BETWEEN 1 AND 80),
  description text NOT NULL DEFAULT '',
  keywords text[] NOT NULL DEFAULT '{}',
  salary_min numeric(14,2),
  salary_currency char(3),
  job_url text NOT NULL CHECK (job_url ~ '^https?://'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','expired','removed')),
  source_verified_at timestamptz NOT NULL,
  published_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_key, external_job_id),
  CHECK (salary_min IS NULL OR salary_min >= 0),
  CHECK ((salary_min IS NULL AND salary_currency IS NULL) OR (salary_min IS NOT NULL AND salary_currency ~ '^[A-Z]{3}$'))
);

CREATE INDEX idx_job_vacancies_active_source
  ON job_vacancies(source_key, status, updated_at DESC)
  WHERE status = 'open';

CREATE INDEX idx_job_vacancies_keywords
  ON job_vacancies USING gin(keywords);

COMMENT ON TABLE job_source_registry IS
  'Reviewed vacancy sources. Approval requires a terms review timestamp; no public route may approve sources.';
COMMENT ON TABLE job_vacancies IS
  'Vacancies imported from approved sources only; applicant-facing APIs are read-only.';
