import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from "react";
import type { ApiSessionUser } from "./api";
import {
  deleteAiConversation,
  fetchAiConversationDetail,
  fetchAiStatus,
  listAiConversations,
  retryAiConversationTurn,
  sendAiChatMessage,
  updateAiConversation,
  type AiConversation,
  type AiGoalType,
  type AiMessage,
  type AiStatusResponse
} from "./assistantClient";

type AiChatContextValue = {
  aiStatus: AiStatusResponse | null;
  conversations: AiConversation[];
  activeConversation: AiConversation | null;
  messages: AiMessage[];
  includeArchived: boolean;
  loadingConversations: boolean;
  loadingMessages: boolean;
  sending: boolean;
  error: string | null;
  selectedGoalType: AiGoalType;
  selectedResourceId: string;
  setIncludeArchived: (next: boolean) => void;
  setSelectedGoalType: (goal: AiGoalType) => void;
  setSelectedResourceId: (resourceId: string) => void;
  clearError: () => void;
  refreshConversations: (preserveSelection?: boolean) => Promise<void>;
  selectConversation: (conversationId: string) => Promise<void>;
  startNewConversation: () => void;
  sendMessage: (input: {
    prompt: string;
    goalType?: AiGoalType;
    contextResourceId?: string | null;
    contextView?: string;
  }) => Promise<boolean>;
  retryLastFailed: (contextView?: string) => Promise<boolean>;
  archiveConversation: (conversationId: string, archived: boolean) => Promise<void>;
  deleteConversation: (conversationId: string) => Promise<void>;
  syncConversationSettings: (input: {
    goalType?: AiGoalType;
    contextResourceId?: string | null;
  }) => Promise<void>;
};

const AiChatContext = createContext<AiChatContextValue | null>(null);

export function AiChatProvider({
  user,
  apiOnline,
  onSessionExpired,
  children
}: {
  user: ApiSessionUser;
  apiOnline: boolean | null;
  onSessionExpired: () => void;
  children: ReactNode;
}) {
  const [aiStatus, setAiStatus] = useState<AiStatusResponse | null>(null);
  const [conversations, setConversations] = useState<AiConversation[]>([]);
  const [activeConversation, setActiveConversation] = useState<AiConversation | null>(null);
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [loadingConversations, setLoadingConversations] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedGoalType, setSelectedGoalType] = useState<AiGoalType>("general");
  const [selectedResourceId, setSelectedResourceId] = useState("");

  const handleUnauthorized = useCallback(
    (status: number) => {
      if (status === 401) {
        setConversations([]);
        setActiveConversation(null);
        setMessages([]);
        onSessionExpired();
        return true;
      }
      return false;
    },
    [onSessionExpired]
  );

  const selectConversation = useCallback(
    async (conversationId: string) => {
      setLoadingMessages(true);
      setError(null);
      try {
        const res = await fetchAiConversationDetail(conversationId);
        if (handleUnauthorized(res.status)) return;
        if (!res.ok || !res.data) {
          setError(res.error ?? "Could not load conversation history.");
          return;
        }
        setActiveConversation(res.data.conversation);
        setMessages(res.data.messages);
        setSelectedGoalType(res.data.conversation.goal_type);
        setSelectedResourceId(res.data.conversation.context_resource_id ?? "");
      } finally {
        setLoadingMessages(false);
      }
    },
    [handleUnauthorized]
  );

  const refreshConversations = useCallback(
    async (preserveSelection = true) => {
      if (apiOnline === false) return;
      setLoadingConversations(true);
      try {
        const [statusRes, listRes] = await Promise.all([
          fetchAiStatus(),
          listAiConversations(includeArchived)
        ]);
        if (handleUnauthorized(statusRes.status) || handleUnauthorized(listRes.status)) {
          return;
        }
        if (statusRes.ok && statusRes.data) {
          setAiStatus(statusRes.data);
        }
        if (!listRes.ok || !listRes.data) {
          if (listRes.error) setError(listRes.error);
          return;
        }

        const list = listRes.data.conversations;
        setConversations(list);

        if (list.length === 0) {
          setActiveConversation(null);
          setMessages([]);
          return;
        }

        const currentId = activeConversation?.id;
        const stillInList = preserveSelection && currentId
          ? list.find(item => item.id === currentId)
          : undefined;
        const target = stillInList ?? list[0];
        if (target && (!preserveSelection || !currentId || target.id !== currentId || messages.length === 0)) {
          await selectConversation(target.id);
        }
      } finally {
        setLoadingConversations(false);
      }
    },
    [
      apiOnline,
      includeArchived,
      activeConversation?.id,
      messages.length,
      handleUnauthorized,
      selectConversation
    ]
  );

  useEffect(() => {
    if (apiOnline !== true) return;
    refreshConversations(true);
    // Intentionally re-run when user.id, apiOnline, or includeArchived changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.id, apiOnline, includeArchived]);

  const startNewConversation = useCallback(() => {
    setActiveConversation(null);
    setMessages([]);
    setError(null);
  }, []);

  const upsertConversationSummary = useCallback((conv: AiConversation) => {
    setActiveConversation(conv);
    setConversations(prev => {
      const rest = prev.filter(item => item.id !== conv.id);
      return [conv, ...rest];
    });
  }, []);

  const sendMessage = useCallback(
    async (input: {
      prompt: string;
      goalType?: AiGoalType;
      contextResourceId?: string | null;
      contextView?: string;
    }): Promise<boolean> => {
      const cleanPrompt = input.prompt.trim();
      if (!cleanPrompt || sending) return false;
      setSending(true);
      setError(null);
      try {
        const effectiveGoal = input.goalType ?? selectedGoalType;
        const effectiveResource =
          input.contextResourceId !== undefined
            ? input.contextResourceId
            : selectedResourceId
              ? selectedResourceId
              : null;

        const res = await sendAiChatMessage({
          conversationId: activeConversation?.id ?? null,
          prompt: cleanPrompt,
          goalType: effectiveGoal,
          contextResourceId: effectiveResource,
          contextView: input.contextView
        });

        if (handleUnauthorized(res.status)) return false;

        if (res.conversation) {
          upsertConversationSummary(res.conversation);
        }
        if (res.userMessage || res.assistantMessage) {
          setMessages(prev => {
            const existingIds = new Set(prev.map(m => m.id));
            const additions: AiMessage[] = [];
            if (res.userMessage && !existingIds.has(res.userMessage.id)) {
              additions.push(res.userMessage);
            }
            if (res.assistantMessage && !existingIds.has(res.assistantMessage.id)) {
              additions.push(res.assistantMessage);
            }
            return [...prev, ...additions].sort((a, b) => a.sequence_num - b.sequence_num);
          });
        }

        if (!res.ok) {
          setError(res.error ?? "Unable to generate AI response.");
          return false;
        }
        return true;
      } finally {
        setSending(false);
      }
    },
    [
      sending,
      selectedGoalType,
      selectedResourceId,
      activeConversation?.id,
      handleUnauthorized,
      upsertConversationSummary
    ]
  );

  const retryLastFailed = useCallback(
    async (contextView?: string): Promise<boolean> => {
      if (!activeConversation || sending) return false;
      setSending(true);
      setError(null);
      try {
        const res = await retryAiConversationTurn(activeConversation.id, contextView);
        if (handleUnauthorized(res.status)) return false;

        if (res.conversation) {
          upsertConversationSummary(res.conversation);
        }

        if (res.assistantMessage) {
          setMessages(prev => {
            const withoutTrailingFailed =
              prev.length > 0 && prev[prev.length - 1].role === "assistant" && prev[prev.length - 1].status === "failed"
                ? prev.slice(0, -1)
                : prev;
            const next = [...withoutTrailingFailed.filter(m => m.id !== res.assistantMessage!.id), res.assistantMessage!];
            return next.sort((a, b) => a.sequence_num - b.sequence_num);
          });
        }

        if (!res.ok) {
          setError(res.error ?? "Retry failed. Please check AI status and try again.");
          return false;
        }
        return true;
      } finally {
        setSending(false);
      }
    },
    [activeConversation, sending, handleUnauthorized, upsertConversationSummary]
  );

  const archiveConversation = useCallback(
    async (conversationId: string, archived: boolean) => {
      setError(null);
      const res = await updateAiConversation(conversationId, { archived });
      if (handleUnauthorized(res.status)) return;
      if (!res.ok || !res.data?.conversation) {
        setError(res.error ?? "Could not update conversation archive status.");
        return;
      }
      if (archived && !includeArchived) {
        setConversations(prev => prev.filter(item => item.id !== conversationId));
        if (activeConversation?.id === conversationId) {
          setActiveConversation(null);
          setMessages([]);
        }
      } else {
        setConversations(prev =>
          prev.map(item => (item.id === conversationId ? res.data!.conversation : item))
        );
        if (activeConversation?.id === conversationId) {
          setActiveConversation(res.data.conversation);
        }
      }
    },
    [includeArchived, activeConversation?.id, handleUnauthorized]
  );

  const deleteConversation = useCallback(
    async (conversationId: string) => {
      setError(null);
      const res = await deleteAiConversation(conversationId);
      if (handleUnauthorized(res.status)) return;
      if (!res.ok) {
        setError(res.error ?? "Could not delete conversation.");
        return;
      }
      setConversations(prev => prev.filter(item => item.id !== conversationId));
      if (activeConversation?.id === conversationId) {
        setActiveConversation(null);
        setMessages([]);
      }
    },
    [activeConversation?.id, handleUnauthorized]
  );

  const syncConversationSettings = useCallback(
    async (input: { goalType?: AiGoalType; contextResourceId?: string | null }) => {
      if (input.goalType !== undefined) setSelectedGoalType(input.goalType);
      if (input.contextResourceId !== undefined) setSelectedResourceId(input.contextResourceId ?? "");
      if (!activeConversation) return;

      const res = await updateAiConversation(activeConversation.id, input);
      if (handleUnauthorized(res.status)) return;
      if (!res.ok || !res.data?.conversation) {
        setError(res.error ?? "Could not update conversation context.");
        return;
      }
      upsertConversationSummary(res.data.conversation);
    },
    [activeConversation, handleUnauthorized, upsertConversationSummary]
  );

  const value = useMemo<AiChatContextValue>(
    () => ({
      aiStatus,
      conversations,
      activeConversation,
      messages,
      includeArchived,
      loadingConversations,
      loadingMessages,
      sending,
      error,
      selectedGoalType,
      selectedResourceId,
      setIncludeArchived,
      setSelectedGoalType,
      setSelectedResourceId,
      clearError: () => setError(null),
      refreshConversations,
      selectConversation,
      startNewConversation,
      sendMessage,
      retryLastFailed,
      archiveConversation,
      deleteConversation,
      syncConversationSettings
    }),
    [
      aiStatus,
      conversations,
      activeConversation,
      messages,
      includeArchived,
      loadingConversations,
      loadingMessages,
      sending,
      error,
      selectedGoalType,
      selectedResourceId,
      refreshConversations,
      selectConversation,
      startNewConversation,
      sendMessage,
      retryLastFailed,
      archiveConversation,
      deleteConversation,
      syncConversationSettings
    ]
  );

  return <AiChatContext.Provider value={value}>{children}</AiChatContext.Provider>;
}

export function useAiChat(): AiChatContextValue {
  const ctx = useContext(AiChatContext);
  if (!ctx) {
    throw new Error("useAiChat must be used inside AiChatProvider.");
  }
  return ctx;
}
