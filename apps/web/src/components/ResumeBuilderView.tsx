import { FormEvent, useCallback, useEffect, useState } from "react";
import {
  apiRequest,
  formatDateTime,
  type ApiPrivateResource,
  type ApiSessionUser,
  type AppView
} from "../lib/api";
import AuthRequiredCard from "./AuthRequiredCard";

type ResumeBuilderViewProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onNavigate: (view: AppView) => void;
};

type ResourceType = "career_profile" | "resume" | "cover_letter" | "private_document";

export default function ResumeBuilderView({ user, apiOnline, onNavigate }: ResumeBuilderViewProps) {
  const [resources, setResources] = useState<ApiPrivateResource[]>([]);
  const [selected, setSelected] = useState<ApiPrivateResource | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Builder form fields
  const [resourceType, setResourceType] = useState<ResourceType>("resume");
  const [title, setTitle] = useState("");
  const [targetRole, setTargetRole] = useState("");
  const [coreSkills, setCoreSkills] = useState("");
  const [experienceSummary, setExperienceSummary] = useState("");

  const loadResources = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await apiRequest<{ resources: ApiPrivateResource[] }>("/private-resources");
    setLoading(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    const list = res.data?.resources ?? [];
    setResources(list);
    setSelected(current => current ?? list[0] ?? null);
  }, []);

  useEffect(() => {
    if (!user) return;
    loadResources();
  }, [user, loadResources]);

  if (!user) {
    return (
      <AuthRequiredCard
        areaTitle="AI Resume Builder & Career Profile"
        description="Sign in to create and manage individual-owned resumes, career profiles, and cover letters in your personal vault."
        apiOnline={apiOnline}
        onNavigate={onNavigate}
      />
    );
  }

  const composedSummary = [
    targetRole.trim() ? `Target role: ${targetRole.trim()}` : "",
    coreSkills.trim() ? `Core skills: ${coreSkills.trim()}` : "",
    experienceSummary.trim() ? experienceSummary.trim() : ""
  ]
    .filter(Boolean)
    .join("\n\n");

  async function saveResource(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!title.trim()) {
      setError("A document title is required.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ resource: ApiPrivateResource }>("/private-resources", {
        body: {
          resourceType,
          title: title.trim(),
          contentSummary: composedSummary.slice(0, 4000)
        }
      });
      if (!res.ok || !res.data?.resource) {
        setError(res.error ?? "Could not save private resource.");
        return;
      }
      setTitle("");
      setTargetRole("");
      setCoreSkills("");
      setExperienceSummary("");
      setNotice("Saved to your personal vault. Only you can view it unless you issue an explicit data-access grant.");
      await loadResources();
      setSelected(res.data.resource);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-gold">Personal Career Vault</p>
          <h1>AI Resume Builder &amp; Career Profile</h1>
          <p className="view-subtitle">
            Structured career profiles and resumes saved directly to `individual_private_resources` under your ownership.
          </p>
        </div>
        <button type="button" className="btn-ghost-light" onClick={() => onNavigate("workspaces")}>
          Share via Consent Grant
        </button>
      </header>

      <div className="dev-status-banner">
        <strong>Stage 4 Development Status:</strong> Saving and viewing structured career records is live when connected to PostgreSQL. AI rewriting, ATS keyword optimization, and binary PDF/DOCX object-storage upload services are planned Stage 4 backend capabilities and are not yet active.
      </div>

      {error && <div className="alert-error" role="alert">{error}</div>}
      {notice && <div className="alert-success" role="status">{notice}</div>}

      <div className="two-col-layout">
        <section className="panel-card">
          <h2>Create Career Profile or Resume</h2>
          <form className="form-stack" onSubmit={saveResource}>
            <div className="grid-2">
              <div className="field-group">
                <label htmlFor="rb-type">Record type</label>
                <select id="rb-type" value={resourceType} onChange={e => setResourceType(e.target.value as ResourceType)}>
                  <option value="resume">Resume</option>
                  <option value="career_profile">Career Profile</option>
                  <option value="cover_letter">Cover Letter</option>
                  <option value="private_document">Private Document</option>
                </select>
              </div>
              <div className="field-group">
                <label htmlFor="rb-title">Document title</label>
                <input
                  id="rb-title"
                  type="text"
                  required
                  maxLength={200}
                  value={title}
                  onChange={e => setTitle(e.target.value)}
                  placeholder="Senior Backend Engineer CV — v1"
                />
              </div>
            </div>

            <div className="field-group">
              <label htmlFor="rb-role">Target role / headline</label>
              <input
                id="rb-role"
                type="text"
                maxLength={140}
                value={targetRole}
                onChange={e => setTargetRole(e.target.value)}
                placeholder="Principal Platform Engineer · Distributed Systems"
              />
            </div>

            <div className="field-group">
              <label htmlFor="rb-skills">Verified skills (comma-separated)</label>
              <input
                id="rb-skills"
                type="text"
                maxLength={300}
                value={coreSkills}
                onChange={e => setCoreSkills(e.target.value)}
                placeholder="TypeScript, PostgreSQL, Row-Level Security, Fastify, React"
              />
            </div>

            <div className="field-group">
              <label htmlFor="rb-summary">Experience highlights &amp; factual achievements</label>
              <textarea
                id="rb-summary"
                rows={7}
                maxLength={3400}
                value={experienceSummary}
                onChange={e => setExperienceSummary(e.target.value)}
                placeholder="Write only factual, verifiable roles, dates, metrics, and projects..."
              />
            </div>

            <button type="submit" className="btn-primary-blue" disabled={busy}>
              {busy ? "Saving to personal vault..." : "Save Private Career Record"}
            </button>
          </form>
        </section>

        <section className="panel-card">
          <h2>Live Document Preview &amp; Vault</h2>
          {(title || composedSummary) ? (
            <article className="resume-preview-sheet">
              <div className="meta-inline">
                <span>Draft preview</span>
                <span aria-hidden="true">·</span>
                <span>{resourceType.replace(/_/g, " ")}</span>
              </div>
              <h3>{title || "Untitled Career Document"}</h3>
              <pre className="resume-summary-pre">{composedSummary || "Add role, skills, and achievements to preview."}</pre>
            </article>
          ) : selected ? (
            <article className="resume-preview-sheet">
              <div className="meta-inline">
                <span>Saved record</span>
                <span aria-hidden="true">·</span>
                <span>{selected.resource_type.replace(/_/g, " ")}</span>
                <span aria-hidden="true">·</span>
                <span className="mono-num">{formatDateTime(selected.created_at)}</span>
              </div>
              <h3>{selected.title}</h3>
              <p className="mono-id">Resource ID: {selected.id}</p>
              <pre className="resume-summary-pre">{selected.content_summary || "No summary text stored."}</pre>
            </article>
          ) : (
            <p className="muted-text">Select a saved record below or draft a new career profile on the left.</p>
          )}

          <hr className="hairline-divider" />

          <h3>Saved Vault Records ({resources.length})</h3>
          {loading ? (
            <div className="skeleton-list"><div className="skeleton-row" /></div>
          ) : resources.length === 0 ? (
            <p className="muted-text">Your personal vault is empty.</p>
          ) : (
            <div className="workspace-list">
              {resources.map(item => (
                <div className="list-row" key={item.id}>
                  <div>
                    <strong>{item.title}</strong>
                    <div className="meta-inline">
                      <span>{item.resource_type.replace(/_/g, " ")}</span>
                      <span aria-hidden="true">·</span>
                      <span className="mono-num">{formatDateTime(item.created_at)}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    onClick={() => setSelected(item)}
                  >
                    Inspect
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
