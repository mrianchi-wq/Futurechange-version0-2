import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import {
  apiRequest,
  formatDateTime,
  type ApiPrivateResource,
  type ApiSessionUser,
  type AppView
} from "../lib/api";
import { useAiChat } from "../lib/AiChatContext";
import type { AiGoalType } from "../lib/assistantClient";
import AuthRequiredCard from "./AuthRequiredCard";
import { SendArrowIcon } from "./Icons";

type AiCareerAssistantViewProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onNavigate: (view: AppView) => void;
};

const GOAL_LABELS: Record<AiGoalType, string> = {
  general: "General Career Guidance",
  resume_review: "Resume Review",
  role_gap: "Role Skill-Gap",
  interview_prep: "Interview Prep"
};

export default function AiCareerAssistantView({
  user,
  apiOnline,
  onNavigate
}: AiCareerAssistantViewProps) {
  if (!user) {
    return (
      <AuthRequiredCard
        areaTitle="AI Career Assistant"
        description="Sign in to access your persistent AI Career Assistant conversations and personal vault context."
        apiOnline={apiOnline}
        onNavigate={onNavigate}
      />
    );
  }

  return <AuthenticatedAiCareerAssistant apiOnline={apiOnline} onNavigate={onNavigate} />;
}

function AuthenticatedAiCareerAssistant({
  apiOnline,
  onNavigate
}: {
  apiOnline: boolean | null;
  onNavigate: (view: AppView) => void;
}) {
  const {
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
    clearError,
    refreshConversations,
    selectConversation,
    startNewConversation,
    sendMessage,
    retryLastFailed,
    archiveConversation,
    deleteConversation,
    syncConversationSettings
  } = useAiChat();

  const [resources, setResources] = useState<ApiPrivateResource[]>([]);
  const [loadingResources, setLoadingResources] = useState(false);
  const [resourceLoadError, setResourceLoadError] = useState<string | null>(null);
  const [promptInput, setPromptInput] = useState("");
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (apiOnline === false) return;
    let active = true;
    setLoadingResources(true);
    setResourceLoadError(null);
    apiRequest<{ resources: ApiPrivateResource[] }>("/private-resources")
      .then(res => {
        if (!active) return;
        if (res.ok && res.data?.resources) {
          setResources(res.data.resources);
        } else if (!res.ok) {
          setResourceLoadError(res.error ?? "Could not load personal vault documents.");
        }
      })
      .finally(() => {
        if (active) setLoadingResources(false);
      });
    return () => {
      active = false;
    };
  }, [apiOnline]);

  useEffect(() => {
    if (threadEndRef.current) {
      threadEndRef.current.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [messages.length, sending, activeConversation?.id]);

  async function submitPrompt() {
    const trimmed = promptInput.trim();
    if (!trimmed || sending) return;
    setPromptInput("");
    const ok = await sendMessage({
      prompt: trimmed,
      goalType: selectedGoalType,
      contextResourceId: selectedResourceId || null,
      contextView: "ai-assistant"
    });
    if (!ok && apiOnline === false) {
      setPromptInput(trimmed);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submitPrompt();
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitPrompt();
    }
  }

  const lastMessage = messages[messages.length - 1];
  const hasFailedLastTurn =
    lastMessage?.role === "assistant" && lastMessage.status === "failed";
  const isArchivedConversation = Boolean(activeConversation?.archived_at);

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-gold">AI Advisory Workspace</p>
          <h1>AI Career Assistant</h1>
          <p className="view-subtitle">
            Persistent, user-isolated career conversations powered by Gemini and optional personal vault context.
          </p>
        </div>
        <div className="action-row">
          <button
            type="button"
            className="btn-primary-gold"
            disabled={sending}
            onClick={startNewConversation}
          >
            + New Chat
          </button>
          <button
            type="button"
            className="btn-secondary-sm"
            disabled={loadingConversations || sending}
            onClick={() => refreshConversations(true)}
          >
            {loadingConversations ? "Refreshing..." : "Refresh History"}
          </button>
          <button type="button" className="btn-primary-blue" onClick={() => onNavigate("job-agent")}>
            Job Agent
          </button>
        </div>
      </header>

      {apiOnline === false && (
        <div className="alert-error" role="alert">
          The API server is offline in this preview environment. Connect PostgreSQL and restart the API server to send or load conversations.
        </div>
      )}

      {aiStatus && !aiStatus.configured && (
        <div className="dev-status-banner" role="status">
          <strong>AI Assistant Service Pending:</strong> Live AI response generation is not active in this environment yet. Your conversations are saved cleanly, and replies will activate once configured.
        </div>
      )}

      {resourceLoadError && (
        <div className="alert-info" role="status">
          {resourceLoadError}
        </div>
      )}

      <div className="ai-workspace-grid">
        <aside className="panel-card ai-sidebar-panel" aria-label="Conversation history">
          <div className="section-title-row">
            <div>
              <h2>Conversations</h2>
              <p className="muted-text mono-num">{conversations.length} saved</p>
            </div>
            <label className="check-choice">
              <input
                type="checkbox"
                checked={includeArchived}
                onChange={e => setIncludeArchived(e.target.checked)}
              />
              <span>Archived</span>
            </label>
          </div>

          <div className="ai-conversation-list top-gap">
            {loadingConversations && conversations.length === 0 ? (
              <p className="muted-text">Loading saved conversations...</p>
            ) : conversations.length === 0 ? (
              <div className="ai-empty-history">
                <p className="muted-text">
                  No saved conversations yet. Send a message to start your first AI Career Assistant thread.
                </p>
              </div>
            ) : (
              conversations.map(conv => {
                const isActive = activeConversation?.id === conv.id;
                return (
                  <div
                    key={conv.id}
                    className={`ai-conversation-item ${isActive ? "ai-conversation-active" : ""}`}
                  >
                    <button
                      type="button"
                      className="ai-conversation-select"
                      disabled={sending}
                      onClick={() => selectConversation(conv.id)}
                    >
                      <strong>{conv.title}</strong>
                      <span className="ai-conv-meta">
                        <span>{GOAL_LABELS[conv.goal_type]}</span>
                        <span aria-hidden="true">·</span>
                        <span className="mono-num">{conv.message_count ?? 0} msgs</span>
                      </span>
                      <span className="ai-conv-time mono-num">
                        {formatDateTime(conv.last_message_at)}
                        {conv.archived_at ? " · Archived" : ""}
                      </span>
                    </button>
                    <div className="action-row ai-conversation-actions">
                      <button
                        type="button"
                        className="btn-ghost-light ai-archive-btn"
                        disabled={sending}
                        title={conv.archived_at ? "Restore conversation" : "Archive conversation"}
                        onClick={() => {
                          setPendingDeleteId(null);
                          archiveConversation(conv.id, !conv.archived_at);
                        }}
                      >
                        {conv.archived_at ? "Restore" : "Archive"}
                      </button>
                      {pendingDeleteId === conv.id ? (
                        <>
                          <button
                            type="button"
                            className="btn-danger-sm ai-archive-btn"
                            disabled={sending}
                            onClick={() => {
                              setPendingDeleteId(null);
                              deleteConversation(conv.id);
                            }}
                          >
                            Confirm Delete
                          </button>
                          <button
                            type="button"
                            className="btn-ghost-light ai-archive-btn"
                            disabled={sending}
                            onClick={() => setPendingDeleteId(null)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn-ghost-light ai-archive-btn"
                          disabled={sending}
                          onClick={() => setPendingDeleteId(conv.id)}
                        >
                          Delete
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        <section className="panel-card ai-thread-panel" aria-label="Active chat workspace">
          <div className="ai-thread-header">
            <div>
              <h2>{activeConversation?.title ?? "New Career Conversation"}</h2>
              <p className="muted-text">
                {aiStatus
                  ? `Model: ${activeConversation?.model ?? aiStatus.model}`
                  : "Server-side Gemini + Neon persistence"}
              </p>
            </div>
            <div className="grid-2 ai-context-controls">
              <div className="field-group">
                <label htmlFor="ai-goal">Workflow goal</label>
                <select
                  id="ai-goal"
                  value={selectedGoalType}
                  disabled={sending || isArchivedConversation}
                  onChange={e =>
                    syncConversationSettings({
                      goalType: e.target.value as AiGoalType
                    })
                  }
                >
                  <option value="general">General Career Guidance</option>
                  <option value="resume_review">Resume Clarity &amp; ATS Review</option>
                  <option value="role_gap">Target Role Skill-Gap Analysis</option>
                  <option value="interview_prep">Interview Preparation</option>
                </select>
              </div>
              <div className="field-group">
                <label htmlFor="ai-doc">Personal vault context</label>
                <select
                  id="ai-doc"
                  value={selectedResourceId}
                  disabled={loadingResources || sending || isArchivedConversation}
                  onChange={e =>
                    syncConversationSettings({
                      contextResourceId: e.target.value ? e.target.value : null
                    })
                  }
                >
                  <option value="">No vault artifact attached</option>
                  {resources.map(item => (
                    <option key={item.id} value={item.id}>
                      {item.title} ({item.resource_type})
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {error && (
            <div className="alert-error ai-inline-alert" role="alert">
              <span>{error}</span>
              <div className="action-row">
                {activeConversation && hasFailedLastTurn && !isArchivedConversation && (
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    disabled={sending}
                    onClick={() => retryLastFailed("ai-assistant")}
                  >
                    Retry Last Turn
                  </button>
                )}
                <button type="button" className="btn-ghost-light" onClick={clearError}>
                  Dismiss
                </button>
              </div>
            </div>
          )}

          <div className="ai-thread-scroll" aria-live="polite">
            {loadingMessages ? (
              <p className="muted-text">Loading messages from Neon...</p>
            ) : messages.length === 0 ? (
              <div className="ai-empty-thread">
                <h3>Ready when you are</h3>
                <p className="muted-text">
                  Ask a career question, paste a job description for skill-gap review, or attach a saved resume from your vault. Your conversation history stays isolated to your account and restores across reloads and sign-ins.
                </p>
                {resources.length === 0 && (
                  <div className="top-gap">
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() => onNavigate("resume-builder")}
                    >
                      Add Resume to Vault
                    </button>
                  </div>
                )}
              </div>
            ) : (
              messages.map(msg => (
                <div
                  key={msg.id}
                  className={`ai-msg-row ${
                    msg.role === "user" ? "ai-msg-row-user" : "ai-msg-row-assistant"
                  }`}
                >
                  <article
                    className={`ai-msg-bubble ${
                      msg.role === "user"
                        ? "ai-msg-user"
                        : msg.status === "failed"
                          ? "ai-msg-failed"
                          : "ai-msg-assistant"
                    }`}
                  >
                    <div className="ai-msg-meta">
                      <strong>{msg.role === "user" ? "You" : "FutureChange AI"}</strong>
                      <span className="mono-num">
                        {msg.model ? `${msg.model} · ` : ""}
                        {formatDateTime(msg.created_at)}
                      </span>
                    </div>
                    <p className="ai-msg-text">{msg.content}</p>
                    {msg.role === "assistant" && msg.status === "failed" && !isArchivedConversation && (
                      <div className="top-gap">
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          disabled={sending}
                          onClick={() => retryLastFailed("ai-assistant")}
                        >
                          Retry Response
                        </button>
                      </div>
                    )}
                  </article>
                </div>
              ))
            )}

            {sending && (
              <div className="ai-msg-row ai-msg-row-assistant">
                <div className="ai-msg-bubble ai-msg-assistant ai-typing-indicator">
                  FutureChange AI is thinking...
                </div>
              </div>
            )}
            <div ref={threadEndRef} />
          </div>

          {isArchivedConversation ? (
            <div className="alert-info top-gap">
              This conversation is archived and read-only. Click <strong>Restore</strong> in the history panel or start a <strong>+ New Chat</strong>.
            </div>
          ) : (
            <form className="ai-workspace-composer" onSubmit={handleSubmit}>
              <textarea
                id="ai-prompt"
                rows={3}
                maxLength={2000}
                value={promptInput}
                disabled={sending}
                onChange={e => setPromptInput(e.target.value)}
                onKeyDown={handleComposerKeyDown}
                placeholder="Ask a career question, paste a target role description, or request feedback on your attached resume..."
              />
              <div className="ai-composer-footer">
                <span className="muted-text mono-num">
                  {promptInput.length}/2000 · Enter to send, Shift+Enter for new line
                </span>
                <button
                  type="submit"
                  className="btn-primary-gold"
                  disabled={sending || !promptInput.trim()}
                >
                  <SendArrowIcon width={16} height={16} />
                  <span>{sending ? "Generating..." : "Send Message"}</span>
                </button>
              </div>
            </form>
          )}
        </section>
      </div>
    </div>
  );
}
