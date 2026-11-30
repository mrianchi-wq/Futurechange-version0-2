import { useCallback, useEffect, useState } from "react";
import {
  apiRequest,
  formatDateTime,
  type ApiActivityEvent,
  type ApiSessionUser,
  type AppView
} from "../lib/api";
import AuthRequiredCard from "./AuthRequiredCard";

type NotificationsActivityViewProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onNavigate: (view: AppView) => void;
};

type ApplicationSummary = {
  id: string;
  job_title: string;
  employer_name: string | null;
  status: string;
  updated_at: string;
};

type ApplicationEvent = {
  id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  occurred_at: string;
};

export default function NotificationsActivityView({
  user,
  apiOnline,
  onNavigate
}: NotificationsActivityViewProps) {
  const [events, setEvents] = useState<ApiActivityEvent[]>([]);
  const [applications, setApplications] = useState<ApplicationSummary[]>([]);
  const [selectedAppId, setSelectedAppId] = useState<string>("");
  const [appEvents, setAppEvents] = useState<ApplicationEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [actRes, appRes] = await Promise.all([
      apiRequest<{ events: ApiActivityEvent[] }>("/activity-history"),
      apiRequest<{ applications: ApplicationSummary[] }>("/job-applications")
    ]);
    setLoading(false);

    if (!actRes.ok) {
      setError(actRes.error);
    } else {
      setEvents(actRes.data?.events ?? []);
    }

    if (appRes.ok) {
      const nextApps = appRes.data?.applications ?? [];
      setApplications(nextApps);
      if (nextApps[0] && !selectedAppId) {
        setSelectedAppId(nextApps[0].id);
        const evRes = await apiRequest<{ events: ApplicationEvent[] }>(`/job-applications/${nextApps[0].id}/events`);
        if (evRes.ok) setAppEvents(evRes.data?.events ?? []);
      }
    }
  }, [selectedAppId]);

  useEffect(() => {
    if (!user) return;
    loadHistory();
  }, [user, loadHistory]);

  if (!user) {
    return (
      <AuthRequiredCard
        areaTitle="Notifications & Activity History"
        description="Sign in to view your account audit trail and job application status history."
        apiOnline={apiOnline}
        onNavigate={onNavigate}
      />
    );
  }

  async function selectApplication(applicationId: string) {
    setSelectedAppId(applicationId);
    if (!applicationId) {
      setAppEvents([]);
      return;
    }
    const res = await apiRequest<{ events: ApplicationEvent[] }>(`/job-applications/${applicationId}/events`);
    if (res.ok) {
      setAppEvents(res.data?.events ?? []);
    } else {
      setAppEvents([]);
    }
  }

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-blue">Auditability &amp; Status Feed</p>
          <h1>Notifications &amp; Activity History</h1>
          <p className="view-subtitle">
            Personal security and workspace actions from PostgreSQL `audit_events` plus applicant status logs.
          </p>
        </div>
        <button type="button" className="btn-secondary-sm" onClick={loadHistory} disabled={loading}>
          Refresh Feed
        </button>
      </header>

      <div className="dev-status-banner">
        <strong>Stage 9 Delivery Status:</strong> Your real-time account audit history and job-application event logs are loaded below from `GET /activity-history`. Automated email alerts, mobile push notifications, and employer webhook sync are pending Stage 9 backend implementation.
      </div>

      {error && <div className="alert-error" role="alert">{error}</div>}

      <div className="two-col-layout">
        <section className="panel-card">
          <h2>Account &amp; Workspace Activity ({events.length})</h2>
          {loading ? (
            <div className="skeleton-list">
              <div className="skeleton-row" />
              <div className="skeleton-row" />
            </div>
          ) : events.length === 0 ? (
            <div className="empty-state">
              <p>No personal activity events recorded yet.</p>
            </div>
          ) : (
            <div className="workspace-list">
              {events.map(ev => (
                <div className="list-row" key={ev.id}>
                  <div>
                    <strong>{ev.action.replace(/\./g, " · ")}</strong>
                    <div className="meta-inline">
                      <span>{ev.target_type || "account"}</span>
                      <span aria-hidden="true">·</span>
                      <span>Outcome: {ev.outcome}</span>
                    </div>
                  </div>
                  <span className="mono-num muted-text">{formatDateTime(ev.created_at)}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="panel-card">
          <h2>Application Lifecycle Events</h2>
          {applications.length === 0 ? (
            <div className="empty-state">
              <p>No job applications exist on your account yet. Events will appear here once submissions are tracked.</p>
            </div>
          ) : (
            <>
              <div className="field-group">
                <label htmlFor="activity-app-select">Inspect application</label>
                <select
                  id="activity-app-select"
                  value={selectedAppId}
                  onChange={e => selectApplication(e.target.value)}
                >
                  {applications.map(app => (
                    <option key={app.id} value={app.id}>
                      {app.job_title} ({app.status.replace(/_/g, " ")})
                    </option>
                  ))}
                </select>
              </div>
              <div className="workspace-list top-gap">
                {appEvents.length === 0 ? (
                  <p className="muted-text">No lifecycle transitions logged for this application.</p>
                ) : (
                  appEvents.map(ev => (
                    <div className="list-row" key={ev.id}>
                      <div>
                        <strong>{ev.event_type.replace(/_/g, " ")}</strong>
                        <div className="meta-inline">
                          <span>{ev.from_status ?? "start"} → {ev.to_status ?? "recorded"}</span>
                        </div>
                      </div>
                      <span className="mono-num muted-text">{formatDateTime(ev.occurred_at)}</span>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
