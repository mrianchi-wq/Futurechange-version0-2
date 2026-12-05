import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  apiRequest,
  formatDateTime,
  safeHttpUrl,
  type ApiSessionUser,
  type AppView
} from "../lib/api";
import AuthRequiredCard from "./AuthRequiredCard";

type JobDiscoveryViewProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onNavigate: (view: AppView) => void;
};

type JobMatch = {
  vacancy: {
    id: string;
    title: string;
    employer_name: string;
    location?: string | null;
    work_mode: string;
    employment_type: string;
    salary_min?: string | number | null;
    salary_currency?: string | null;
    job_url: string;
    source_key: string;
  };
  matchScore: number;
  matchReasons: string[];
};

type JobApplication = {
  id: string;
  job_title: string;
  employer_name: string | null;
  job_location: string | null;
  job_url: string | null;
  status: string;
  submission_mode: string;
  external_confirmation_ref: string | null;
  submitted_at: string | null;
  updated_at: string;
};

type ApplicationEvent = {
  id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  source_key: string | null;
  occurred_at: string;
};

type JobSource = { source_key: string; display_name: string; source_type: string };
type SearchPreferences = {
  jobTitles: string[];
  keywords: string[];
  locations: string[];
  workModes: Array<"remote" | "hybrid" | "on_site">;
  employmentTypes: string[];
  excludedEmployers: string[];
  approvedSources: string[];
  minimumSalary?: number;
  salaryCurrency?: string;
};

const STATUS_FILTERS = [
  { key: "", label: "All" },
  { key: "draft", label: "Drafts" },
  { key: "submitted", label: "Submitted" },
  { key: "under_review", label: "Under Review" },
  { key: "interview_requested", label: "Interview" },
  { key: "blocked", label: "Blocked" }
] as const;

export default function JobDiscoveryView({ user, apiOnline, onNavigate }: JobDiscoveryViewProps) {
  const [matches, setMatches] = useState<JobMatch[]>([]);
  const [matchNotice, setMatchNotice] = useState<string | null>(null);
  const [preferencesConfigured, setPreferencesConfigured] = useState(false);
  const [sources, setSources] = useState<JobSource[]>([]);
  const [jobTitles, setJobTitles] = useState("");
  const [keywords, setKeywords] = useState("");
  const [locations, setLocations] = useState("");
  const [workModes, setWorkModes] = useState<Array<"remote" | "hybrid" | "on_site">>(["remote"]);
  const [employmentTypes, setEmploymentTypes] = useState("full-time");
  const [excludedEmployers, setExcludedEmployers] = useState("");
  const [approvedSources, setApprovedSources] = useState<string[]>([]);
  const [minimumSalary, setMinimumSalary] = useState("");
  const [salaryCurrency, setSalaryCurrency] = useState("INR");
  const [savingPreferences, setSavingPreferences] = useState(false);
  const [preferencesMessage, setPreferencesMessage] = useState<string | null>(null);
  const [applications, setApplications] = useState<JobApplication[]>([]);
  const [statusFilter, setStatusFilter] = useState("");
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
  const [events, setEvents] = useState<ApplicationEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draftNotice, setDraftNotice] = useState<string | null>(null);
  const [savingDraftId, setSavingDraftId] = useState<string | null>(null);
  const [liveSearching, setLiveSearching] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    const appPath = statusFilter ? `/job-applications?status=${encodeURIComponent(statusFilter)}` : "/job-applications";
    const [matchRes, appRes] = await Promise.all([
      apiRequest<{ matches: JobMatch[]; preferencesConfigured: boolean }>("/job-applications/matches"),
      apiRequest<{ applications: JobApplication[] }>(appPath)
    ]);
    setLoading(false);

    if (matchRes.ok) {
      setMatches(matchRes.data?.matches ?? []);
      const configured = matchRes.data?.preferencesConfigured ?? false;
      setPreferencesConfigured(configured);
      setMatchNotice(configured ? null : "Save your job-search preferences below. You do not need to enable automated applications to search for jobs.");
    } else {
      setMatches([]);
      setPreferencesConfigured(false);
      setMatchNotice(matchRes.error);
    }

    if (appRes.ok) {
      setApplications(appRes.data?.applications ?? []);
    } else {
      setError(appRes.error);
    }
  }, [statusFilter]);

  const loadPreferences = useCallback(async () => {
    const [sourceRes, preferencesRes] = await Promise.all([
      apiRequest<{ sources: JobSource[] }>("/job-search/sources"),
      apiRequest<{ preferences: { preferences: SearchPreferences } | null }>("/job-search/preferences")
    ]);
    if (sourceRes.ok) setSources(sourceRes.data?.sources ?? []);
    if (preferencesRes.ok) {
      const saved = preferencesRes.data?.preferences?.preferences;
      if (saved) {
        setJobTitles(saved.jobTitles.join(", "));
        setKeywords(saved.keywords.join(", "));
        setLocations(saved.locations.join(", "));
        setWorkModes(saved.workModes);
        setEmploymentTypes(saved.employmentTypes.join(", "));
        setExcludedEmployers(saved.excludedEmployers.join(", "));
        setApprovedSources(saved.approvedSources);
        setMinimumSalary(saved.minimumSalary === undefined ? "" : String(saved.minimumSalary));
        setSalaryCurrency(saved.salaryCurrency ?? "INR");
      }
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    loadData();
    loadPreferences();
  }, [user, loadData, loadPreferences]);

  function toggleWorkMode(mode: "remote" | "hybrid" | "on_site") {
    setWorkModes(current => current.includes(mode)
      ? current.filter(item => item !== mode)
      : [...current, mode]);
  }

  function toggleSource(sourceKey: string) {
    setApprovedSources(current => current.includes(sourceKey)
      ? current.filter(item => item !== sourceKey)
      : [...current, sourceKey]);
  }

  async function savePreferences(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSavingPreferences(true);
    setPreferencesMessage(null);
    const split = (value: string) => value.split(",").map(item => item.trim()).filter(Boolean);
    const body: SearchPreferences = {
      jobTitles: split(jobTitles),
      keywords: split(keywords),
      locations: split(locations),
      workModes,
      employmentTypes: split(employmentTypes),
      excludedEmployers: split(excludedEmployers),
      approvedSources,
      ...(minimumSalary.trim() ? { minimumSalary: Number(minimumSalary), salaryCurrency } : {})
    };
    const result = await apiRequest<{ preferences: { preferences: SearchPreferences } }>("/job-search/preferences", {
      method: "PUT",
      body
    });
    setSavingPreferences(false);
    if (!result.ok) {
      setPreferencesMessage(result.error ?? "Could not save your job-search preferences.");
      return;
    }
    setPreferencesMessage("Job-search preferences saved. This does not enable automated applications.");
    setPreferencesConfigured(true);
    await loadData();
  }

  async function inspectEvents(applicationId: string) {
    setSelectedAppId(applicationId);
    const res = await apiRequest<{ events: ApplicationEvent[] }>(`/job-applications/${applicationId}/events`);
    if (res.ok && res.data?.events) {
      setEvents(res.data.events);
    } else {
      setEvents([]);
    }
  }

  async function saveVacancyDraft(vacancyId: string) {
    setSavingDraftId(vacancyId);
    setDraftNotice(null);
    setError(null);
    try {
      const res = await apiRequest<{ application: JobApplication; created: boolean; submissionEnabled: false }>(
        "/job-applications/drafts",
        { body: { vacancyId } }
      );
      if (!res.ok) {
        setError(res.error ?? "Could not save this vacancy to your application tracker.");
        return;
      }
      setDraftNotice(res.data?.created
        ? "Vacancy saved as a draft in your personal application tracker. Nothing was submitted."
        : "This vacancy is already in your application tracker.");
      await loadData();
    } finally {
      setSavingDraftId(null);
    }
  }


  async function searchLiveJobs() {
    setLiveSearching(true);
    setError(null);
    setMatchNotice(null);
    try {
      const result = await apiRequest<{ matches: JobMatch[]; sourceApproved: boolean; message?: string; count?: number }>(
        "/job-search/live-matches"
      );
      if (!result.ok) {
        setError(result.error ?? "Live job search could not be completed.");
        return;
      }
      if (!result.data?.sourceApproved) {
        setMatches([]);
        setMatchNotice(result.data?.message ?? "This live job source is not yet approved.");
        return;
      }
      setMatches(result.data?.matches ?? []);
      setMatchNotice(`Live source checked. ${result.data?.count ?? 0} matching vacancies found. Applications have not been submitted.`);
    } finally {
      setLiveSearching(false);
    }
  }

  if (!user) {
    return (
      <AuthRequiredCard
        areaTitle="Job Discovery & Application Tracking"
        description="Sign in to view ranked vacancies from approved job sources and track your application status history."
        apiOnline={apiOnline}
        onNavigate={onNavigate}
      />
    );
  }

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-blue">Discovery &amp; Pipeline Tracking</p>
          <h1>Job Discovery &amp; Applications</h1>
          <p className="view-subtitle">
            Search preferences and application tracking are separate from advance permission for automated applications.
          </p>
        </div>
        <div className="choice-row">
          <button type="button" className="btn-secondary" onClick={() => void searchLiveJobs()} disabled={liveSearching || !preferencesConfigured}>
            {liveSearching ? "Searching live jobs…" : "Search Live Jobs"}
          </button>
          <button type="button" className="btn-primary-gold" onClick={() => onNavigate("job-agent")}>
            Application Agent Settings
          </button>
        </div>
      </header>

      <div className="dev-status-banner">
        <strong>Job discovery:</strong> Search preferences are independent. Saving them does not grant the Job Application Agent permission to submit applications. Only reviewed and approved job sources can be selected.
      </div>

      <section className="panel-card">
        <div className="section-title-row">
          <h2>Job-search preferences</h2>
          <span className="status-label">{preferencesConfigured ? "Saved" : "Not configured"}</span>
        </div>
        <p className="muted-text">Choose the roles, locations and work arrangements you want to discover. These filters never authorize applications to be submitted.</p>
        {sources.length === 0 ? (
          <div className="empty-state">
            <p>No job sources have been reviewed and approved yet. Vacancy matching will become available when a source integration is approved and connected.</p>
          </div>
        ) : (
          <form className="form-stack" onSubmit={savePreferences}>
            <div className="field-group">
              <label htmlFor="search-job-titles">Job titles (comma-separated)</label>
              <input id="search-job-titles" value={jobTitles} onChange={event => setJobTitles(event.target.value)} placeholder="HR Assistant, Recruitment Coordinator" required />
            </div>
            <div className="field-group">
              <label htmlFor="search-keywords">Skills and keywords</label>
              <input id="search-keywords" value={keywords} onChange={event => setKeywords(event.target.value)} placeholder="customer service, administration, HR" />
            </div>
            <div className="field-group">
              <label htmlFor="search-locations">Preferred locations (comma-separated)</label>
              <input id="search-locations" value={locations} onChange={event => setLocations(event.target.value)} placeholder="India, Remote, Shillong" required />
            </div>
            <div className="field-group">
              <label>Work modes</label>
              <div className="choice-row">
                {(["remote", "hybrid", "on_site"] as const).map(mode => (
                  <label className="check-choice" key={mode}>
                    <input type="checkbox" checked={workModes.includes(mode)} onChange={() => toggleWorkMode(mode)} />
                    <span>{mode.replace("_", " ")}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="grid-2">
              <div className="field-group">
                <label htmlFor="search-employment-types">Employment types</label>
                <input id="search-employment-types" value={employmentTypes} onChange={event => setEmploymentTypes(event.target.value)} placeholder="full-time, contract" required />
              </div>
              <div className="field-group">
                <label htmlFor="search-excluded-employers">Excluded employers</label>
                <input id="search-excluded-employers" value={excludedEmployers} onChange={event => setExcludedEmployers(event.target.value)} placeholder="Optional" />
              </div>
            </div>
            <div className="field-group">
              <label>Approved job sources</label>
              <div className="choice-row">
                {sources.map(source => (
                  <label className="check-choice" key={source.source_key}>
                    <input type="checkbox" checked={approvedSources.includes(source.source_key)} onChange={() => toggleSource(source.source_key)} />
                    <span>{source.display_name}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="grid-2">
              <div className="field-group">
                <label htmlFor="search-minimum-salary">Minimum salary (optional)</label>
                <input id="search-minimum-salary" type="number" min="0" value={minimumSalary} onChange={event => setMinimumSalary(event.target.value)} placeholder="No minimum" />
              </div>
              <div className="field-group">
                <label htmlFor="search-salary-currency">Currency</label>
                <select id="search-salary-currency" value={salaryCurrency} onChange={event => setSalaryCurrency(event.target.value)}>
                  <option value="INR">INR</option><option value="USD">USD</option><option value="GBP">GBP</option><option value="CAD">CAD</option><option value="AUD">AUD</option>
                </select>
              </div>
            </div>
            {preferencesMessage && <div className={preferencesConfigured ? "alert-success" : "alert-error"} role="status">{preferencesMessage}</div>}
            <div className="action-row">
              <button type="submit" className="btn-primary-blue" disabled={savingPreferences || workModes.length === 0 || approvedSources.length === 0}>
                {savingPreferences ? "Saving…" : "Save job-search preferences"}
              </button>
            </div>
          </form>
        )}
        {preferencesMessage && sources.length === 0 && <div className="alert-error" role="status">{preferencesMessage}</div>}
      </section>

      {error && <div className="alert-error" role="alert">{error}</div>}
      {draftNotice && <div className="alert-success" role="status">{draftNotice}</div>}

      <div className="two-col-layout">
        <section className="panel-card">
          <div className="section-title-row">
            <h2>Verified Vacancy Matches ({matches.length})</h2>
            <button type="button" className="btn-secondary-sm" onClick={loadData} disabled={loading}>
              Refresh
            </button>
          </div>

          {matchNotice && (
            <div className="empty-state">
              <p>{matchNotice}</p>
            </div>
          )}

          {!matchNotice && matches.length === 0 && !loading && (
            <div className="empty-state">
              <p>No verified vacancies currently match your saved search preferences from approved sources.</p>
            </div>
          )}

          <div className="workspace-list">
            {matches.map(item => {
              const url = safeHttpUrl(item.vacancy.job_url);
              return (
                <article className="list-row-vertical" key={item.vacancy.id}>
                  <div className="section-title-row">
                    <strong>{item.vacancy.title}</strong>
                    <span className="mono-num status-text-active">{item.matchScore}% match</span>
                  </div>
                  <div className="meta-inline">
                    <span>{item.vacancy.employer_name}</span>
                    <span aria-hidden="true">·</span>
                    <span>{item.vacancy.location || item.vacancy.work_mode.replace("_", " ")}</span>
                    <span aria-hidden="true">·</span>
                    <span>{item.vacancy.employment_type}</span>
                    {item.vacancy.salary_min != null && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="mono-num">{item.vacancy.salary_min} {item.vacancy.salary_currency ?? ""}</span>
                      </>
                    )}
                  </div>
                  <ul className="plain-list compact">
                    {item.matchReasons.map(reason => <li key={reason}>{reason}</li>)}
                  </ul>
                  <div className="meta-inline">
                    <span>Source: {item.vacancy.source_key}</span>
                    {url && (
                      <>
                        <span aria-hidden="true">·</span>
                        <a href={url} target="_blank" rel="noopener noreferrer" className="inline-link">
                          Open Posting
                        </a>
                      </>
                    )}
                  </div>
                  <div className="action-row">
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() => saveVacancyDraft(item.vacancy.id)}
                      disabled={savingDraftId === item.vacancy.id}
                    >
                      {savingDraftId === item.vacancy.id ? "Saving draft..." : "Save to application tracker"}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        <section className="panel-card">
          <div className="section-title-row">
            <h2>Your Application Records ({applications.length})</h2>
          </div>

          <div className="segmented-tabs" role="tablist" aria-label="Filter application status">
            {STATUS_FILTERS.map(item => (
              <button
                key={item.key || "all"}
                type="button"
                className={statusFilter === item.key ? "seg-active" : ""}
                onClick={() => setStatusFilter(item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>

          {loading ? (
            <div className="skeleton-list"><div className="skeleton-row" /></div>
          ) : applications.length === 0 ? (
            <div className="empty-state">
              <p>No application records exist for this filter yet.</p>
            </div>
          ) : (
            <div className="workspace-list">
              {applications.map(app => {
                const url = safeHttpUrl(app.job_url);
                return (
                  <article className="list-row-vertical" key={app.id}>
                    <div className="section-title-row">
                      <strong>{app.job_title}</strong>
                      <span className="status-label">{app.status.replace(/_/g, " ")}</span>
                    </div>
                    <div className="meta-inline">
                      <span>{app.employer_name || "Employer unlisted"}</span>
                      <span aria-hidden="true">·</span>
                      <span>{app.job_location || "Location unlisted"}</span>
                      <span aria-hidden="true">·</span>
                      <span className="mono-num">{formatDateTime(app.updated_at)}</span>
                    </div>
                    <div className="action-row">
                      <button type="button" className="btn-secondary-sm" onClick={() => inspectEvents(app.id)}>
                        View Status Events
                      </button>
                      {url && (
                        <a href={url} target="_blank" rel="noopener noreferrer" className="inline-link">
                          Job URL
                        </a>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {selectedAppId && (
            <>
              <hr className="hairline-divider" />
              <h3>Status Event Timeline</h3>
              {events.length === 0 ? (
                <p className="muted-text">No status events recorded for this application.</p>
              ) : (
                <div className="workspace-list">
                  {events.map(ev => (
                    <div className="list-row" key={ev.id}>
                      <div>
                        <strong>{ev.event_type.replace(/_/g, " ")}</strong>
                        <div className="meta-inline">
                          <span>{ev.from_status ?? "start"} → {ev.to_status ?? "recorded"}</span>
                        </div>
                      </div>
                      <span className="mono-num muted-text">{formatDateTime(ev.occurred_at)}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
