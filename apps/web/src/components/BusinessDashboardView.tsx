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

type BusinessDashboardViewProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onNavigate: (view: AppView) => void;
};

export default function BusinessDashboardView({ user, apiOnline, onNavigate }: BusinessDashboardViewProps) {
  const [businessWorkspaces, setBusinessWorkspaces] = useState<ApiWorkspace[]>([]);
  const [selectedOrgId, setSelectedOrgId] = useState("");
  const [newBusinessName, setNewBusinessName] = useState("");
  const [newBusinessType, setNewBusinessType] = useState<"business" | "enterprise">("business");
  const [resourceIdInput, setResourceIdInput] = useState("");
  const [purposeInput, setPurposeInput] = useState("");
  const [grantedResource, setGrantedResource] = useState<ApiPrivateResource | null>(null);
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
    const businesses = (res.data?.workspaces ?? []).filter(
      w => w.workspace_type === "business" || w.workspace_type === "enterprise"
    );
    setBusinessWorkspaces(businesses);
    if (businesses[0]?.organization_id) {
      setSelectedOrgId(current => current || businesses[0].organization_id || "");
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    loadWorkspaces();
  }, [user, loadWorkspaces]);

  if (!user) {
    return (
      <AuthRequiredCard
        areaTitle="Business Dashboard & Vacancy Management"
        description="Sign in to manage employer workspaces, hiring teams, and consent-approved applicant records."
        apiOnline={apiOnline}
        onNavigate={onNavigate}
      />
    );
  }

  async function createBusiness(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest("/organizations", {
        body: { name: newBusinessName.trim(), organizationType: newBusinessType }
      });
      if (!res.ok) {
        setError(res.error ?? "Could not create business workspace.");
        return;
      }
      setNewBusinessName("");
      setNotice("Business organization and owner workspace created.");
      await loadWorkspaces();
    } finally {
      setBusy(false);
    }
  }

  async function inspectGrantedApplicantDoc(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedOrgId) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setGrantedResource(null);
    try {
      const res = await apiRequest<{ resource: ApiPrivateResource }>(
        `/private-resources/${encodeURIComponent(resourceIdInput.trim())}?organizationId=${encodeURIComponent(selectedOrgId)}&purpose=${encodeURIComponent(purposeInput.trim())}`
      );
      if (!res.ok || !res.data?.resource) {
        setError(res.error ?? "Access denied or grant expired/revoked.");
        return;
      }
      setGrantedResource(res.data.resource);
      setNotice("Applicant record retrieved under verified organization grant.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-blue">Employer Hiring Operations</p>
          <h1>Business &amp; Vacancy Dashboard</h1>
          <p className="view-subtitle">
            Manage employer organizations, hiring team access, and consent-approved applicant submissions.
          </p>
        </div>
        <button type="button" className="btn-primary-gold" onClick={() => onNavigate("workspaces")}>
          Manage Hiring Team
        </button>
      </header>

      <div className="dev-status-banner">
        <strong>Stage 6 Development Status:</strong> Employer workspace provisioning, team membership governance, and applicant consent verification are live. Employer vacancy publishing (`POST /vacancies`), hiring stage boards, and interview scheduling workflows remain pending Stage 6 backend services.
      </div>

      {error && <div className="alert-error" role="alert">{error}</div>}
      {notice && <div className="alert-success" role="status">{notice}</div>}

      <div className="two-col-layout">
        <section className="panel-card">
          <h2>Your Business &amp; Enterprise Workspaces ({businessWorkspaces.length})</h2>
          {loading ? (
            <div className="skeleton-list"><div className="skeleton-row" /></div>
          ) : businessWorkspaces.length === 0 ? (
            <p className="muted-text">No business or enterprise workspace associated with this account yet.</p>
          ) : (
            <div className="workspace-list">
              {businessWorkspaces.map(ws => (
                <div className="list-row" key={ws.id}>
                  <div>
                    <strong>{ws.name}</strong>
                    <div className="meta-inline">
                      <span>{ws.workspace_type}</span>
                      <span aria-hidden="true">·</span>
                      <span>Role: {ws.membership_role ?? "member"}</span>
                    </div>
                  </div>
                  <button type="button" className="btn-secondary-sm" onClick={() => onNavigate("workspaces")}>
                    Manage Access
                  </button>
                </div>
              ))}
            </div>
          )}

          <hr className="hairline-divider" />

          <h3>Register Employer Workspace</h3>
          <form className="form-stack" onSubmit={createBusiness}>
            <div className="field-group">
              <label htmlFor="biz-name">Company / business name</label>
              <input
                id="biz-name"
                type="text"
                required
                minLength={2}
                maxLength={120}
                value={newBusinessName}
                onChange={e => setNewBusinessName(e.target.value)}
                placeholder="Meridian Systems Ltd"
              />
            </div>
            <div className="field-group">
              <label htmlFor="biz-type">Tier</label>
              <select
                id="biz-type"
                value={newBusinessType}
                onChange={e => setNewBusinessType(e.target.value as "business" | "enterprise")}
              >
                <option value="business">Business</option>
                <option value="enterprise">Enterprise</option>
              </select>
            </div>
            <button type="submit" className="btn-primary-blue" disabled={busy}>
              {busy ? "Provisioning..." : "Create Employer Workspace"}
            </button>
          </form>
        </section>

        <section className="panel-card">
          <h2>Review Consent-Approved Applicant Record</h2>
          <form className="form-stack" onSubmit={inspectGrantedApplicantDoc}>
            <div className="field-group">
              <label htmlFor="biz-org-select">Employer Organization</label>
              <select
                id="biz-org-select"
                value={selectedOrgId}
                onChange={e => setSelectedOrgId(e.target.value)}
                required
              >
                <option value="">Select employer organization</option>
                {businessWorkspaces.map(ws => ws.organization_id && (
                  <option key={ws.id} value={ws.organization_id}>
                    {ws.organization_name || ws.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field-group">
              <label htmlFor="biz-res-id">Applicant Resource UUID</label>
              <input
                id="biz-res-id"
                type="text"
                required
                value={resourceIdInput}
                onChange={e => setResourceIdInput(e.target.value)}
              />
            </div>
            <div className="field-group">
              <label htmlFor="biz-purpose">Granted Application Purpose</label>
              <input
                id="biz-purpose"
                type="text"
                required
                minLength={5}
                value={purposeInput}
                onChange={e => setPurposeInput(e.target.value)}
              />
            </div>
            <button type="submit" className="btn-primary-gold" disabled={busy || !selectedOrgId}>
              Verify Grant &amp; View Record
            </button>
          </form>

          {grantedResource && (
            <article className="resume-preview-sheet top-gap">
              <div className="meta-inline">
                <span>{grantedResource.resource_type.replace(/_/g, " ")}</span>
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
