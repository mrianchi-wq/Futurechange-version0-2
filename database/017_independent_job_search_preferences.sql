-- Keep ordinary job discovery preferences separate from consent to automated applications.
-- An applicant can search and compare vacancies without granting the Job Application Agent permission.

CREATE TABLE public.applicant_job_search_preferences (
  applicant_user_id uuid PRIMARY KEY REFERENCES public.app_users(id) ON DELETE CASCADE,
  preferences jsonb NOT NULL CHECK (jsonb_typeof(preferences) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.applicant_job_search_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.applicant_job_search_preferences FORCE ROW LEVEL SECURITY;

CREATE POLICY applicant_job_search_preferences_owner_all
  ON public.applicant_job_search_preferences
  FOR ALL
  USING (applicant_user_id = public.current_app_user_id())
  WITH CHECK (applicant_user_id = public.current_app_user_id());

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.applicant_job_search_preferences
  TO futurechange_app;

INSERT INTO public.schema_migrations (version)
VALUES ('017_independent_job_search_preferences')
ON CONFLICT (version) DO NOTHING;

COMMENT ON TABLE public.applicant_job_search_preferences IS
  'Applicant-owned job discovery preferences. Reading and matching vacancies does not grant automated application consent.';
