import { FormEvent, useCallback, useEffect, useState } from "react";
import {
  apiRequest,
  formatDateTime,
  type ApiPrivateResource,
  type ApiSessionUser,
  type ApiWorkspace,
  type AppView
} from "../lib/api";
import AuthRequiredCard from "./AuthRequiredCard";

type AgencyDashboardViewProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onNavigate: (view: AppView) => void;
};

export default function AgencyDashboardView({ user, apiOnline, onNavigate }: AgencyDashboardViewProps) {
  const [agencyWorkspaces, setAgencyWorkspaces] = useState<ApiWorkspace[]>([]);
  const [selectedOrgId, setSelectedOrgId] = useState("");
  const [newAgencyName, setNewAgencyName] = useState("");
  const [resourceIdInput, setResourceIdInput] = useState("");
  const [purposeInput, setPurposeInput] = useState("");
  const [grantedResource, setGrantedResource] = useState<ApiPrivateResource | null>(null);
  const [grantIdUsed, setGrantIdUsed] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadWorkspaces = useCallback(async () => {
    setLoading(true);
    const res = await apiRequest<{ workspaces: ApiWorkspace[] }>("/workspaces");
    setLoading(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    const agencies = (res.data?.workspaces ?? []).filter(w => w.workspace_type === "agency");
    setAgencyWorkspaces(agencies);
    if (agencies[0]?.organization_id) {
      setSelectedOrgId(current => current || agencies[0].organization_id || "");
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    loadWorkspaces();
  }, [user, loadWorkspaces]);

  if (!user) {
    return (
      <AuthRequiredCard
        areaTitle="Agency Dashboard & Recruitment"
        description="Sign in to access your agency workspaces, invite recruiters, and review candidate documents under explicit grants."
        apiOnline={apiOnline}
        onNavigate={onNavigate}
      />
    );
  }

  async function createAgency(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest("/organizations", {
        body: { name: newAgencyName.trim(), organizationType: "agency" }
      });
      if (!res.ok) {
        setError(res.error ?? "Could not create agency organization.");
        return;
      }
      setNewAgencyName("");
      setNotice("Agency organization and owner workspace created.");
      await loadWorkspaces();
    } finally {
      setBusy(false);
    }
  }

  async function accessGrantedCandidateResource(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedOrgId) {
      setError("Select or create an agency organization first.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    setGrantedResource(null);
    setGrantIdUsed(null);
    try {
      const res = await apiRequest<{ accessMode: string; grantId?: string; resource: ApiPrivateResource }>(
        `/private-resources/${encodeURIComponent(resourceIdInput.trim())}?organizationId=${encodeURIComponent(selectedOrgId)}&purpose=${encodeURIComponent(purposeInput.trim())}`
      );
      if (!res.ok || !res.data?.resource) {
        setError(res.error ?? "Access denied: no active, purpose-matching data access grant found.");
        return;
      }
      setGrantedResource(res.data.resource);
      setGrantIdUsed(res.data.grantId ?? null);
      setNotice("Access authorized via active individual data-access grant and recorded in audit history.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-blue">Recruitment Agency Operations</p>
          <h1>Agency Dashboard</h1>
          <p className="view-subtitle">
            Strict cross-agency isolation with zero automatic access to individual private resumes unless explicitly granted.
          </p>
        </div>
        <button type="button" className="btn-primary-gold" onClick={() => onNavigate("workspaces")}>
          Manage Recruiter Team
        </button>
      </header>

      <div className="dev-status-banner">
        <strong>Stage 6 Development Status:</strong> Agency workspace creation, team invitations, and consent-verified document access are connected to PostgreSQL + RLS. Agency client CRM accounts, candidate shortlist stages, and billing modules are pending Stage 6/7 backend implementation.
      </div>

      {error && <div className="alert-error" role="alert">{error}</div>}
      {notice && <div className="alert-success" role="status">{notice}</div>}

      <div className="two-col-layout">
        <section className="panel-card">
          <h2>Your Agency Workspaces ({agencyWorkspaces.length})</h2>
          {loading ? (
            <div className="skeleton-list"><div className="skeleton-row" /></div>
          ) : agencyWorkspaces.length === 0 ? (
            <p className="muted-text">You do not belong to an agency workspace yet. Create one below or accept an invitation.</p>
          ) : (
            <div className="workspace-list">
              {agencyWorkspaces.map(ws => (
                <div className="list-row" key={ws.id}>
                  <div>
                    <strong>{ws.name}</strong>
                    <div className="meta-inline">
                      <span>Role: {ws.membership_role ?? "member"}</span>
                      <span aria-hidden="true">·</span>
                      <span className="mono-id">Org {ws.organization_id}</span>
                    </div>
                  </div>
                  <button type="button" className="btn-secondary-sm" onClick={() => onNavigate("workspaces")}>
                    Team &amp; Invites
                  </button>
                </div>
              ))}
            </div>
          )}

          <hr className="hairline-divider" />

          <h3>Create New Recruitment Agency</h3>
          <form className="form-stack" onSubmit={createAgency}>
            <div className="field-group">
              <label htmlFor="agency-name">Agency name</label>
              <input
                id="agency-name"
                type="text"
                required
                minLength={2}
                maxLength={120}
                value={newAgencyName}
                onChange={e => setNewAgencyName(e.target.value)}
                placeholder="Apex Executive Search"
              />
            </div>
            <button type="submit" className="btn-primary-blue" disabled={busy}>
              {busy ? "Creating..." : "Create Agency Workspace"}
            </button>
          </form>
        </section>

        <section className="panel-card">
          <h2>Consent-Verified Candidate Document Access</h2>
          <p className="muted-text">
            Enter a candidate resource UUID and exact granted purpose. The API checks active membership and `data_access_grants` server-side.
          </p>
          <form className="form-stack" onSubmit={accessGrantedCandidateResource}>
            <div className="field-group">
              <label htmlFor="agency-org-select">Acting Agency Organization</label>
              <select
                id="agency-org-select"
                value={selectedOrgId}
                onChange={e => setSelectedOrgId(e.target.value)}
                required
              >
                <option value="">Select agency organization</option>
                {agencyWorkspaces.map(ws => ws.organization_id && (
                  <option key={ws.id} value={ws.organization_id}>
                    {ws.organization_name || ws.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field-group">
              <label htmlFor="agency-res-id">Shared Resource UUID</label>
              <input
                id="agency-res-id"
                type="text"
                required
                value={resourceIdInput}
                onChange={e => setResourceIdInput(e.target.value)}
                placeholder="70000000-0000-4000-8000-000000000001"
              />
            </div>
            <div className="field-group">
              <label htmlFor="agency-purpose">Exact Granted Purpose</label>
              <input
                id="agency-purpose"
                type="text"
                required
                minLength={5}
                maxLength={500}
                value={purposeInput}
                onChange={e => setPurposeInput(e.target.value)}
                placeholder="Consider me for the Senior Recruiter vacancy"
              />
            </div>
            <button type="submit" className="btn-primary-gold" disabled={busy || !selectedOrgId}>
              Request Authorized Document View
            </button>
          </form>

          {grantedResource && (
            <article className="resume-preview-sheet top-gap">
              <div className="meta-inline">
                <span>Authorized via grant {grantIdUsed}</span>
                <span aria-hidden="true">·</span>
                <span className="mono-num">{formatDateTime(grantedResource.created_at)}</span>
              </div>
              <h3>{grantedResource.title}</h3>
              <pre className="resume-summary-pre">{grantedResource.content_summary}</pre>
            </article>
          )}
        </section>
      </div>
    </div>
  );
}
