-- FutureChange Stage 1 (AI Chatbot Database Foundation):
-- Persistent, user-isolated AI Chatbot conversations and ordered messages.
-- Apply ONCE as the Neon migration/table-owner role (e.g. `neondb_owner`)
-- after `013_financial_system` has been applied. Never apply via `futurechange_runtime`.

-- 1. Verify prerequisite security & schema foundation from migrations 001..013.
DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '013_financial_system') THEN
    RAISE EXCEPTION 'Migration 013_financial_system must be applied before 014_ai_chatbot.';
  END IF;

  IF to_regclass('public.individual_private_resources') IS NULL THEN
    RAISE EXCEPTION 'Table public.individual_private_resources is missing (apply 010_private_resources_and_cleanup first).';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'futurechange_app') THEN
    RAISE EXCEPTION 'Restricted role futurechange_app is missing (apply 009_database_security_and_rls first).';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'current_app_user_id'
  ) THEN
    RAISE EXCEPTION 'Function public.current_app_user_id() is missing (apply 009_database_security_and_rls first).';
  END IF;
END;
$$;

-- 2. User-owned AI Chatbot conversation threads.
--    Composite foreign key to individual_private_resources(id, owner_user_id, resource_type)
--    guarantees a conversation can never attach another user's private career artifact.
CREATE TABLE IF NOT EXISTS ai_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  goal_type text NOT NULL DEFAULT 'general'
    CHECK (goal_type IN ('general', 'resume_review', 'role_gap', 'interview_prep')),
  context_resource_id uuid,
  context_resource_type text
    CHECK (
      context_resource_type IS NULL
      OR context_resource_type IN ('career_profile', 'resume', 'cover_letter', 'private_document')
    ),
  title text NOT NULL DEFAULT 'New AI Conversation'
    CHECK (length(trim(title)) >= 1 AND char_length(title) <= 200),
  model text NOT NULL DEFAULT 'gemini-4-hydrogen'
    CHECK (length(trim(model)) >= 1 AND char_length(model) <= 120),
  last_message_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, owner_user_id),
  CHECK (
    (context_resource_id IS NULL AND context_resource_type IS NULL)
    OR (context_resource_id IS NOT NULL AND context_resource_type IS NOT NULL)
  ),
  FOREIGN KEY (context_resource_id, owner_user_id, context_resource_type)
    REFERENCES individual_private_resources(id, owner_user_id, resource_type)
    ON DELETE SET NULL (context_resource_id, context_resource_type)
);

CREATE INDEX IF NOT EXISTS idx_ai_conversations_owner_recent
  ON ai_conversations (owner_user_id, last_message_at DESC)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ai_conversations_owner_all
  ON ai_conversations (owner_user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_conversations_context_resource
  ON ai_conversations (context_resource_id, owner_user_id)
  WHERE context_resource_id IS NOT NULL;

-- 3. Ordered individual messages belonging strictly to the same owner as their conversation.
--    Composite FK (conversation_id, owner_user_id) blocks cross-user message injection even
--    outside RLS, while UNIQUE (conversation_id, sequence_num) preserves deterministic turn order.
CREATE TABLE IF NOT EXISTS ai_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  sequence_num integer NOT NULL CHECK (sequence_num > 0),
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL CHECK (length(trim(content)) >= 1 AND char_length(content) <= 32000),
  model text CHECK (model IS NULL OR (length(trim(model)) >= 1 AND char_length(model) <= 120)),
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'failed')),
  error_code text CHECK (error_code IS NULL OR (length(trim(error_code)) >= 1 AND char_length(error_code) <= 80)),
  context_view text CHECK (context_view IS NULL OR (length(trim(context_view)) >= 1 AND char_length(context_view) <= 64)),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, sequence_num),
  FOREIGN KEY (conversation_id, owner_user_id)
    REFERENCES ai_conversations(id, owner_user_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ai_messages_conversation_seq
  ON ai_messages (conversation_id, sequence_num ASC);

CREATE INDEX IF NOT EXISTS idx_ai_messages_owner_created
  ON ai_messages (owner_user_id, created_at DESC);

-- 4. Enable and force Row-Level Security on both chatbot tables.
--    All rows are strictly private to owner_user_id = public.current_app_user_id();
--    unscoped pooled queries (where current_app_user_id() is NULL) see and mutate zero rows.
ALTER TABLE ai_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_conversations FORCE ROW LEVEL SECURITY;

ALTER TABLE ai_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_messages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_conversations_owner_all ON ai_conversations;
CREATE POLICY ai_conversations_owner_all ON ai_conversations
  FOR ALL
  USING (owner_user_id = public.current_app_user_id())
  WITH CHECK (owner_user_id = public.current_app_user_id());

DROP POLICY IF EXISTS ai_messages_owner_all ON ai_messages;
CREATE POLICY ai_messages_owner_all ON ai_messages
  FOR ALL
  USING (owner_user_id = public.current_app_user_id())
  WITH CHECK (owner_user_id = public.current_app_user_id());

-- 5. Least-privilege permissions for futurechange_app (inherited by futurechange_runtime).
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_conversations, ai_messages TO futurechange_app;

-- 6. Record migration version in schema_migrations.
INSERT INTO schema_migrations (version)
VALUES ('014_ai_chatbot')
ON CONFLICT (version) DO NOTHING;

COMMENT ON TABLE ai_conversations IS
  'User-owned FutureChange AI Chatbot conversation threads protected by forced RLS and owner-scoped private resource references.';
COMMENT ON TABLE ai_messages IS
  'Ordered user prompts and AI assistant responses strictly isolated to the owning conversation and user.';
