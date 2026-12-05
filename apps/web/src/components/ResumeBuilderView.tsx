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

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character] ?? character);
}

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

  function exportPrintableDocument() {
    const documentTitle = title.trim() || selected?.title || "My Career Document";
    const documentSummary = composedSummary || selected?.content_summary || "";
    if (!documentSummary.trim()) {
      setError("Add career details or select a saved record before exporting.");
      return;
    }

    const printWindow = window.open("", "_blank");
    if (!printWindow) {
      setError("Your browser blocked the print window. Allow pop-ups for FutureChange and try again.");
      return;
    }

    const safeTitle = escapeHtml(documentTitle);
    const safeSummary = escapeHtml(documentSummary);
    const safeType = escapeHtml((title.trim() ? resourceType : selected?.resource_type ?? resourceType).replace(/_/g, " "));
    printWindow.document.open();
    printWindow.document.write(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 48px 24px; color: #172033; background: #fff; font: 15px/1.65 Arial, sans-serif; }
    main { max-width: 760px; margin: 0 auto; }
    .eyebrow { margin: 0 0 8px; color: #6541a5; font-size: 11px; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; }
    h1 { margin: 0; padding-bottom: 18px; border-bottom: 3px solid #6541a5; font-size: 30px; line-height: 1.2; overflow-wrap: anywhere; }
    .type { margin: 12px 0 28px; color: #647084; font-size: 12px; text-transform: capitalize; }
    .content { white-space: pre-wrap; overflow-wrap: anywhere; font: 14px/1.8 Arial, sans-serif; }
    footer { margin-top: 44px; padding-top: 12px; border-top: 1px solid #d9deea; color: #778196; font-size: 10px; }
    @page { size: A4; margin: 18mm; }
    @media print { body { padding: 0; } main { max-width: none; } }
  </style>
</head>
<body>
  <main>
    <p class="eyebrow">FutureChange · Career Document</p>
    <h1>${safeTitle}</h1>
    <p class="type">${safeType}</p>
    <section class="content">${safeSummary}</section>
    <footer>Prepared with FutureChange. Please review all details for accuracy before sharing.</footer>
  </main>
  <script>window.addEventListener("load", () => window.setTimeout(() => window.print(), 300));</script>
</body>
</html>`);
    printWindow.document.close();
    printWindow.focus();
    setError(null);
  }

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
        <strong>Stage 4 Development Status:</strong> Career records save to your private vault. You can now export a clean, print-ready document and choose “Save as PDF” in your browser. AI rewriting, ATS keyword optimization, and DOCX export are not yet active.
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
          <div className="section-title-row">
            <h2>Live Document Preview &amp; Vault</h2>
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={exportPrintableDocument}
              disabled={!composedSummary.trim() && !selected?.content_summary?.trim()}
            >
              Export / Print PDF
            </button>
          </div>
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
