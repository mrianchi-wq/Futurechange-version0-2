-- FutureChange Stage 2: enforce who may accept or revoke a workspace invitation.
-- Column-level grants restrict which fields may change; this trigger binds each
-- allowed transition to the correct actor so a workspace manager cannot accept
-- an invitation on behalf of its recipient.

CREATE OR REPLACE FUNCTION public.enforce_workspace_invitation_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.accepted_at IS DISTINCT FROM OLD.accepted_at THEN
    IF OLD.accepted_at IS NOT NULL
       OR NEW.accepted_at IS NULL
       OR OLD.revoked_at IS NOT NULL
       OR OLD.expires_at <= now()
       OR NOT public.current_user_email_matches(OLD.invited_email) THEN
      RAISE EXCEPTION 'Only the matching invitee may accept a pending, unexpired invitation.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    IF OLD.revoked_at IS NOT NULL
       OR NEW.revoked_at IS NULL
       OR OLD.accepted_at IS NOT NULL
       OR NOT public.is_workspace_manager(OLD.workspace_id) THEN
      RAISE EXCEPTION 'Only an active workspace manager may revoke a pending invitation.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_workspace_invitation_transition ON public.workspace_invitations;
CREATE TRIGGER trg_workspace_invitation_transition
  BEFORE UPDATE ON public.workspace_invitations
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_workspace_invitation_transition();

INSERT INTO public.schema_migrations (version)
VALUES ('015_workspace_invitation_actor_enforcement')
ON CONFLICT (version) DO NOTHING;
