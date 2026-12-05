import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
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
  const [editingId, setEditingId] = useState<string | null>(null);

  const [resourceType, setResourceType] = useState<ResourceType>("resume");
  const [title, setTitle] = useState("");
  const [fullName, setFullName] = useState(user?.displayName ?? "");
  const [email, setEmail] = useState(user?.email ?? "");
  const [phone, setPhone] = useState("");
  const [location, setLocation] = useState("");
  const [targetRole, setTargetRole] = useState("");
  const [professionalSummary, setProfessionalSummary] = useState("");
  const [coreSkills, setCoreSkills] = useState("");
  const [experienceSummary, setExperienceSummary] = useState("");
  const [education, setEducation] = useState("");
  const [certifications, setCertifications] = useState("");
  const [targetJobDescription, setTargetJobDescription] = useState("");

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

  useEffect(() => {
    if (!fullName && user?.displayName) setFullName(user.displayName);
    if (!email && user?.email) setEmail(user.email);
  }, [user, fullName, email]);

  const composedSummary = useMemo(() => {
    const contact = [email.trim(), phone.trim(), location.trim()].filter(Boolean).join(" · ");
    const sections = [
      fullName.trim(),
      targetRole.trim(),
      contact,
      professionalSummary.trim() ? "PROFILE\n" + professionalSummary.trim() : "",
      coreSkills.trim() ? "KEY SKILLS\n" + coreSkills.trim() : "",
      experienceSummary.trim() ? "EXPERIENCE\n" + experienceSummary.trim() : "",
      education.trim() ? "EDUCATION\n" + education.trim() : "",
      certifications.trim() ? "CERTIFICATIONS\n" + certifications.trim() : ""
    ];
    return sections.filter(Boolean).join("\n\n");
  }, [fullName, email, phone, location, targetRole, professionalSummary, coreSkills, experienceSummary, education, certifications]);

  const hasDraft = Boolean(
    title.trim() ||
    targetRole.trim() ||
    professionalSummary.trim() ||
    coreSkills.trim() ||
    experienceSummary.trim() ||
    education.trim() ||
    certifications.trim() ||
    phone.trim() ||
    location.trim() ||
    (fullName.trim() && fullName.trim() !== (user?.displayName ?? "")) ||
    (email.trim() && email.trim() !== (user?.email ?? ""))
  );
  const previewLabel = hasDraft ? "Live draft" : selected ? "Saved record" : "New document preview";
  const previewTitle = hasDraft ? title.trim() || "Untitled Career Document" : selected?.title ?? "Untitled Career Document";
  const previewContent = hasDraft ? composedSummary : selected?.content_summary ?? composedSummary;
  const previewType = hasDraft ? resourceType : selected?.resource_type ?? resourceType;
  const completedSections = [
    fullName.trim(),
    targetRole.trim(),
    professionalSummary.trim(),
    coreSkills.trim(),
    experienceSummary.trim(),
    education.trim()
  ].filter(Boolean).length;
  const keywordCoverage = useMemo(() => {
    const terms = Array.from(new Set(
      targetJobDescription.toLowerCase().match(/[a-z][a-z0-9+#.-]{3,}/g) ?? []
    )).filter(term => !new Set(["with", "from", "this", "that", "will", "your", "have", "work", "role", "team", "year", "years", "what", "when", "where", "into", "about", "their", "they", "them", "you", "our", "theirs", "able", "must", "should"]).has(term)).slice(0, 60);
    const resumeText = composedSummary.toLowerCase();
    const matched = terms.filter(term => resumeText.includes(term));
    return {
      total: terms.length,
      matched,
      missing: terms.filter(term => !resumeText.includes(term)).slice(0, 12),
      percent: terms.length ? Math.round((matched.length / terms.length) * 100) : 0
    };
  }, [targetJobDescription, composedSummary]);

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

  function clearDraft() {
    setEditingId(null);
    setTitle("");
    setFullName(user?.displayName ?? "");
    setEmail(user?.email ?? "");
    setPhone("");
    setLocation("");
    setTargetRole("");
    setProfessionalSummary("");
    setCoreSkills("");
    setExperienceSummary("");
    setEducation("");
    setCertifications("");
  }

  async function saveResource(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!title.trim()) {
      setError("A document title is required.");
      return;
    }
    if (!composedSummary.trim()) {
      setError("Add at least your name or one career section before saving.");
      return;
    }
    if (composedSummary.length > 4000) {
      setError("This record is over the 4,000-character storage limit. Shorten the content before saving.");
      return;
    }

    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ resource: ApiPrivateResource }>(
        editingId ? `/private-resources/${editingId}` : "/private-resources",
        {
          method: editingId ? "PUT" : "POST",
          body: editingId
            ? { title: title.trim(), contentSummary: composedSummary }
            : { resourceType, title: title.trim(), contentSummary: composedSummary }
        }
      );
      if (!res.ok || !res.data?.resource) {
        setError(res.error ?? "Could not save private resource.");
        return;
      }
      const saved = res.data.resource;
      setResources(current => [saved, ...current.filter(item => item.id !== saved.id)].slice(0, 100));
      setSelected(saved);
      clearDraft();
      setNotice(editingId ? "Changes saved to your personal vault." : "Saved to your personal vault. Your saved content is shown in the preview and remains private to your account.");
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
            Build a structured career document, preview it, save it privately, and print or save it as a PDF from your browser.
          </p>
        </div>
        <button type="button" className="btn-ghost-light" onClick={() => onNavigate("workspaces")}>
          Share via Consent Grant
        </button>
      </header>

      <div className="dev-status-banner">
        <strong>Current capability:</strong> Build, edit, save and print your resume privately. The job-description checker below is a local keyword coverage aid, not a guarantee of ATS ranking or an AI assessment.
      </div>

      {error && <div className="alert-error" role="alert">{error}</div>}
      {notice && <div className="alert-success" role="status">{notice}</div>}

      <div className="two-col-layout">
        <section className="panel-card">
          <div className="section-title-row">
            <h2>{editingId ? "Edit Saved Career Document" : "Create Career Document"}</h2>
            <span className="status-label">{completedSections}/6 sections</span>
          </div>
          <p className="muted-text">Use factual details only. You can leave optional sections blank and complete the document later.</p>
          {editingId && <button type="button" className="btn-ghost-light" onClick={clearDraft}>Cancel editing</button>}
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
                <input id="rb-title" type="text" required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} placeholder="My Professional Resume" />
              </div>
            </div>

            <div className="field-group">
              <label htmlFor="rb-name">Full name</label>
              <input id="rb-name" type="text" maxLength={160} value={fullName} onChange={e => setFullName(e.target.value)} placeholder="Your full name" />
            </div>

            <div className="grid-2">
              <div className="field-group">
                <label htmlFor="rb-email">Email</label>
                <input id="rb-email" type="email" maxLength={254} value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" />
              </div>
              <div className="field-group">
                <label htmlFor="rb-phone">Phone</label>
                <input id="rb-phone" type="tel" maxLength={40} value={phone} onChange={e => setPhone(e.target.value)} placeholder="+91 ..." />
              </div>
            </div>

            <div className="field-group">
              <label htmlFor="rb-location">Location</label>
              <input id="rb-location" type="text" maxLength={120} value={location} onChange={e => setLocation(e.target.value)} placeholder="City, Country" />
            </div>

            <div className="field-group">
              <label htmlFor="rb-role">Target role / professional headline</label>
              <input id="rb-role" type="text" maxLength={140} value={targetRole} onChange={e => setTargetRole(e.target.value)} placeholder="Customer Support Specialist" />
            </div>

            <div className="field-group">
              <label htmlFor="rb-profile">Professional profile</label>
              <textarea id="rb-profile" rows={4} maxLength={900} value={professionalSummary} onChange={e => setProfessionalSummary(e.target.value)} placeholder="A short factual introduction about your experience, strengths, and career direction..." />
            </div>

            <div className="field-group">
              <label htmlFor="rb-skills">Skills (comma-separated)</label>
              <input id="rb-skills" type="text" maxLength={500} value={coreSkills} onChange={e => setCoreSkills(e.target.value)} placeholder="Customer service, communication, scheduling..." />
            </div>

            <div className="field-group">
              <label htmlFor="rb-experience">Work experience &amp; achievements</label>
              <textarea id="rb-experience" rows={6} maxLength={1800} value={experienceSummary} onChange={e => setExperienceSummary(e.target.value)} placeholder="Role — Employer — Dates\nResponsibilities and measurable achievements..." />
            </div>

            <div className="field-group">
              <label htmlFor="rb-education">Education</label>
              <textarea id="rb-education" rows={3} maxLength={700} value={education} onChange={e => setEducation(e.target.value)} placeholder="Qualification — Institution — Year" />
            </div>

            <div className="field-group">
              <label htmlFor="rb-certifications">Certifications, courses or languages</label>
              <textarea id="rb-certifications" rows={3} maxLength={500} value={certifications} onChange={e => setCertifications(e.target.value)} placeholder="Relevant certificates, courses, and languages..." />
            </div>

            <div className="meta-inline">
              <span>{composedSummary.length}/4,000 characters</span>
              <span>·</span>
              <span>Preview updates as you type</span>
            </div>
            <button type="submit" className="btn-primary-blue" disabled={busy || composedSummary.length > 4000}>
              {busy ? "Saving to personal vault..." : editingId ? "Update Saved Document" : "Save Private Career Document"}
            </button>
          </form>
        </section>

        <section className="panel-card">
          <div className="section-title-row">
            <h2>Document Preview</h2>
            <button type="button" className="btn-secondary-sm" onClick={() => window.print()} disabled={!previewContent.trim()}>
              Print / Save PDF
            </button>
          </div>
          <article className="resume-preview-sheet resume-print-sheet">
            <div className="meta-inline">
              <span>{previewLabel}</span>
              <span aria-hidden="true">·</span>
              <span>{previewType.replace(/_/g, " ")}</span>
              {!hasDraft && selected && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="mono-num">{formatDateTime(selected.created_at)}</span>
                </>
              )}
            </div>
            <h3>{previewTitle}</h3>
            <pre className="resume-summary-pre">{previewContent || "Add your details to see the document preview."}</pre>
          </article>

          <hr className="hairline-divider" />

          <section className="form-stack" aria-label="Job description keyword coverage">
            <h3>Job Description Keyword Check</h3>
            <p className="muted-text">Paste a job description to compare its important terms with this resume draft. This runs in your browser and does not upload the job description.</p>
            <div className="field-group">
              <label htmlFor="rb-job-description">Target job description</label>
              <textarea id="rb-job-description" rows={5} maxLength={8000} value={targetJobDescription} onChange={event => setTargetJobDescription(event.target.value)} placeholder="Paste the job requirements here..." />
            </div>
            {targetJobDescription.trim() && (
              <div className="alert-info" role="status">
                <strong>Keyword coverage: {keywordCoverage.percent}%</strong>
                <p>{keywordCoverage.matched.length} of {keywordCoverage.total} distinct role keywords appear in the current resume text.</p>
                {keywordCoverage.missing.length > 0 && <p><strong>Consider addressing where truthful:</strong> {keywordCoverage.missing.join(", ")}</p>}
                {keywordCoverage.total === 0 && <p>No relevant keywords were detected in the pasted description.</p>}
              </div>
            )}
          </section>

          <hr className="hairline-divider" />

          <div className="section-title-row">
            <h3>Saved Personal Vault ({resources.length})</h3>
            <button type="button" className="btn-secondary-sm" onClick={loadResources} disabled={loading}>
              {loading ? "Refreshing..." : "Refresh"}
            </button>
          </div>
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
                  <div className="meta-inline">
                    <button type="button" className="btn-secondary-sm" onClick={() => {
                      setSelected(item);
                      clearDraft();
                    }}>
                      Inspect
                    </button>
                    <button type="button" className="btn-secondary-sm" onClick={() => {
                      setSelected(item);
                      setEditingId(item.id);
                      setResourceType(item.resource_type);
                      setTitle(item.title);
                      const lines = item.content_summary.split("\\n");
                      const section = (heading: string, next: string[]) => {
                        const start = lines.indexOf(heading);
                        if (start < 0) return "";
                        const end = next.map(value => lines.indexOf(value, start + 1)).filter(value => value >= 0);
                        return lines.slice(start + 1, end.length ? Math.min(...end) : lines.length).join("\\n").trim();
                      };
                      const first = lines[0] ?? "";
                      setFullName(first);
                      setTargetRole(lines[1] ?? "");
                      const contact = (lines[2] ?? "").split(" · ");
                      setEmail(contact.find(value => value.includes("@")) ?? "");
                      setPhone(contact.find(value => /^\\+?[0-9 ()-]{7,}$/.test(value)) ?? "");
                      setLocation(contact.filter(value => value !== (contact.find(item => item.includes("@")) ?? "") && value !== (contact.find(item => /^\\+?[0-9 ()-]{7,}$/.test(item)) ?? "")).join(" · "));
                      setProfessionalSummary(section("PROFILE", ["KEY SKILLS", "EXPERIENCE", "EDUCATION", "CERTIFICATIONS"]));
                      setCoreSkills(section("KEY SKILLS", ["EXPERIENCE", "EDUCATION", "CERTIFICATIONS"]));
                      setExperienceSummary(section("EXPERIENCE", ["EDUCATION", "CERTIFICATIONS"]));
                      setEducation(section("EDUCATION", ["CERTIFICATIONS"]));
                      setCertifications(section("CERTIFICATIONS", []));
                      setNotice("Editing a saved record. Review the fields before updating.");
                      setError(null);
                    }}>
                      Edit
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
