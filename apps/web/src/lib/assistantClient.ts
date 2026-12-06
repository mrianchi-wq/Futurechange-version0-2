import { apiRequest, type ApiPrivateResource } from "./api";

export type AiGoalType = "general" | "resume_review" | "role_gap" | "interview_prep";
export type AiMessageRole = "user" | "assistant";
export type AiMessageStatus = "completed" | "failed";

export type AiStatusResponse = {
  configured: boolean;
  model: string;
  source: "environment" | "environment_mapped" | "unconfigured";
};

export type AiConversation = {
  id: string;
  goal_type: AiGoalType;
  context_resource_id: string | null;
  context_resource_type: ApiPrivateResource["resource_type"] | null;
  context_resource_title?: string | null;
  title: string;
  model: string;
  last_message_at: string;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  message_count?: number;
};

export type AiMessage = {
  id: string;
  conversation_id: string;
  sequence_num: number;
  role: AiMessageRole;
  content: string;
  model: string | null;
  status: AiMessageStatus;
  error_code: string | null;
  context_view: string | null;
  created_at: string;
};

export type AiChatTurnResult = {
  ok: boolean;
  status: number;
  networkError: boolean;
  error: string | null;
  reason?: string | null;
  conversation: AiConversation | null;
  userMessage: AiMessage | null;
  assistantMessage: AiMessage | null;
};

type RawTurnPayload = {
  error?: string;
  reason?: string;
  conversation?: AiConversation;
  userMessage?: AiMessage;
  assistantMessage?: AiMessage;
};

export async function fetchAiStatus() {
  return apiRequest<AiStatusResponse>("/ai/status");
}

export async function listAiConversations(includeArchived = false) {
  const qs = includeArchived ? "?includeArchived=true&limit=50" : "?limit=40";
  return apiRequest<{ conversations: AiConversation[] }>(`/ai/conversations${qs}`);
}

export async function createAiConversation(input: {
  title?: string;
  goalType?: AiGoalType;
  contextResourceId?: string;
}) {
  return apiRequest<{ conversation: AiConversation }>("/ai/conversations", {
    body: input
  });
}

export async function fetchAiConversationDetail(conversationId: string) {
  return apiRequest<{ conversation: AiConversation; messages: AiMessage[] }>(
    `/ai/conversations/${conversationId}`
  );
}

export async function updateAiConversation(
  conversationId: string,
  input: {
    title?: string;
    archived?: boolean;
    goalType?: AiGoalType;
    contextResourceId?: string | null;
  }
) {
  return apiRequest<{ conversation: AiConversation }>(
    `/ai/conversations/${conversationId}`,
    {
      method: "PATCH",
      body: input
    }
  );
}

export async function deleteAiConversation(conversationId: string) {
  return apiRequest<{ deleted: boolean; conversationId: string }>(
    `/ai/conversations/${conversationId}`,
    {
      method: "DELETE"
    }
  );
}

function normalizeTurnResult(res: Awaited<ReturnType<typeof apiRequest<RawTurnPayload>>>): AiChatTurnResult {
  const payload = res.data;
  return {
    ok: res.ok,
    status: res.status,
    networkError: res.networkError,
    error: res.error ?? payload?.error ?? null,
    reason: payload?.reason ?? null,
    conversation: payload?.conversation ?? null,
    userMessage: payload?.userMessage ?? null,
    assistantMessage: payload?.assistantMessage ?? null
  };
}

export async function sendAiChatMessage(input: {
  conversationId?: string | null;
  prompt: string;
  goalType?: AiGoalType;
  contextResourceId?: string | null;
  contextView?: string;
}): Promise<AiChatTurnResult> {
  if (input.conversationId) {
    const res = await apiRequest<RawTurnPayload>(
      `/ai/conversations/${input.conversationId}/messages`,
      {
        body: {
          prompt: input.prompt,
          ...(input.goalType !== undefined ? { goalType: input.goalType } : {}),
          ...(input.contextResourceId !== undefined ? { contextResourceId: input.contextResourceId } : {}),
          ...(input.contextView ? { contextView: input.contextView } : {})
        }
      }
    );
    return normalizeTurnResult(res);
  }

  const res = await apiRequest<RawTurnPayload>("/ai/chat", {
    body: {
      prompt: input.prompt,
      ...(input.goalType !== undefined ? { goalType: input.goalType } : {}),
      ...(input.contextResourceId !== undefined ? { contextResourceId: input.contextResourceId } : {}),
      ...(input.contextView ? { contextView: input.contextView } : {})
    }
  });
  return normalizeTurnResult(res);
}

export async function retryAiConversationTurn(
  conversationId: string,
  contextView?: string
): Promise<AiChatTurnResult> {
  const res = await apiRequest<RawTurnPayload>(
    `/ai/conversations/${conversationId}/retry`,
    {
      body: contextView ? { contextView } : {}
    }
  );
  return normalizeTurnResult(res);
}
