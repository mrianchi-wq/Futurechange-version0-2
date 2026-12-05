-- Register the Remotive public remote-jobs API as a pending integration.
-- It is intentionally NOT approved here: an owner must review current source terms
-- and explicitly set terms_reviewed_at/approved_at before applicant searches can use it.
INSERT INTO job_source_registry (source_key, display_name, source_type, status)
VALUES ('remotive', 'Remotive Remote Jobs', 'approved_public_feed', 'pending')
ON CONFLICT (source_key) DO NOTHING;
