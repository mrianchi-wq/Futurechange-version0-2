import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { loadSession } from "./auth.js";
import {
  formatSafeGeminiError,
  generateServerGeminiChatReply,
  getGeminiConfigurationStatus,
  MAX_GEMINI_CONTEXT_TURNS,
  resolveGeminiModel,
  verifyGeminiConnection,
  type AiCareerGoalType,
  type AiChatTurn,
  type AttachedCareerResourceContext
} from "./gemini.js";
import { withUserTransaction } from "./tenant-context.js";

const GOAL_TYPES: readonly AiCareerGoalType[] = [
  "general",
  "resume_review",
  "role_gap",
  "interview_prep"
] as const;

export type AiRoutesOptions = {
  generateReply?: typeof generateServerGeminiChatReply;
};

type ConversationRow = {
  id: string;
  goal_type: AiCareerGoalType;
  context_resource_id: string | null;
  context_resource_type: string | null;
  context_resource_title?: string | null;
  title: string;
  model: string;
  last_message_at: string;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  message_count?: number;
};

type MessageRow = {
  id: string;
  conversation_id: string;
  sequence_num: number;
  role: "user" | "assistant";
  content: string;
  model: string | null;
  status: "completed" | "failed";
  error_code: string | null;
  context_view: string | null;
  created_at: string;
};

type ResourceRow = {
  id: string;
  resource_type: string;
  title: string;
  content_summary: string;
};

function deriveConversationTitle(prompt: string): string {
  const collapsed = prompt.replace(/\s+/g, " ").trim();
  if (!collapsed) return "New AI Conversation";
  if (collapsed.length <= 72) return collapsed;
  return `${collapsed.slice(0, 69).trimEnd()}...`;
}

function sanitizeContextView(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

async function loadOwnedResource(
  client: PoolClient,
  ownerUserId: string,
  resourceId: string
): Promise<ResourceRow | null> {
  const res = await client.query<ResourceRow>(
    `SELECT id, resource_type, title, content_summary
       FROM individual_private_resources
      WHERE id = $1
        AND owner_user_id = $2
      LIMIT 1`,
    [resourceId, ownerUserId]
  );
  return res.rows[0] ?? null;
}

async function loadConversationWithMeta(
  client: PoolClient,
  ownerUserId: string,
  conversationId: string
): Promise<ConversationRow | null> {
  const res = await client.query<ConversationRow>(
    `SELECT c.id, c.goal_type, c.context_resource_id, c.context_resource_type,
            r.title AS context_resource_title,
            c.title, c.model, c.last_message_at, c.archived_at, c.created_at, c.updated_at,
            (
              SELECT count(*)::int
                FROM ai_messages m
               WHERE m.conversation_id = c.id
                 AND m.owner_user_id = c.owner_user_id
            ) AS message_count
       FROM ai_conversations c
       LEFT JOIN individual_private_resources r
         ON r.id = c.context_resource_id
        AND r.owner_user_id = c.owner_user_id
      WHERE c.id = $1
        AND c.owner_user_id = $2
      LIMIT 1`,
    [conversationId, ownerUserId]
  );
  return res.rows[0] ?? null;
}

export async function registerAiRoutes(
  app: FastifyInstance,
  pool: Pool,
  options: AiRoutesOptions = {}
): Promise<void> {
  const generateReply = options.generateReply ?? generateServerGeminiChatReply;

  app.get("/ai/status", async (request, reply) => {
    const user = await loadSession(pool, request);
    if (!user) {
      return reply.code(401).send({ error: "Authentication required." });
    }
    return reply.send(getGeminiConfigurationStatus());
  });

  app.post(
    "/ai/verify",
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: "1 minute"
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) {
        return reply.code(401).send({ error: "Authentication required." });
      }
      if (user.role !== "master_owner") {
        return reply.code(403).send({ error: "Master Owner access required." });
      }

      try {
        const verified = await verifyGeminiConnection();
        return reply.send(verified);
      } catch (err) {
        const safe = formatSafeGeminiError(err);
        return reply.code(safe.statusCode).send({
          ok: false,
          reason: safe.reason,
          error: safe.error
        });
      }
    }
  );

  app.get<{ Querystring: { includeArchived?: string; limit?: string } }>(
    "/ai/conversations",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            includeArchived: { type: "string", enum: ["true", "false"] },
            limit: { type: "string", pattern: "^[0-9]{1,2}$" }
          }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const includeArchived = request.query.includeArchived === "true";
      const parsedLimit = Number(request.query.limit ?? 25);
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(50, Math.max(1, Math.trunc(parsedLimit)))
        : 25;

      const conversations = await withUserTransaction(pool, user.id, async client => {
        const result = await client.query<ConversationRow>(
          `SELECT c.id, c.goal_type, c.context_resource_id, c.context_resource_type,
                  r.title AS context_resource_title,
                  c.title, c.model, c.last_message_at, c.archived_at, c.created_at, c.updated_at,
                  (
                    SELECT count(*)::int
                      FROM ai_messages m
                     WHERE m.conversation_id = c.id
                       AND m.owner_user_id = c.owner_user_id
                  ) AS message_count
             FROM ai_conversations c
             LEFT JOIN individual_private_resources r
               ON r.id = c.context_resource_id
              AND r.owner_user_id = c.owner_user_id
            WHERE c.owner_user_id = $1
              AND ($2::boolean OR c.archived_at IS NULL)
            ORDER BY c.last_message_at DESC, c.updated_at DESC
            LIMIT $3`,
          [user.id, includeArchived, limit]
        );
        return result.rows;
      });

      return reply.send({ conversations });
    }
  );

  app.post<{
    Body: { title?: string; goalType?: AiCareerGoalType; contextResourceId?: string };
  }>(
    "/ai/conversations",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            title: { type: "string", minLength: 1, maxLength: 200 },
            goalType: { type: "string", enum: GOAL_TYPES },
            contextResourceId: { type: "string", format: "uuid" }
          }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const cleanTitle = request.body?.title?.trim() || "New AI Conversation";
      const goalType: AiCareerGoalType = request.body?.goalType ?? "general";
      const requestedResourceId = request.body?.contextResourceId ?? null;
      const defaultModel = resolveGeminiModel();

      const outcome = await withUserTransaction(pool, user.id, async client => {
        let resource: ResourceRow | null = null;
        if (requestedResourceId) {
          resource = await loadOwnedResource(client, user.id, requestedResourceId);
          if (!resource) {
            return { kind: "resource_not_found" as const };
          }
        }

        const inserted = await client.query<{ id: string }>(
          `INSERT INTO ai_conversations
             (owner_user_id, goal_type, context_resource_id, context_resource_type, title, model)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id`,
          [
            user.id,
            goalType,
            resource?.id ?? null,
            resource?.resource_type ?? null,
            cleanTitle,
            defaultModel
          ]
        );
        const conversationId = inserted.rows[0].id;
        await client.query(
          `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
           VALUES ($1, 'ai.conversation.created', 'ai_conversation', $2, 'success', $3::jsonb)`,
          [user.id, conversationId, JSON.stringify({ goalType })]
        );
        const conversation = await loadConversationWithMeta(client, user.id, conversationId);
        return { kind: "ok" as const, conversation: conversation! };
      });

      if (outcome.kind === "resource_not_found") {
        return reply.code(404).send({ error: "Attached career resource was not found in your personal vault." });
      }
      return reply.code(201).send({ conversation: outcome.conversation });
    }
  );

  app.get<{ Params: { conversationId: string } }>(
    "/ai/conversations/:conversationId",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["conversationId"],
          properties: { conversationId: { type: "string", format: "uuid" } }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const detail = await withUserTransaction(pool, user.id, async client => {
        const conversation = await loadConversationWithMeta(client, user.id, request.params.conversationId);
        if (!conversation) return null;

        const messagesRes = await client.query<MessageRow>(
          `SELECT id, conversation_id, sequence_num, role, content, model, status, error_code, context_view, created_at
             FROM ai_messages
            WHERE conversation_id = $1
              AND owner_user_id = $2
            ORDER BY sequence_num ASC, created_at ASC
            LIMIT 200`,
          [conversation.id, user.id]
        );
        return { conversation, messages: messagesRes.rows };
      });

      if (!detail) {
        return reply.code(404).send({ error: "Conversation not found." });
      }
      return reply.send(detail);
    }
  );

  app.patch<{
    Params: { conversationId: string };
    Body: {
      title?: string;
      archived?: boolean;
      goalType?: AiCareerGoalType;
      contextResourceId?: string | null;
    };
  }>(
    "/ai/conversations/:conversationId",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["conversationId"],
          properties: { conversationId: { type: "string", format: "uuid" } }
        },
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: {
            title: { type: "string", minLength: 1, maxLength: 200 },
            archived: { type: "boolean" },
            goalType: { type: "string", enum: GOAL_TYPES },
            contextResourceId: { type: ["string", "null"], format: "uuid" }
          }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const trimmedTitle = request.body.title !== undefined ? request.body.title.trim() : undefined;
      if (trimmedTitle !== undefined && trimmedTitle.length === 0) {
        return reply.code(400).send({ error: "Conversation title cannot be blank." });
      }

      const outcome = await withUserTransaction(pool, user.id, async client => {
        const existing = await client.query<{
          id: string;
          title: string;
          goal_type: AiCareerGoalType;
          context_resource_id: string | null;
          context_resource_type: string | null;
          archived_at: string | null;
        }>(
          `SELECT id, title, goal_type, context_resource_id, context_resource_type, archived_at
             FROM ai_conversations
            WHERE id = $1
              AND owner_user_id = $2
            FOR UPDATE`,
          [request.params.conversationId, user.id]
        );
        const current = existing.rows[0];
        if (!current) return { kind: "not_found" as const };

        let nextResourceId = current.context_resource_id;
        let nextResourceType = current.context_resource_type;
        if (request.body.contextResourceId !== undefined) {
          if (request.body.contextResourceId === null) {
            nextResourceId = null;
            nextResourceType = null;
          } else {
            const owned = await loadOwnedResource(client, user.id, request.body.contextResourceId);
            if (!owned) return { kind: "resource_not_found" as const };
            nextResourceId = owned.id;
            nextResourceType = owned.resource_type;
          }
        }

        const nextArchivedAt =
          request.body.archived === undefined
            ? current.archived_at
            : request.body.archived
              ? (current.archived_at ?? new Date().toISOString())
              : null;

        await client.query(
          `UPDATE ai_conversations
              SET title = $3,
                  goal_type = $4,
                  context_resource_id = $5,
                  context_resource_type = $6,
                  archived_at = $7,
                  updated_at = now()
            WHERE id = $1
              AND owner_user_id = $2`,
          [
            current.id,
            user.id,
            trimmedTitle ?? current.title,
            request.body.goalType ?? current.goal_type,
            nextResourceId,
            nextResourceType,
            nextArchivedAt
          ]
        );

        const auditAction =
          request.body.archived === true
            ? "ai.conversation.archived"
            : request.body.archived === false
              ? "ai.conversation.unarchived"
              : "ai.conversation.updated";
        await client.query(
          `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome)
           VALUES ($1, $2, 'ai_conversation', $3, 'success')`,
          [user.id, auditAction, current.id]
        );

        const updated = await loadConversationWithMeta(client, user.id, current.id);
        return { kind: "ok" as const, conversation: updated! };
      });

      if (outcome.kind === "not_found") {
        return reply.code(404).send({ error: "Conversation not found." });
      }
      if (outcome.kind === "resource_not_found") {
        return reply.code(404).send({ error: "Attached career resource was not found in your personal vault." });
      }
      return reply.send({ conversation: outcome.conversation });
    }
  );

  app.delete<{ Params: { conversationId: string } }>(
    "/ai/conversations/:conversationId",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["conversationId"],
          properties: { conversationId: { type: "string", format: "uuid" } }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const deleted = await withUserTransaction(pool, user.id, async client => {
        const res = await client.query<{ id: string }>(
          `DELETE FROM ai_conversations
            WHERE id = $1
              AND owner_user_id = $2
            RETURNING id`,
          [request.params.conversationId, user.id]
        );
        if (!res.rowCount) return false;
        await client.query(
          `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome)
           VALUES ($1, 'ai.conversation.deleted', 'ai_conversation', $2, 'success')`,
          [user.id, res.rows[0].id]
        );
        return true;
      });

      if (!deleted) {
        return reply.code(404).send({ error: "Conversation not found." });
      }
      return reply.send({ deleted: true, conversationId: request.params.conversationId });
    }
  );

  async function handleChatSend(
    request: FastifyRequest,
    reply: FastifyReply,
    input: {
      conversationId?: string;
      prompt: string;
      goalType?: AiCareerGoalType;
      contextResourceId?: string | null;
      contextView?: string;
    }
  ) {
    const user = await loadSession(pool, request);
    if (!user) return reply.code(401).send({ error: "Authentication required." });

    const cleanPrompt = input.prompt.trim();
    if (!cleanPrompt) {
      return reply.code(400).send({ error: "Enter a message before sending." });
    }
    const cleanContextView = sanitizeContextView(input.contextView);
    const configuredModel = resolveGeminiModel();

    // Phase 1: Short transaction — verify ownership, resolve context resource,
    // load bounded completed turns, and persist the user's message.
    const phase1 = await withUserTransaction(pool, user.id, async client => {
      let conversationId = input.conversationId;
      let goalType: AiCareerGoalType = input.goalType ?? "general";
      let resourceId: string | null = null;
      let resourceType: string | null = null;
      let titleToSet: string | null = null;

      if (conversationId) {
        const convRes = await client.query<{
          id: string;
          goal_type: AiCareerGoalType;
          context_resource_id: string | null;
          context_resource_type: string | null;
          title: string;
          archived_at: string | null;
        }>(
          `SELECT id, goal_type, context_resource_id, context_resource_type, title, archived_at
             FROM ai_conversations
            WHERE id = $1
              AND owner_user_id = $2
            FOR UPDATE`,
          [conversationId, user.id]
        );
        const existingConv = convRes.rows[0];
        if (!existingConv) {
          return { kind: "not_found" as const };
        }
        if (existingConv.archived_at) {
          return { kind: "archived" as const };
        }
        goalType = input.goalType ?? existingConv.goal_type;
        resourceId = existingConv.context_resource_id;
        resourceType = existingConv.context_resource_type;
        if (existingConv.title === "New AI Conversation") {
          titleToSet = deriveConversationTitle(cleanPrompt);
        }
      }

      if (input.contextResourceId !== undefined) {
        if (input.contextResourceId === null) {
          resourceId = null;
          resourceType = null;
        } else {
          const owned = await loadOwnedResource(client, user.id, input.contextResourceId);
          if (!owned) {
            return { kind: "resource_not_found" as const };
          }
          resourceId = owned.id;
          resourceType = owned.resource_type;
        }
      }

      let attachedResource: AttachedCareerResourceContext | null = null;
      if (resourceId) {
        const owned = await loadOwnedResource(client, user.id, resourceId);
        if (owned) {
          attachedResource = {
            title: owned.title,
            resourceType: owned.resource_type,
            contentSummary: owned.content_summary
          };
        }
      }

      if (!conversationId) {
        const derivedTitle = deriveConversationTitle(cleanPrompt);
        const createdConv = await client.query<{ id: string }>(
          `INSERT INTO ai_conversations
             (owner_user_id, goal_type, context_resource_id, context_resource_type, title, model)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id`,
          [user.id, goalType, resourceId, resourceType, derivedTitle, configuredModel]
        );
        conversationId = createdConv.rows[0].id;
      } else {
        await client.query(
          `UPDATE ai_conversations
              SET goal_type = $3,
                  context_resource_id = $4,
                  context_resource_type = $5,
                  title = COALESCE($6, title),
                  last_message_at = now(),
                  updated_at = now()
            WHERE id = $1
              AND owner_user_id = $2`,
          [conversationId, user.id, goalType, resourceId, resourceType, titleToSet]
        );
      }

      const historyRes = await client.query<{ role: "user" | "assistant"; content: string }>(
        `SELECT role, content
           FROM ai_messages
          WHERE conversation_id = $1
            AND owner_user_id = $2
            AND status = 'completed'
          ORDER BY sequence_num DESC
          LIMIT $3`,
        [conversationId, user.id, MAX_GEMINI_CONTEXT_TURNS]
      );
      const history: AiChatTurn[] = historyRes.rows.reverse();

      const seqRes = await client.query<{ next_seq: number }>(
        `SELECT COALESCE(MAX(sequence_num), 0)::int + 1 AS next_seq
           FROM ai_messages
          WHERE conversation_id = $1
            AND owner_user_id = $2`,
        [conversationId, user.id]
      );
      const nextSeq = seqRes.rows[0]?.next_seq ?? 1;

      const userMsgRes = await client.query<MessageRow>(
        `INSERT INTO ai_messages
           (conversation_id, owner_user_id, sequence_num, role, content, model, status, context_view)
         VALUES ($1, $2, $3, 'user', $4, NULL, 'completed', $5)
         RETURNING id, conversation_id, sequence_num, role, content, model, status, error_code, context_view, created_at`,
        [conversationId, user.id, nextSeq, cleanPrompt, cleanContextView]
      );

      const conversation = await loadConversationWithMeta(client, user.id, conversationId);
      return {
        kind: "ok" as const,
        conversation: conversation!,
        userMessage: userMsgRes.rows[0],
        history,
        goalType,
        attachedResource
      };
    });

    if (phase1.kind === "not_found") {
      return reply.code(404).send({ error: "Conversation not found." });
    }
    if (phase1.kind === "archived") {
      return reply.code(409).send({ error: "Archived conversations are read-only. Start a new chat or unarchive it first." });
    }
    if (phase1.kind === "resource_not_found") {
      return reply.code(404).send({ error: "Attached career resource was not found in your personal vault." });
    }

    // Phase 2: Call Gemini outside any open database transaction so Neon pooled
    // connections are never held idle during external AI API I/O.
    let geminiResult: { text: string; model: string } | null = null;
    let safeFailure: { statusCode: number; reason: string; error: string } | null = null;
    try {
      geminiResult = await generateReply({
        history: phase1.history,
        userPrompt: cleanPrompt,
        goalType: phase1.goalType,
        contextView: cleanContextView,
        attachedResource: phase1.attachedResource,
        userRole: user.role
      });
    } catch (err) {
      safeFailure = formatSafeGeminiError(err);
    }

    // Phase 3: Short transaction — persist assistant message (completed or failed)
    // and record safe audit telemetry without storing raw prompt text.
    const phase3 = await withUserTransaction(pool, user.id, async client => {
      const seqRes = await client.query<{ next_seq: number }>(
        `SELECT COALESCE(MAX(sequence_num), 0)::int + 1 AS next_seq
           FROM ai_messages
          WHERE conversation_id = $1
            AND owner_user_id = $2`,
        [phase1.conversation.id, user.id]
      );
      const nextSeq = seqRes.rows[0]?.next_seq ?? phase1.userMessage.sequence_num + 1;

      if (geminiResult) {
        const assistantRes = await client.query<MessageRow>(
          `INSERT INTO ai_messages
             (conversation_id, owner_user_id, sequence_num, role, content, model, status, context_view)
           VALUES ($1, $2, $3, 'assistant', $4, $5, 'completed', $6)
           RETURNING id, conversation_id, sequence_num, role, content, model, status, error_code, context_view, created_at`,
          [phase1.conversation.id, user.id, nextSeq, geminiResult.text, geminiResult.model, cleanContextView]
        );
        await client.query(
          `UPDATE ai_conversations
              SET model = $3,
                  last_message_at = now(),
                  updated_at = now()
            WHERE id = $1
              AND owner_user_id = $2`,
          [phase1.conversation.id, user.id, geminiResult.model]
        );
        await client.query(
          `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
           VALUES ($1, 'ai.chat.completed', 'ai_conversation', $2, 'success', $3::jsonb)`,
          [
            user.id,
            phase1.conversation.id,
            JSON.stringify({ goalType: phase1.goalType, model: geminiResult.model })
          ]
        );
        const updatedConv = await loadConversationWithMeta(client, user.id, phase1.conversation.id);
        return {
          ok: true as const,
          conversation: updatedConv ?? phase1.conversation,
          assistantMessage: assistantRes.rows[0]
        };
      }

      const failure = safeFailure!;
      const failedRes = await client.query<MessageRow>(
        `INSERT INTO ai_messages
           (conversation_id, owner_user_id, sequence_num, role, content, model, status, error_code, context_view)
         VALUES ($1, $2, $3, 'assistant', $4, $5, 'failed', $6, $7)
         RETURNING id, conversation_id, sequence_num, role, content, model, status, error_code, context_view, created_at`,
        [
          phase1.conversation.id,
          user.id,
          nextSeq,
          failure.error,
          configuredModel,
          failure.reason,
          cleanContextView
        ]
      );
      await client.query(
        `UPDATE ai_conversations
            SET last_message_at = now(),
                updated_at = now()
          WHERE id = $1
            AND owner_user_id = $2`,
        [phase1.conversation.id, user.id]
      );
      await client.query(
        `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
         VALUES ($1, 'ai.chat.failed', 'ai_conversation', $2, 'denied', $3::jsonb)`,
        [
          user.id,
          phase1.conversation.id,
          JSON.stringify({ goalType: phase1.goalType, reason: failure.reason })
        ]
      );
      const updatedConv = await loadConversationWithMeta(client, user.id, phase1.conversation.id);
      return {
        ok: false as const,
        failure,
        conversation: updatedConv ?? phase1.conversation,
        assistantMessage: failedRes.rows[0]
      };
    });

    if (!phase3.ok) {
      return reply.code(phase3.failure.statusCode).send({
        error: phase3.failure.error,
        reason: phase3.failure.reason,
        conversation: phase3.conversation,
        userMessage: phase1.userMessage,
        assistantMessage: phase3.assistantMessage
      });
    }

    return reply.send({
      conversation: phase3.conversation,
      userMessage: phase1.userMessage,
      assistantMessage: phase3.assistantMessage
    });
  }

  app.post<{
    Params: { conversationId: string };
    Body: {
      prompt: string;
      goalType?: AiCareerGoalType;
      contextResourceId?: string | null;
      contextView?: string;
    };
  }>(
    "/ai/conversations/:conversationId/messages",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["conversationId"],
          properties: { conversationId: { type: "string", format: "uuid" } }
        },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["prompt"],
          properties: {
            prompt: { type: "string", minLength: 1, maxLength: 2000 },
            goalType: { type: "string", enum: GOAL_TYPES },
            contextResourceId: { type: ["string", "null"], format: "uuid" },
            contextView: { type: "string", minLength: 1, maxLength: 64 }
          }
        }
      }
    },
    async (request, reply) => {
      return handleChatSend(request, reply, {
        conversationId: request.params.conversationId,
        prompt: request.body.prompt,
        goalType: request.body.goalType,
        contextResourceId: request.body.contextResourceId,
        contextView: request.body.contextView
      });
    }
  );

  app.post<{
    Body: {
      conversationId?: string;
      prompt: string;
      goalType?: AiCareerGoalType;
      contextResourceId?: string | null;
      contextView?: string;
    };
  }>(
    "/ai/chat",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["prompt"],
          properties: {
            conversationId: { type: "string", format: "uuid" },
            prompt: { type: "string", minLength: 1, maxLength: 2000 },
            goalType: { type: "string", enum: GOAL_TYPES },
            contextResourceId: { type: ["string", "null"], format: "uuid" },
            contextView: { type: "string", minLength: 1, maxLength: 64 }
          }
        }
      }
    },
    async (request, reply) => {
      return handleChatSend(request, reply, request.body);
    }
  );

  app.post<{
    Params: { conversationId: string };
    Body: { contextView?: string };
  }>(
    "/ai/conversations/:conversationId/retry",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["conversationId"],
          properties: { conversationId: { type: "string", format: "uuid" } }
        },
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            contextView: { type: "string", minLength: 1, maxLength: 64 }
          }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const cleanContextView = sanitizeContextView(request.body?.contextView);
      const configuredModel = resolveGeminiModel();

      const prep = await withUserTransaction(pool, user.id, async client => {
        const convRes = await client.query<{
          id: string;
          goal_type: AiCareerGoalType;
          context_resource_id: string | null;
          archived_at: string | null;
        }>(
          `SELECT id, goal_type, context_resource_id, archived_at
             FROM ai_conversations
            WHERE id = $1
              AND owner_user_id = $2
            FOR UPDATE`,
          [request.params.conversationId, user.id]
        );
        const conv = convRes.rows[0];
        if (!conv) return { kind: "not_found" as const };
        if (conv.archived_at) return { kind: "archived" as const };

        const tailRes = await client.query<MessageRow>(
          `SELECT id, conversation_id, sequence_num, role, content, model, status, error_code, context_view, created_at
             FROM ai_messages
            WHERE conversation_id = $1
              AND owner_user_id = $2
            ORDER BY sequence_num DESC
            LIMIT 2`,
          [conv.id, user.id]
        );
        const latest = tailRes.rows[0];
        const previous = tailRes.rows[1];
        let targetUserMessage: MessageRow | null = null;
        if (latest && latest.role === "assistant" && latest.status === "failed" && previous?.role === "user") {
          await client.query(
            "DELETE FROM ai_messages WHERE id = $1 AND owner_user_id = $2",
            [latest.id, user.id]
          );
          targetUserMessage = previous;
        } else if (latest && latest.role === "user") {
          targetUserMessage = latest;
        }

        if (!targetUserMessage) {
          return { kind: "nothing_to_retry" as const };
        }

        const historyRes = await client.query<{ role: "user" | "assistant"; content: string }>(
          `SELECT role, content
             FROM ai_messages
            WHERE conversation_id = $1
              AND owner_user_id = $2
              AND status = 'completed'
              AND sequence_num < $3
            ORDER BY sequence_num DESC
            LIMIT $4`,
          [conv.id, user.id, targetUserMessage.sequence_num, MAX_GEMINI_CONTEXT_TURNS]
        );

        let attachedResource: AttachedCareerResourceContext | null = null;
        if (conv.context_resource_id) {
          const owned = await loadOwnedResource(client, user.id, conv.context_resource_id);
          if (owned) {
            attachedResource = {
              title: owned.title,
              resourceType: owned.resource_type,
              contentSummary: owned.content_summary
            };
          }
        }

        const conversation = await loadConversationWithMeta(client, user.id, conv.id);
        return {
          kind: "ok" as const,
          conversation: conversation!,
          goalType: conv.goal_type,
          userMessage: targetUserMessage,
          history: historyRes.rows.reverse(),
          attachedResource
        };
      });

      if (prep.kind === "not_found") {
        return reply.code(404).send({ error: "Conversation not found." });
      }
      if (prep.kind === "archived") {
        return reply.code(409).send({ error: "Archived conversations are read-only." });
      }
      if (prep.kind === "nothing_to_retry") {
        return reply.code(409).send({ error: "There is no failed or pending turn to retry." });
      }

      let geminiResult: { text: string; model: string } | null = null;
      let safeFailure: { statusCode: number; reason: string; error: string } | null = null;
      try {
        geminiResult = await generateReply({
          history: prep.history,
          userPrompt: prep.userMessage.content,
          goalType: prep.goalType,
          contextView: cleanContextView ?? prep.userMessage.context_view,
          attachedResource: prep.attachedResource,
          userRole: user.role
        });
      } catch (err) {
        safeFailure = formatSafeGeminiError(err);
      }

      const finish = await withUserTransaction(pool, user.id, async client => {
        const seqRes = await client.query<{ next_seq: number }>(
          `SELECT COALESCE(MAX(sequence_num), 0)::int + 1 AS next_seq
             FROM ai_messages
            WHERE conversation_id = $1
              AND owner_user_id = $2`,
          [prep.conversation.id, user.id]
        );
        const nextSeq = seqRes.rows[0]?.next_seq ?? prep.userMessage.sequence_num + 1;

        if (geminiResult) {
          const assistantRes = await client.query<MessageRow>(
            `INSERT INTO ai_messages
               (conversation_id, owner_user_id, sequence_num, role, content, model, status, context_view)
             VALUES ($1, $2, $3, 'assistant', $4, $5, 'completed', $6)
             RETURNING id, conversation_id, sequence_num, role, content, model, status, error_code, context_view, created_at`,
            [
              prep.conversation.id,
              user.id,
              nextSeq,
              geminiResult.text,
              geminiResult.model,
              cleanContextView ?? prep.userMessage.context_view
            ]
          );
          await client.query(
            `UPDATE ai_conversations
                SET model = $3,
                    last_message_at = now(),
                    updated_at = now()
              WHERE id = $1
                AND owner_user_id = $2`,
            [prep.conversation.id, user.id, geminiResult.model]
          );
          await client.query(
            `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
             VALUES ($1, 'ai.chat.completed', 'ai_conversation', $2, 'success', $3::jsonb)`,
            [
              user.id,
              prep.conversation.id,
              JSON.stringify({ goalType: prep.goalType, model: geminiResult.model, retry: true })
            ]
          );
          const updatedConv = await loadConversationWithMeta(client, user.id, prep.conversation.id);
          return {
            ok: true as const,
            conversation: updatedConv ?? prep.conversation,
            assistantMessage: assistantRes.rows[0]
          };
        }

        const failure = safeFailure!;
        const failedRes = await client.query<MessageRow>(
          `INSERT INTO ai_messages
             (conversation_id, owner_user_id, sequence_num, role, content, model, status, error_code, context_view)
           VALUES ($1, $2, $3, 'assistant', $4, $5, 'failed', $6, $7)
           RETURNING id, conversation_id, sequence_num, role, content, model, status, error_code, context_view, created_at`,
          [
            prep.conversation.id,
            user.id,
            nextSeq,
            failure.error,
            configuredModel,
            failure.reason,
            cleanContextView ?? prep.userMessage.context_view
          ]
        );
        await client.query(
          `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
           VALUES ($1, 'ai.chat.failed', 'ai_conversation', $2, 'denied', $3::jsonb)`,
          [user.id, prep.conversation.id, JSON.stringify({ goalType: prep.goalType, reason: failure.reason, retry: true })]
        );
        const updatedConv = await loadConversationWithMeta(client, user.id, prep.conversation.id);
        return {
          ok: false as const,
          failure,
          conversation: updatedConv ?? prep.conversation,
          assistantMessage: failedRes.rows[0]
        };
      });

      if (!finish.ok) {
        return reply.code(finish.failure.statusCode).send({
          error: finish.failure.error,
          reason: finish.failure.reason,
          conversation: finish.conversation,
          userMessage: prep.userMessage,
          assistantMessage: finish.assistantMessage
        });
      }

      return reply.send({
        conversation: finish.conversation,
        userMessage: prep.userMessage,
        assistantMessage: finish.assistantMessage
      });
    }
  );
}
