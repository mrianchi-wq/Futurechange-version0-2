-- FutureChange Stage 2: require verified email ownership before invitation acceptance.
-- Ordinary registration currently creates an account before email verification.
-- Reuse the existing hashed, expiring Owner identity challenge store and delivery
-- provider, but add a dedicated account-email verification challenge purpose.

ALTER TABLE public.owner_identity_challenges
  DROP CONSTRAINT IF EXISTS owner_identity_challenges_challenge_type_check;

ALTER TABLE public.owner_identity_challenges
  ADD CONSTRAINT owner_identity_challenges_challenge_type_check
  CHECK (
    challenge_type IN (
      'owner_enrollment_email',
      'owner_login_step_up',
      'email_change',
      'phone_change',
      'lost_contact_recovery',
      'account_email_verification'
    )
  );

-- The helper is used only by invitation RLS and transition enforcement. A matching
-- but unverified account email is not sufficient proof of mailbox ownership.
CREATE OR REPLACE FUNCTION public.current_user_email_matches(target_email text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.app_users u
     WHERE u.id = public.current_app_user_id()
       AND lower(u.email) = lower(target_email)
       AND u.email_verified_at IS NOT NULL
  );
$$;

INSERT INTO public.schema_migrations (version)
VALUES ('016_verified_email_required_for_invitations')
ON CONFLICT (version) DO NOTHING;
