import { FormEvent, useCallback, useEffect, useState } from "react";
import {
  apiRequest,
  formatDateTime,
  safeHttpUrl,
  type ApiSessionUser,
  type AppView
} from "./lib/api";
import AuthRequiredCard from "./components/AuthRequiredCard";
import BranchSyncConfig from "./components/BranchSyncConfig";

const CONSENT_VERSION = "advance-application-v1";

type ApplicantAutomationProps = {
  user?: ApiSessionUser | null;
  apiOnline?: boolean | null;
  onNavigate?: (view: AppView, authMode?: "login" | "register") => void;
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

type Application = {
  id: string;
  job_title: string;
  employer_name?: string | null;
  job_location?: string | null;
  job_url?: string | null;
  status: string;
  submission_mode: string;
  submitted_at?: string | null;
  updated_at: string;
};

type Permission = {
  id: string;
  consent_version: string;
  scope: {
    jobTitles?: string[];
    keywords?: string[];
    locations?: string[];
    workModes?: string[];
    employmentTypes?: string[];
    excludedEmployers?: string[];
    approvedSources?: string[];
    approvedProfileVersion?: string;
    minimumSalary?: number;
    salaryCurrency?: string;
  };
  max_applications_per_day: number;
  max_applications_per_week: number;
  status: "active" | "paused" | "revoked" | "expired";
  granted_at: string;
  expires_at?: string | null;
  paused_at?: string | null;
  revoked_at?: string | null;
};

function splitList(value: string) {
  return value.split(",").map(item => item.trim()).filter(Boolean);
}

export default function ApplicantAutomation({
  user = null,
  apiOnline = null,
  onNavigate
}: ApplicantAutomationProps) {
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const [applications, setApplications] = useState<Application[]>([]);
  const [matches, setMatches] = useState<JobMatch[]>([]);
  const [jobTitles, setJobTitles] = useState("");
  const [keywords, setKeywords] = useState("");
  const [locations, setLocations] = useState("");
  const [sources, setSources] = useState("partner-board");
  const [workModes, setWorkModes] = useState<string[]>(["remote", "hybrid", "on_site"]);
  const [employmentTypes, setEmploymentTypes] = useState("full-time");
  const [excludedEmployers, setExcludedEmployers] = useState("");
  const [profileVersion, setProfileVersion] = useState("profile-v1");
  const [minimumSalary, setMinimumSalary] = useState("");
  const [salaryCurrency, setSalaryCurrency] = useState("INR");
  const [dailyLimit, setDailyLimit] = useState(3);
  const [weeklyLimit, setWeeklyLimit] = useState(10);
  const [expiresAt, setExpiresAt] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string>("Configure your job preferences before enabling automatic applications.");

  const refresh = useCallback(async () => {
    const [permissionResult, applicationResult] = await Promise.all([
      apiRequest<{ permissions: Permission[] }>("/job-applications/automation-permissions"),
      apiRequest<{ applications: Application[] }>("/job-applications")
    ]);
    if (!permissionResult.ok) {
      throw new Error(permissionResult.error ?? "Could not load automation permissions.");
    }
    if (!applicationResult.ok) {
      throw new Error(applicationResult.error ?? "Could not load application history.");
    }
    const nextPermissions = permissionResult.data?.permissions ?? [];
    setPermissions(nextPermissions);
    setApplications(applicationResult.data?.applications ?? []);
    if (nextPermissions.some(permission => permission.status === "active")) {
      const matchResult = await apiRequest<{ matches: JobMatch[] }>("/job-applications/matches");
      if (matchResult.ok) setMatches(matchResult.data?.matches ?? []);
      else setMatches([]);
    } else {
      setMatches([]);
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    setError(null);
    refresh().catch(err => setError(err instanceof Error ? err.message : "Could not load permissions."));
  }, [user, refresh]);

  if (!user && onNavigate) {
    return (
      <AuthRequiredCard
        areaTitle="Applicant Job Application Agent"
        description="Sign in to set advance job-application permissions, daily/weekly caps, excluded employers, and one-click pause or revoke controls."
        apiOnline={apiOnline}
        onNavigate={onNavigate}
      />
    );
  }

  async function grantPermission(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (!consent) {
      setError("Please read and confirm the advance-permission statement before continuing.");
      return;
    }
    const titles = splitList(jobTitles);
    const places = splitList(locations);
    const sourceList = splitList(sources);
    if (!titles.length || !places.length || !sourceList.length || !profileVersion.trim()) {
      setError("Add at least one job title, location, approved source and profile version.");
      return;
    }
    if (workModes.length === 0) {
      setError("Select at least one work mode: remote, hybrid or on-site.");
      return;
    }
    if (dailyLimit > weeklyLimit) {
      setError("Your daily application limit cannot exceed your weekly limit.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const scope: Permission["scope"] = {
        jobTitles: titles,
        keywords: splitList(keywords),
        locations: places,
        workModes: workModes as Array<"remote" | "hybrid" | "on_site">,
        employmentTypes: splitList(employmentTypes),
        excludedEmployers: splitList(excludedEmployers),
        approvedSources: sourceList,
        approvedProfileVersion: profileVersion.trim()
      };
      if (minimumSalary.trim()) {
        const salary = Number(minimumSalary);
        if (!Number.isFinite(salary) || salary < 0) throw new Error("Enter a valid minimum salary.");
        scope.minimumSalary = salary;
        scope.salaryCurrency = salaryCurrency;
      }
      const payload = {
        consentVersion: CONSENT_VERSION,
        consentConfirmed: true,
        scope,
        maxApplicationsPerDay: dailyLimit,
        maxApplicationsPerWeek: weeklyLimit,
        ...(expiresAt ? { expiresAt: new Date(expiresAt).toISOString() } : {})
      };
      const res = await apiRequest("/job-applications/automation-permissions", { body: payload });
      if (!res.ok) throw new Error(res.error ?? "Could not enable automation.");
      setConsent(false);
      await refresh();
      setMessage("Advance permission saved. Automatic submissions are not active yet; the job-matching and submission services are still being developed.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save permission.");
    } finally {
      setBusy(false);
    }
  }

  async function changePermission(id: string, action: "pause" | "revoke") {
    setBusy(true);
    setError(null);
    setMessage("");
    try {
      const res = await apiRequest(`/job-applications/automation-permissions/${id}/${action}`, { body: {} });
      if (!res.ok) throw new Error(res.error ?? `Could not ${action} permission.`);
      await refresh();
      setMessage(
        action === "pause"
          ? "Permission paused. Future automation must not proceed under this permission."
          : "Permission revoked. Future automation must stop under this permission."
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Permission update failed.");
    } finally {
      setBusy(false);
    }
  }

  function toggleMode(mode: string) {
    setWorkModes(current =>
      current.includes(mode) ? current.filter(item => item !== mode) : [...current, mode]
    );
  }

  const hasActivePermission = permissions.some(item => item.status === "active");

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-gold">Applicant-Controlled Automation</p>
          <h1>Applicant Job Application Agent</h1>
          <p className="view-subtitle">
            Give FutureChange AI explicit advance permission within hard daily/weekly caps, approved sources, and excluded employers. Pause or revoke at any moment.
          </p>
        </div>
        {onNavigate && (
          <button type="button" className="btn-secondary-sm" onClick={() => onNavigate("job-discovery")}>
            Open Job Discovery
          </button>
        )}
      </header>

      <div className="dev-status-banner">
        <strong>Development Preview Notice:</strong> This screen records and enforces your PostgreSQL `applicant_automation_permissions` authorization contract. Automated external job submissions and employer-status webhook syncing remain pending backend worker implementation.
      </div>

      {error && <div className="alert-error" role="alert">{error}</div>}
      {message && <div className="alert-success" role="status">{message}</div>}

      <div className="two-col-layout">
        <section className="panel-card">
          <h2>Your Automation Permissions ({permissions.length})</h2>
          {permissions.length === 0 ? (
            <div className="empty-state">
              <p>No automation permission has been created yet.</p>
            </div>
          ) : (
            <div className="workspace-list">
              {permissions.map(permission => (
                <article className="list-row-vertical" key={permission.id}>
                  <div className="section-title-row">
                    <strong>{permission.scope.jobTitles?.join(", ") || "Job preferences"}</strong>
                    <span className={`status-label status-${permission.status}`}>
                      {permission.status.replace("_", " ")}
                    </span>
                  </div>
                  <div className="meta-inline">
                    <span>{permission.scope.locations?.join(", ") || "No location"}</span>
                    <span aria-hidden="true">·</span>
                    <span className="mono-num">{permission.max_applications_per_day}/day</span>
                    <span aria-hidden="true">·</span>
                    <span className="mono-num">{permission.max_applications_per_week}/week</span>
                  </div>
                  <div className="meta-inline">
                    <span>Sources: {permission.scope.approvedSources?.join(", ") || "—"}</span>
                    <span aria-hidden="true">·</span>
                    <span>Profile: {permission.scope.approvedProfileVersion || "—"}</span>
                    <span aria-hidden="true">·</span>
                    <span className="mono-num">Granted {formatDateTime(permission.granted_at)}</span>
                  </div>
                  {permission.status === "active" && (
                    <div className="action-row">
                      <button
                        type="button"
                        className="btn-secondary-sm"
                        disabled={busy}
                        onClick={() => changePermission(permission.id, "pause")}
                      >
                        Pause Automation
                      </button>
                      <button
                        type="button"
                        className="btn-danger-sm"
                        disabled={busy}
                        onClick={() => changePermission(permission.id, "revoke")}
                      >
                        Revoke Permission
                      </button>
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}

          {!hasActivePermission && (
            <>
              <hr className="hairline-divider" />
              <h3>Set Advance Application Rules</h3>
              <form className="form-stack" onSubmit={grantPermission}>
                <div className="field-group">
                  <label htmlFor="agent-titles">Job titles (comma-separated)</label>
                  <input
                    id="agent-titles"
                    value={jobTitles}
                    onChange={e => setJobTitles(e.target.value)}
                    placeholder="HR Assistant, Recruitment Coordinator"
                    required
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="agent-keywords">Skills and keywords</label>
                  <input
                    id="agent-keywords"
                    value={keywords}
                    onChange={e => setKeywords(e.target.value)}
                    placeholder="recruitment, customer service, administration"
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="agent-locations">Preferred locations (comma-separated)</label>
                  <input
                    id="agent-locations"
                    value={locations}
                    onChange={e => setLocations(e.target.value)}
                    placeholder="Remote, Bengaluru, London"
                    required
                  />
                </div>
                <div className="field-group">
                  <label>Work modes</label>
                  <div className="choice-row">
                    {(["remote", "hybrid", "on_site"] as const).map(mode => (
                      <label className="check-choice" key={mode}>
                        <input
                          type="checkbox"
                          checked={workModes.includes(mode)}
                          onChange={() => toggleMode(mode)}
                        />
                        <span>{mode.replace("_", " ")}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="agent-types">Employment types</label>
                    <input
                      id="agent-types"
                      value={employmentTypes}
                      onChange={e => setEmploymentTypes(e.target.value)}
                      placeholder="full-time, contract"
                    />
                  </div>
                  <div className="field-group">
                    <label htmlFor="agent-excluded">Excluded employers</label>
                    <input
                      id="agent-excluded"
                      value={excludedEmployers}
                      onChange={e => setExcludedEmployers(e.target.value)}
                      placeholder="Optional"
                    />
                  </div>
                </div>
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="agent-sources">Approved job sources</label>
                    <input
                      id="agent-sources"
                      value={sources}
                      onChange={e => setSources(e.target.value)}
                      placeholder="partner-board"
                      required
                    />
                  </div>
                  <div className="field-group">
                    <label htmlFor="agent-profile">Approved profile version</label>
                    <input
                      id="agent-profile"
                      value={profileVersion}
                      onChange={e => setProfileVersion(e.target.value)}
                      placeholder="profile-v1"
                      required
                    />
                  </div>
                </div>
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="agent-min-sal">Minimum salary (optional)</label>
                    <input
                      id="agent-min-sal"
                      type="number"
                      min="0"
                      value={minimumSalary}
                      onChange={e => setMinimumSalary(e.target.value)}
                      placeholder="No minimum"
                    />
                  </div>
                  <div className="field-group">
                    <label htmlFor="agent-currency">Currency</label>
                    <select
                      id="agent-currency"
                      value={salaryCurrency}
                      onChange={e => setSalaryCurrency(e.target.value)}
                    >
                      <option value="INR">INR</option>
                      <option value="USD">USD</option>
                      <option value="GBP">GBP</option>
                      <option value="CAD">CAD</option>
                      <option value="AUD">AUD</option>
                    </select>
                  </div>
                </div>
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="agent-daily">Max applications per day</label>
                    <input
                      id="agent-daily"
                      type="number"
                      min="1"
                      max="100"
                      value={dailyLimit}
                      onChange={e => setDailyLimit(Number(e.target.value))}
                    />
                  </div>
                  <div className="field-group">
                    <label htmlFor="agent-weekly">Max applications per week</label>
                    <input
                      id="agent-weekly"
                      type="number"
                      min="1"
                      max="500"
                      value={weeklyLimit}
                      onChange={e => setWeeklyLimit(Number(e.target.value))}
                    />
                  </div>
                </div>
                <div className="field-group">
                  <label htmlFor="agent-expiry">Permission expiry (optional)</label>
                  <input
                    id="agent-expiry"
                    type="datetime-local"
                    value={expiresAt}
                    onChange={e => setExpiresAt(e.target.value)}
                  />
                </div>
                <label className="consent-box">
                  <input
                    type="checkbox"
                    checked={consent}
                    onChange={e => setConsent(e.target.checked)}
                  />
                  <span>
                    I authorize FutureChange AI to submit matching job applications automatically within the filters, approved sources, profile version and application limits shown above. I understand I can pause or revoke this permission, and that unknown answers must never be guessed.
                  </span>
                </label>
                <button type="submit" className="btn-primary-gold" disabled={busy || !consent}>
                  {busy ? "Saving permission..." : "Grant Advance Permission"}
                </button>
              </form>
            </>
          )}
        </section>

        <section className="panel-card">
          <h2>Eligible Vacancy Matches ({matches.length})</h2>
          {matches.length === 0 ? (
            <div className="empty-state">
              <p>No matching vacancies are currently available from your approved, verified sources.</p>
            </div>
          ) : (
            <div className="workspace-list">
              {matches.map(match => {
                const safeVacancyUrl = safeHttpUrl(match.vacancy.job_url);
                return (
                  <article className="list-row-vertical" key={match.vacancy.id}>
                    <div className="section-title-row">
                      <strong>{match.vacancy.title}</strong>
                      <span className="mono-num status-text-active">{match.matchScore}% match</span>
                    </div>
                    <div className="meta-inline">
                      <span>{match.vacancy.employer_name}</span>
                      <span aria-hidden="true">·</span>
                      <span>{match.vacancy.location || match.vacancy.work_mode.replace("_", " ")}</span>
                      <span aria-hidden="true">·</span>
                      <span>{match.vacancy.employment_type}</span>
                    </div>
                    <ul className="plain-list compact">
                      {match.matchReasons.map(reason => <li key={reason}>{reason}</li>)}
                    </ul>
                    <div className="meta-inline">
                      <span>Source: {match.vacancy.source_key}</span>
                      {safeVacancyUrl && (
                        <>
                          <span aria-hidden="true">·</span>
                          <a href={safeVacancyUrl} target="_blank" rel="noopener noreferrer" className="inline-link">
                            Review Vacancy
                          </a>
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          <hr className="hairline-divider" />

          <h2>Recorded Applications ({applications.length})</h2>
          {applications.length === 0 ? (
            <div className="empty-state">
              <p>No applications have been recorded yet.</p>
            </div>
          ) : (
            <div className="workspace-list">
              {applications.map(application => {
                const safeJobUrl = safeHttpUrl(application.job_url);
                return (
                  <article className="list-row-vertical" key={application.id}>
                    <div className="section-title-row">
                      <strong>{application.job_title}</strong>
                      <span className="status-label">{application.status.replace(/_/g, " ")}</span>
                    </div>
                    <div className="meta-inline">
                      <span>{application.employer_name || "Employer not listed"}</span>
                      <span aria-hidden="true">·</span>
                      <span>{application.job_location || "Location not listed"}</span>
                      <span aria-hidden="true">·</span>
                      <span>{application.submission_mode === "advance_permission" ? "Advance permission" : "Manual"}</span>
                    </div>
                    <div className="meta-inline">
                      <span className="mono-num">Updated {formatDateTime(application.updated_at)}</span>
                      {safeJobUrl && (
                        <>
                          <span aria-hidden="true">·</span>
                          <a href={safeJobUrl} target="_blank" rel="noopener noreferrer" className="inline-link">
                            View Job Posting
                          </a>
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>

      <BranchSyncConfig apiOnline={apiOnline} />
    </div>
  );
}
