import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import { formatDateTime, type AppView } from "../lib/api";
import { useAiChat } from "../lib/AiChatContext";
import { CloseIcon, CompassAiIcon, SendArrowIcon } from "./Icons";

type PersistentAiAssistantProps = {
  apiOnline: boolean | null;
  currentView: AppView;
  onNavigate: (view: AppView) => void;
};

export default function PersistentAiAssistant({
  apiOnline,
  currentView,
  onNavigate
}: PersistentAiAssistantProps) {
  const {
    aiStatus,
    conversations,
    activeConversation,
    messages,
    loadingMessages,
    sending,
    error,
    clearError,
    selectConversation,
    startNewConversation,
    sendMessage,
    retryLastFailed
  } = useAiChat();

  const [input, setInput] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);

  function autoResize(el: HTMLTextAreaElement) {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }

  useEffect(() => {
    if (drawerOpen && threadEndRef.current) {
      threadEndRef.current.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [drawerOpen, messages.length, sending]);

  async function dispatchPrompt() {
    const trimmed = input.trim();
    if (!trimmed || sending) return;
    setDrawerOpen(true);
    setInput("");
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
    const ok = await sendMessage({
      prompt: trimmed,
      contextView: currentView
    });
    if (!ok && apiOnline === false) {
      setInput(trimmed);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    dispatchPrompt();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      dispatchPrompt();
    }
  }

  const lastMessage = messages[messages.length - 1];
  const hasFailedTurn =
    lastMessage?.role === "assistant" && lastMessage.status === "failed";

  return (
    <aside
      className="assistant-dock"
      aria-label="FutureChange AI Assistant quick composer"
    >
      <div className="assistant-dock-inner">
        {drawerOpen && (
          <div className="assistant-response-tray" role="region" aria-label="AI Assistant conversation">
            <div className="assistant-tray-head">
              <div className="assistant-tray-title">
                <CompassAiIcon width={16} height={16} />
                <strong>{activeConversation?.title ?? "FutureChange AI Assistant"}</strong>
                {aiStatus && (
                  <span className={`status-label ${aiStatus.configured ? "status-active" : "status-paused"}`}>
                    {aiStatus.configured ? aiStatus.model : "AI Key Missing"}
                  </span>
                )}
              </div>

              <div className="assistant-tray-head-actions">
                {conversations.length > 0 && (
                  <select
                    className="assistant-history-select"
                    aria-label="Switch conversation"
                    value={activeConversation?.id ?? ""}
                    disabled={loadingMessages || sending}
                    onChange={e => {
                      const id = e.target.value;
                      if (!id) {
                        startNewConversation();
                      } else {
                        selectConversation(id);
                      }
                    }}
                  >
                    <option value="">New Chat...</option>
                    {conversations.map(conv => (
                      <option key={conv.id} value={conv.id}>
                        {conv.title}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className="btn-secondary-sm"
                  disabled={sending}
                  onClick={startNewConversation}
                >
                  New Chat
                </button>
                <button
                  type="button"
                  className="assistant-tray-close"
                  aria-label="Minimize assistant drawer"
                  onClick={() => setDrawerOpen(false)}
                >
                  <CloseIcon width={16} height={16} />
                </button>
              </div>
            </div>

            {apiOnline === false && (
              <div className="alert-error" role="alert">
                Backend API server is offline in this preview. Check database and API connectivity before sending.
              </div>
            )}

            {error && (
              <div className="alert-error ai-inline-alert" role="alert">
                <span>{error}</span>
                <div className="action-row">
                  {activeConversation && hasFailedTurn && (
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      disabled={sending}
                      onClick={() => retryLastFailed(currentView)}
                    >
                      Retry
                    </button>
                  )}
                  <button type="button" className="btn-ghost-light" onClick={clearError}>
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            <div className="assistant-dock-thread">
              {loadingMessages ? (
                <p className="muted-text">Loading conversation history...</p>
              ) : messages.length === 0 ? (
                <p className="muted-text">
                  Ask about resume clarity, target role gaps, interview preparation, or your FutureChange workspace. Your messages are saved to your private conversation history.
                </p>
              ) : (
                messages.map(msg => (
                  <div
                    key={msg.id}
                    className={`ai-msg-row ${
                      msg.role === "user" ? "ai-msg-row-user" : "ai-msg-row-assistant"
                    }`}
                  >
                    <div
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
                        <span className="mono-num">{formatDateTime(msg.created_at)}</span>
                      </div>
                      <p className="ai-msg-text">{msg.content}</p>
                      {msg.role === "assistant" && msg.status === "failed" && (
                        <div className="top-gap">
                          <button
                            type="button"
                            className="btn-secondary-sm"
                            disabled={sending}
                            onClick={() => retryLastFailed(currentView)}
                          >
                            Retry Response
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))
              )}

              {sending && (
                <div className="ai-msg-row ai-msg-row-assistant">
                  <div className="ai-msg-bubble ai-msg-assistant ai-typing-indicator" aria-live="polite">
                    FutureChange AI is generating a response...
                  </div>
                </div>
              )}
              <div ref={threadEndRef} />
            </div>

            <div className="assistant-tray-actions">
              <button
                type="button"
                className="inline-link"
                onClick={() => {
                  onNavigate("ai-assistant");
                  setDrawerOpen(false);
                }}
              >
                Open Full AI Career Assistant Workspace
              </button>
            </div>
          </div>
        )}

        <form className="assistant-composer" onSubmit={handleSubmit}>
          <button
            type="button"
            className="assistant-leading-icon assistant-toggle-btn"
            aria-label={drawerOpen ? "Collapse chat drawer" : "Expand chat history"}
            title={drawerOpen ? "Collapse chat drawer" : "Show chat history"}
            onClick={() => setDrawerOpen(prev => !prev)}
          >
            <CompassAiIcon width={18} height={18} />
          </button>

          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            maxLength={2000}
            aria-label="Ask FutureChange AI"
            placeholder={
              activeConversation
                ? `Continue "${activeConversation.title}"...`
                : "Ask FutureChange AI anything about your career, resumes, roles, or platform..."
            }
            onFocus={() => {
              if (messages.length > 0) setDrawerOpen(true);
            }}
            onChange={event => {
              setInput(event.target.value);
              autoResize(event.target);
            }}
            onKeyDown={handleKeyDown}
          />

          <button
            type="submit"
            className="assistant-send-btn"
            disabled={sending || !input.trim()}
            aria-label="Send message to FutureChange AI"
          >
            <SendArrowIcon width={18} height={18} />
            <span className="assistant-send-label">{sending ? "Thinking..." : "Ask AI"}</span>
          </button>
        </form>
      </div>
    </aside>
  );
}
