import { useCallback, useEffect, useState } from "react";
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

const STATUS_FILTERS = [
  { key: "", label: "All" },
  { key: "submitted", label: "Submitted" },
  { key: "under_review", label: "Under Review" },
  { key: "interview_requested", label: "Interview" },
  { key: "blocked", label: "Blocked" }
] as const;

export default function JobDiscoveryView({ user, apiOnline, onNavigate }: JobDiscoveryViewProps) {
  const [matches, setMatches] = useState<JobMatch[]>([]);
  const [matchNotice, setMatchNotice] = useState<string | null>(null);
  const [applications, setApplications] = useState<JobApplication[]>([]);
  const [statusFilter, setStatusFilter] = useState("");
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
  const [events, setEvents] = useState<ApplicationEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    const appPath = statusFilter ? `/job-applications?status=${encodeURIComponent(statusFilter)}` : "/job-applications";
    const [matchRes, appRes] = await Promise.all([
      apiRequest<{ matches: JobMatch[] }>("/job-applications/matches"),
      apiRequest<{ applications: JobApplication[] }>(appPath)
    ]);
    setLoading(false);

    if (matchRes.ok) {
      setMatches(matchRes.data?.matches ?? []);
      setMatchNotice(null);
    } else if (matchRes.status === 409) {
      setMatches([]);
      setMatchNotice(matchRes.error ?? "Enable an active advance-application preference in Job Agent to rank verified vacancies.");
    } else {
      setMatches([]);
      setMatchNotice(matchRes.error);
    }

    if (appRes.ok) {
      setApplications(appRes.data?.applications ?? []);
    } else {
      setError(appRes.error);
    }
  }, [statusFilter]);

  useEffect(() => {
    if (!user) return;
    loadData();
  }, [user, loadData]);

  async function inspectEvents(applicationId: string) {
    setSelectedAppId(applicationId);
    const res = await apiRequest<{ events: ApplicationEvent[] }>(`/job-applications/${applicationId}/events`);
    if (res.ok && res.data?.events) {
      setEvents(res.data.events);
    } else {
      setEvents([]);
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
            Read-only matching from reviewed partner feeds (`job_vacancies`) and applicant-owned submission records.
          </p>
        </div>
        <button type="button" className="btn-primary-gold" onClick={() => onNavigate("job-agent")}>
          Configure Match Filters
        </button>
      </header>

      <div className="dev-status-banner">
        <strong>Stage 5/10 Status:</strong> Matching ranks open, verified vacancies against your active Job Agent filter. Automated submission workers and external board ingestion adapters remain pending backend work, so no synthetic vacancies are displayed here.
      </div>

      {error && <div className="alert-error" role="alert">{error}</div>}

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
              <button type="button" className="btn-primary-blue" onClick={() => onNavigate("job-agent")}>
                Open Job Agent Rules
              </button>
            </div>
          )}

          {!matchNotice && matches.length === 0 && !loading && (
            <div className="empty-state">
              <p>No verified vacancies currently match your active preferences from approved sources.</p>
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
