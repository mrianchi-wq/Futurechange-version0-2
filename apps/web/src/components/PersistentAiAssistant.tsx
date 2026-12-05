import { FormEvent, KeyboardEvent, useRef, useState } from "react";
import type { ApiSessionUser, AppView } from "../lib/api";
import { submitAssistantPrompt, type AssistantResponseResult } from "../lib/assistantClient";
import { CloseIcon, CompassAiIcon, SendArrowIcon } from "./Icons";

type PersistentAiAssistantProps = {
  user: ApiSessionUser;
  apiOnline: boolean | null;
  currentView: AppView;
  viewLabel: string;
  onNavigate: (view: AppView) => void;
};

type ComposerEntry = {
  id: string;
  prompt: string;
  response: AssistantResponseResult;
};
type ChatTurn = { role: "user" | "assistant"; content: string };

export default function PersistentAiAssistant({
  user,
  apiOnline,
  currentView,
  viewLabel,
  onNavigate
}: PersistentAiAssistantProps) {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [latestEntry, setLatestEntry] = useState<ComposerEntry | null>(null);
  const [history, setHistory] = useState<ChatTurn[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  function autoResize(el: HTMLTextAreaElement) {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }

  async function dispatchPrompt() {
    const trimmed = input.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const response = await submitAssistantPrompt({
        prompt: trimmed,
        currentView,
        viewLabel,
        user,
        apiOnline,
        history
      });
      setLatestEntry({
        id: `${Date.now()}`,
        prompt: trimmed,
        response
      });
      if (response.status === "ok") {
        setHistory(previous => [
          ...previous,
          { role: "user" as const, content: trimmed },
          { role: "assistant" as const, content: response.message }
        ].slice(-24));
      }
      setDrawerOpen(true);
      setInput("");
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
    } finally {
      setBusy(false);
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

  return (
    <aside
      className="assistant-dock"
      aria-label="FutureChange AI Assistant quick composer"
    >
      <div className="assistant-dock-inner">
        {drawerOpen && latestEntry && (
          <div className="assistant-response-tray" role="status" aria-live="polite">
            <div className="assistant-tray-head">
              <div className="assistant-tray-title">
                <CompassAiIcon width={16} height={16} />
                <strong>{latestEntry.response.headline}</strong>
              </div>
              <button
                type="button"
                className="assistant-tray-close"
                aria-label="Dismiss assistant response"
                onClick={() => setDrawerOpen(false)}
              >
                <CloseIcon width={16} height={16} />
              </button>
            </div>
            <div className="assistant-chat-history" aria-label="Conversation">
              {history.length > 0 ? history.map((turn, index) => (
                <p className={turn.role === "user" ? "assistant-tray-prompt" : "assistant-tray-body"} key={index}>
                  <strong>{turn.role === "user" ? "You" : "FutureChange AI"}:</strong> {turn.content}
                </p>
              )) : (
                <>
                  <p className="assistant-tray-prompt"><span>You asked:</span> {latestEntry.prompt}</p>
                  <p className="assistant-tray-body">{latestEntry.response.message}</p>
                </>
              )}
            </div>
            <div className="assistant-tray-actions">
              {latestEntry.response.suggestedView && latestEntry.response.suggestedLabel && (
                <button
                  type="button"
                  className="btn-secondary-sm"
                  onClick={() => {
                    onNavigate(latestEntry.response.suggestedView!);
                    setDrawerOpen(false);
                  }}
                >
                  {latestEntry.response.suggestedLabel}
                </button>
              )}
              <button
                type="button"
                className="inline-link"
                onClick={() => {
                  onNavigate("ai-assistant");
                  setDrawerOpen(false);
                }}
              >
                Open Full AI Career Assistant View
              </button>
            </div>
          </div>
        )}

        <form className="assistant-composer" onSubmit={handleSubmit}>
          <span className="assistant-leading-icon" aria-hidden="true">
            <CompassAiIcon width={18} height={18} />
          </span>

          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            maxLength={2000}
            aria-label="Ask FutureChange AI"
            placeholder="Ask FutureChange AI anything about your career, recruitment, applications or this platform..."
            onChange={event => {
              setInput(event.target.value);
              autoResize(event.target);
            }}
            onKeyDown={handleKeyDown}
          />

          <button
            type="submit"
            className="assistant-send-btn"
            disabled={busy || !input.trim()}
            aria-label="Send message to FutureChange AI"
          >
            <SendArrowIcon width={18} height={18} />
            <span className="assistant-send-label">{busy ? "Checking" : "Ask AI"}</span>
          </button>
        </form>
      </div>
    </aside>
  );
}
