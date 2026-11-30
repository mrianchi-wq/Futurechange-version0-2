import { useEffect, useState } from "react";
import {
  apiRequest,
  formatDateTime,
  type ApiDataGrant,
  type ApiPrivateResource,
  type ApiSessionUser,
  type ApiWorkspace,
  type AppView
} from "../lib/api";
import AuthRequiredCard from "./AuthRequiredCard";

type IndividualDashboardViewProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onNavigate: (view: AppView) => void;
};

type SimplePermission = {
  id: string;
  status: string;
  max_applications_per_day: number;
  max_applications_per_week: number;
  granted_at: string;
};

type SimpleApplication = {
  id: string;
  job_title: string;
  employer_name: string | null;
  status: string;
  updated_at: string;
};

export default function IndividualDashboardView({
  user,
  apiOnline,
  onNavigate
}: IndividualDashboardViewProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<ApiWorkspace[]>([]);
  const [resources, setResources] = useState<ApiPrivateResource[]>([]);
  const [grants, setGrants] = useState<ApiDataGrant[]>([]);
  const [permissions, setPermissions] = useState<SimplePermission[]>([]);
  const [applications, setApplications] = useState<SimpleApplication[]>([]);

  useEffect(() => {
    if (!user) return;
    let active = true;
    setLoading(true);
    setError(null);
    Promise.all([
      apiRequest<{ workspaces: ApiWorkspace[] }>("/workspaces"),
      apiRequest<{ resources: ApiPrivateResource[] }>("/private-resources"),
      apiRequest<{ grants: ApiDataGrant[] }>("/data-access-grants"),
      apiRequest<{ permissions: SimplePermission[] }>("/job-applications/automation-permissions"),
      apiRequest<{ applications: SimpleApplication[] }>("/job-applications")
    ])
      .then(([wsRes, resRes, grantRes, permRes, appRes]) => {
        if (!active) return;
        const firstErr = [wsRes, resRes, grantRes, permRes, appRes].find(r => !r.ok);
        if (firstErr) setError(firstErr.error);
        if (wsRes.ok && wsRes.data?.workspaces) setWorkspaces(wsRes.data.workspaces);
        if (resRes.ok && resRes.data?.resources) setResources(resRes.data.resources);
        if (grantRes.ok && grantRes.data?.grants) setGrants(grantRes.data.grants);
        if (permRes.ok && permRes.data?.permissions) setPermissions(permRes.data.permissions);
        if (appRes.ok && appRes.data?.applications) setApplications(appRes.data.applications);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [user]);

  if (!user) {
    return (
      <AuthRequiredCard
        areaTitle="Individual Career Dashboard"
        description="Sign in to inspect your personal workspace, career documents, active organization grants, and job-application agent status."
        apiOnline={apiOnline}
        onNavigate={onNavigate}
      />
    );
  }

  const activeGrantsCount = grants.filter(
    g => !g.revoked_at && (!g.expires_at || Date.parse(g.expires_at) > Date.now())
  ).length;
  const activeAutomation = permissions.find(p => p.status === "active");
  const personalWorkspace = workspaces.find(w => w.workspace_type === "personal");

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-gold">Personal Career Workspace</p>
          <h1>Welcome, {user.displayName || user.email}</h1>
          <p className="view-subtitle">
            {personalWorkspace
              ? `${personalWorkspace.name} · Strictly owned by your account`
              : "Manage your resumes, consent grants, job discovery, and advance automation rules."}
          </p>
        </div>
        <button type="button" className="btn-primary-blue" onClick={() => onNavigate("resume-builder")}>
          Open Resume Builder
        </button>
      </header>

      {error && <div className="alert-error" role="alert">{error}</div>}

      <section className="kpi-grid" aria-label="Career metrics">
        <div className="kpi-cell">
          <span className="kpi-label">Owned Private Documents</span>
          <strong className="kpi-value mono-num">{loading ? "—" : resources.length}</strong>
          <span className="kpi-note">Resumes, profiles, cover letters</span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-label">Active Data Grants</span>
          <strong className="kpi-value mono-num">{loading ? "—" : activeGrantsCount}</strong>
          <span className="kpi-note">Explicit purpose-bound shares</span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-label">Job Agent Status</span>
          <strong className="kpi-value">{loading ? "—" : activeAutomation ? "Active Scope" : "Inactive"}</strong>
          <span className="kpi-note">
            {activeAutomation
              ? `${activeAutomation.max_applications_per_day}/day · ${activeAutomation.max_applications_per_week}/week`
              : "No active advance consent"}
          </span>
        </div>
        <div className="kpi-cell">
          <span className="kpi-label">Recorded Applications</span>
          <strong className="kpi-value mono-num">{loading ? "—" : applications.length}</strong>
          <span className="kpi-note">Verified account records</span>
        </div>
      </section>

      <div className="two-col-layout">
        <section className="panel-card">
          <div className="section-title-row">
            <h2>Recent Private Career Artifacts</h2>
            <button type="button" className="btn-secondary-sm" onClick={() => onNavigate("resume-builder")}>
              Manage Vault
            </button>
          </div>
          {loading ? (
            <div className="skeleton-list" aria-busy="true">
              <div className="skeleton-row" />
              <div className="skeleton-row" />
            </div>
          ) : resources.length === 0 ? (
            <div className="empty-state">
              <p>No private career profiles or resumes saved yet.</p>
              <button type="button" className="btn-primary-blue" onClick={() => onNavigate("resume-builder")}>
                Create First Resume Record
              </button>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Title</th>
                    <th>Type</th>
                    <th>Created</th>
                  </tr>
                </thead>
                <tbody>
                  {resources.slice(0, 5).map(item => (
                    <tr key={item.id}>
                      <td>{item.title}</td>
                      <td>{item.resource_type.replace(/_/g, " ")}</td>
                      <td className="mono-num">{formatDateTime(item.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="panel-card">
          <div className="section-title-row">
            <h2>Career Workflow Navigation</h2>
          </div>
          <div className="workflow-links">
            <div className="list-row">
              <div>
                <strong>AI Resume Builder &amp; Profile</strong>
                <div className="meta-inline"><span>Create structured resumes &amp; career profiles</span></div>
              </div>
              <button type="button" className="btn-secondary-sm" onClick={() => onNavigate("resume-builder")}>
                Open
              </button>
            </div>
            <div className="list-row">
              <div>
                <strong>Job Discovery &amp; Matches</strong>
                <div className="meta-inline"><span>Read-only matching from approved sources</span></div>
              </div>
              <button type="button" className="btn-secondary-sm" onClick={() => onNavigate("job-discovery")}>
                Open
              </button>
            </div>
            <div className="list-row">
              <div>
                <strong>Applicant Job Agent</strong>
                <div className="meta-inline"><span>Versioned consent, caps &amp; pause/revoke controls</span></div>
              </div>
              <button type="button" className="btn-secondary-sm" onClick={() => onNavigate("job-agent")}>
                Open
              </button>
            </div>
            <div className="list-row">
              <div>
                <strong>Organization Access Grants</strong>
                <div className="meta-inline"><span>Control which agency or business sees each item</span></div>
              </div>
              <button type="button" className="btn-secondary-sm" onClick={() => onNavigate("workspaces")}>
                Open
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
