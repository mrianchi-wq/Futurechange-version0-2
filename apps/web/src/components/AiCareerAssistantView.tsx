import { FormEvent, useEffect, useState } from "react";
import {
  apiRequest,
  type ApiPrivateResource,
  type ApiSessionUser,
  type AppView
} from "../lib/api";
import AuthRequiredCard from "./AuthRequiredCard";

type AiCareerAssistantViewProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onNavigate: (view: AppView) => void;
};

export default function AiCareerAssistantView({ user, apiOnline, onNavigate }: AiCareerAssistantViewProps) {
  const [resources, setResources] = useState<ApiPrivateResource[]>([]);
  const [selectedResourceId, setSelectedResourceId] = useState("");
  const [goalType, setGoalType] = useState<"resume_review" | "role_gap" | "interview_prep">("resume_review");
  const [promptInput, setPromptInput] = useState("");
  const [submittedNotice, setSubmittedNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!user) return;
    apiRequest<{ resources: ApiPrivateResource[] }>("/private-resources").then(res => {
      if (res.ok && res.data?.resources) {
        setResources(res.data.resources);
        if (res.data.resources[0]) setSelectedResourceId(res.data.resources[0].id);
      }
    });
  }, [user]);

  if (!user) {
    return (
      <AuthRequiredCard
        areaTitle="AI Career Assistant"
        description="Sign in to connect your personal career records and inspect AI Career Assistant capabilities."
        apiOnline={apiOnline}
        onNavigate={onNavigate}
      />
    );
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!promptInput.trim()) return;
    setSubmittedNotice(
      "AI Career Assistant orchestration endpoints are not yet enabled in the Stage 2 backend. Your request was not sent to an external model or fabricated."
    );
  }

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-gold">AI Advisory Workspace</p>
          <h1>AI Career Assistant</h1>
          <p className="view-subtitle">
            Context-isolated advisory interface bound strictly to your personal workspace documents.
          </p>
        </div>
        <button type="button" className="btn-primary-blue" onClick={() => onNavigate("job-agent")}>
          Go to Job Application Agent
        </button>
      </header>

      <div className="dev-status-banner">
        <strong>Pending Backend Service (Stage 4/10 AI Orchestration):</strong> Conversational AI coaching, ATS fit critique, and interview simulation require server-side AI provider approval and prompt-boundary enforcement (`docs/ARCHITECTURE.md`). This view shows real context availability from your vault without fabricating AI replies.
      </div>

      <div className="two-col-layout">
        <section className="panel-card">
          <h2>Advisory Request Composer</h2>
          <form className="form-stack" onSubmit={handleSubmit}>
            <div className="grid-2">
              <div className="field-group">
                <label htmlFor="ai-goal">Advisory workflow</label>
                <select id="ai-goal" value={goalType} onChange={e => setGoalType(e.target.value as typeof goalType)}>
                  <option value="resume_review">Resume structure &amp; clarity check</option>
                  <option value="role_gap">Target role skill-gap breakdown</option>
                  <option value="interview_prep">Interview preparation questions</option>
                </select>
              </div>
              <div className="field-group">
                <label htmlFor="ai-doc">Personal document context</label>
                <select
                  id="ai-doc"
                  value={selectedResourceId}
                  onChange={e => setSelectedResourceId(e.target.value)}
                >
                  {resources.length === 0 ? (
                    <option value="">No personal career documents saved</option>
                  ) : (
                    resources.map(item => (
                      <option key={item.id} value={item.id}>
                        {item.title} ({item.resource_type})
                      </option>
                    ))
                  )}
                </select>
              </div>
            </div>

            <div className="field-group">
              <label htmlFor="ai-prompt">Career question or role description</label>
              <textarea
                id="ai-prompt"
                rows={5}
                value={promptInput}
                onChange={e => setPromptInput(e.target.value)}
                placeholder="Paste a target role description or ask what skills to highlight accurately from your saved profile..."
              />
            </div>

            <button type="submit" className="btn-primary-gold">
              Check Assistant Availability
            </button>
          </form>

          {submittedNotice && (
            <div className="alert-info top-gap" role="status">{submittedNotice}</div>
          )}
        </section>

        <section className="panel-card">
          <h2>AI Isolation Safeguards</h2>
          <ul className="plain-list">
            <li>Context queries run exclusively inside the authenticated individual's personal transaction scope.</li>
            <li>Cross-workspace AI document access between agencies, businesses, and individuals is prohibited.</li>
            <li>The assistant must never fabricate employers, degrees, certifications, or unknown application answers.</li>
          </ul>
          <hr className="hairline-divider" />
          <h3>Connected Context Readiness</h3>
          <div className="meta-inline">
            <span>Saved Vault Artifacts: <strong className="mono-num">{resources.length}</strong></span>
            <span aria-hidden="true">·</span>
            <span>Orchestration API: <strong>Pending Stage 4/10</strong></span>
          </div>
          {resources.length === 0 && (
            <div className="top-gap">
              <button type="button" className="btn-secondary-sm" onClick={() => onNavigate("resume-builder")}>
                Add Resume to Vault
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
