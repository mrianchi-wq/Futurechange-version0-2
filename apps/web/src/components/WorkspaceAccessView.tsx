import { FormEvent, useCallback, useEffect, useState } from "react";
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

type WorkspaceAccessViewProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onNavigate: (view: AppView) => void;
};

type WorkspaceMember = {
  user_id: string;
  email: string;
  display_name: string | null;
  role: "owner" | "admin" | "member" | "viewer";
  status: "active" | "suspended" | "revoked";
  created_at: string;
};

type WorkspaceInvitation = {
  id: string;
  invited_email: string;
  invited_role: "admin" | "member" | "viewer";
  created_at: string;
  expires_at: string;
  accepted_at: string | null;
  revoked_at: string | null;
  status: "pending" | "accepted" | "revoked" | "expired";
};

export default function WorkspaceAccessView({ user, apiOnline, onNavigate }: WorkspaceAccessViewProps) {
  const [workspaces, setWorkspaces] = useState<ApiWorkspace[]>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState("");
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [invitations, setInvitations] = useState<WorkspaceInvitation[]>([]);
  const [invitesAccessNote, setInvitesAccessNote] = useState<string | null>(null);

  const [resources, setResources] = useState<ApiPrivateResource[]>([]);
  const [grants, setGrants] = useState<ApiDataGrant[]>([]);

  // Create organization form
  const [orgName, setOrgName] = useState("");
  const [orgType, setOrgType] = useState<"agency" | "business" | "enterprise">("agency");

  // Invite teammate form
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"admin" | "member" | "viewer">("member");
  const [generatedInviteToken, setGeneratedInviteToken] = useState<string | null>(null);

  // Accept invitation form
  const [acceptToken, setAcceptToken] = useState("");

  // Create data grant form
  const [grantResourceId, setGrantResourceId] = useState("");
  const [grantOrgId, setGrantOrgId] = useState("");
  const [grantPurpose, setGrantPurpose] = useState("");
  const [grantExpiresAt, setGrantExpiresAt] = useState("");

  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const selectedWorkspace = workspaces.find(w => w.id === selectedWorkspaceId) ?? null;
  const canManageSelected =
    selectedWorkspace != null &&
    selectedWorkspace.workspace_type !== "personal" &&
    (selectedWorkspace.membership_role === "owner" || selectedWorkspace.membership_role === "admin");

  const loadWorkspaceDetails = useCallback(async (workspace: ApiWorkspace | null) => {
    if (!workspace || workspace.workspace_type === "personal") {
      setMembers([]);
      setInvitations([]);
      setInvitesAccessNote(null);
      return;
    }

    const memberRes = await apiRequest<{ members: WorkspaceMember[] }>(`/workspaces/${workspace.id}/members`);
    if (memberRes.ok) {
      setMembers(memberRes.data?.members ?? []);
    } else {
      setMembers([]);
    }

    if (workspace.membership_role === "owner" || workspace.membership_role === "admin") {
      const inviteRes = await apiRequest<{ invitations: WorkspaceInvitation[] }>(`/workspaces/${workspace.id}/invitations`);
      if (inviteRes.ok) {
        setInvitations(inviteRes.data?.invitations ?? []);
        setInvitesAccessNote(null);
      } else {
        setInvitations([]);
        setInvitesAccessNote(inviteRes.error);
      }
    } else {
      setInvitations([]);
      setInvitesAccessNote("Only workspace owners and admins can view or manage pending invitations.");
    }
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [wsRes, resRes, grantRes] = await Promise.all([
      apiRequest<{ workspaces: ApiWorkspace[] }>("/workspaces"),
      apiRequest<{ resources: ApiPrivateResource[] }>("/private-resources"),
      apiRequest<{ grants: ApiDataGrant[] }>("/data-access-grants")
    ]);
    setLoading(false);

    if (!wsRes.ok) {
      setError(wsRes.error);
      return;
    }

    const nextWorkspaces = wsRes.data?.workspaces ?? [];
    setWorkspaces(nextWorkspaces);
    if (resRes.ok) {
      const nextResources = resRes.data?.resources ?? [];
      setResources(nextResources);
      setGrantResourceId(curr => curr || nextResources[0]?.id || "");
    }
    if (grantRes.ok) {
      setGrants(grantRes.data?.grants ?? []);
    }

    const orgWorkspaces = nextWorkspaces.filter(w => w.workspace_type !== "personal");
    const nextSelected =
      orgWorkspaces.find(w => w.id === selectedWorkspaceId) ?? orgWorkspaces[0] ?? nextWorkspaces[0] ?? null;
    if (nextSelected) {
      setSelectedWorkspaceId(nextSelected.id);
      await loadWorkspaceDetails(nextSelected);
    }
  }, [loadWorkspaceDetails, selectedWorkspaceId]);

  useEffect(() => {
    if (!user) return;
    loadAll();
  }, [user, loadAll]);

  if (!user) {
    return (
      <AuthRequiredCard
        areaTitle="Workspaces, Team & Permissions"
        description="Sign in to create agency or business workspaces, invite teammates, and grant or revoke access to your private career records."
        apiOnline={apiOnline}
        onNavigate={onNavigate}
      />
    );
  }

  async function selectWorkspace(ws: ApiWorkspace) {
    setSelectedWorkspaceId(ws.id);
    setGeneratedInviteToken(null);
    await loadWorkspaceDetails(ws);
  }

  async function handleCreateOrganization(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest("/organizations", {
        body: { name: orgName.trim(), organizationType: orgType }
      });
      if (!res.ok) {
        setError(res.error ?? "Could not create organization.");
        return;
      }
      setOrgName("");
      setNotice("Organization workspace created with your account as owner.");
      await loadAll();
    } finally {
      setBusy(false);
    }
  }

  async function handleInviteMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedWorkspace) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setGeneratedInviteToken(null);
    try {
      const res = await apiRequest<{
        invitation: { id: string; email: string; role: string; expiresAt: string; token: string };
        delivery?: string;
      }>(`/workspaces/${selectedWorkspace.id}/invitations`, {
        body: { email: inviteEmail.trim(), role: inviteRole }
      });
      if (!res.ok || !res.data?.invitation) {
        setError(res.error ?? "Could not create invitation.");
        return;
      }
      setInviteEmail("");
      setGeneratedInviteToken(res.data.invitation.token);
      setNotice("Invitation created. Email delivery is not configured yet—share the one-time token below securely.");
      await loadWorkspaceDetails(selectedWorkspace);
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeInvitation(invitationId: string) {
    if (!selectedWorkspace) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest(`/workspaces/${selectedWorkspace.id}/invitations/${invitationId}`, {
        method: "DELETE"
      });
      if (!res.ok) {
        setError(res.error ?? "Could not revoke invitation.");
        return;
      }
      setNotice("Invitation revoked.");
      await loadWorkspaceDetails(selectedWorkspace);
    } finally {
      setBusy(false);
    }
  }

  async function handleAcceptInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ membership: { workspaceId: string; role: string } }>(
        "/workspace-invitations/accept",
        { body: { token: acceptToken.trim() } }
      );
      setAcceptToken("");
      if (!res.ok) {
        setError(res.error ?? "Invitation could not be accepted.");
        return;
      }
      setNotice("Workspace invitation accepted.");
      await loadAll();
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdateMember(memberUserId: string, role: WorkspaceMember["role"]) {
    if (!selectedWorkspace) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest(`/workspaces/${selectedWorkspace.id}/members/${memberUserId}`, {
        method: "PATCH",
        body: { role }
      });
      if (!res.ok) {
        setError(res.error ?? "Could not update member role.");
        return;
      }
      setNotice("Member role updated.");
      await loadWorkspaceDetails(selectedWorkspace);
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeMember(memberUserId: string) {
    if (!selectedWorkspace) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest(`/workspaces/${selectedWorkspace.id}/members/${memberUserId}`, {
        method: "DELETE"
      });
      if (!res.ok) {
        setError(res.error ?? "Could not revoke workspace membership.");
        return;
      }
      setNotice("Workspace membership revoked.");
      await loadWorkspaceDetails(selectedWorkspace);
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateGrant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const targetResource = resources.find(r => r.id === grantResourceId);
    if (!targetResource) {
      setError("Select one of your private resources to share.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const payload: Record<string, string> = {
        organizationId: grantOrgId.trim(),
        resourceType: targetResource.resource_type,
        resourceId: targetResource.id,
        purpose: grantPurpose.trim()
      };
      if (grantExpiresAt) {
        payload.expiresAt = new Date(grantExpiresAt).toISOString();
      }
      const res = await apiRequest("/data-access-grants", { body: payload });
      if (!res.ok) {
        setError(res.error ?? "Could not issue data access grant.");
        return;
      }
      setGrantPurpose("");
      setGrantExpiresAt("");
      setNotice("Purpose-bound data access grant issued.");
      await loadAll();
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeGrant(grantId: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest(`/data-access-grants/${grantId}`, { method: "DELETE" });
      if (!res.ok) {
        setError(res.error ?? "Could not revoke data access grant.");
        return;
      }
      setNotice("Data access grant revoked immediately.");
      await loadAll();
    } finally {
      setBusy(false);
    }
  }

  const orgIds = workspaces.filter(w => w.organization_id);

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-blue">Multi-Tenant Access Control</p>
          <h1>Workspaces, Team &amp; Data Permissions</h1>
          <p className="view-subtitle">
            Manage organization memberships, tokenized team invitations, and explicit individual-to-organization data access grants.
          </p>
        </div>
        <button type="button" className="btn-secondary-sm" onClick={loadAll} disabled={loading}>
          Refresh Access Data
        </button>
      </header>

      {error && <div className="alert-error" role="alert">{error}</div>}
      {notice && <div className="alert-success" role="status">{notice}</div>}

      <div className="two-col-layout">
        <section className="panel-card">
          <h2>Your Workspaces ({workspaces.length})</h2>
          {loading ? (
            <div className="skeleton-list"><div className="skeleton-row" /></div>
          ) : workspaces.length === 0 ? (
            <p className="muted-text">No workspaces returned for your session yet.</p>
          ) : (
            <div className="workspace-list">
              {workspaces.map(ws => {
                const active = ws.id === selectedWorkspaceId;
                return (
                  <button
                    key={ws.id}
                    type="button"
                    className={`selectable-row ${active ? "selectable-row-active" : ""}`}
                    onClick={() => selectWorkspace(ws)}
                  >
                    <div>
                      <strong>{ws.name}</strong>
                      <div className="meta-inline">
                        <span>{ws.workspace_type}</span>
                        <span aria-hidden="true">·</span>
                        <span>{ws.membership_role ?? "personal owner"}</span>
                      </div>
                    </div>
                    <span className="status-label">{active ? "Selected" : "Inspect"}</span>
                  </button>
                );
              })}
            </div>
          )}

          <hr className="hairline-divider" />

          <h3>Create Organization Workspace</h3>
          <form className="form-stack" onSubmit={handleCreateOrganization}>
            <div className="field-group">
              <label htmlFor="ws-org-name">Organization name</label>
              <input
                id="ws-org-name"
                type="text"
                required
                minLength={2}
                maxLength={120}
                value={orgName}
                onChange={e => setOrgName(e.target.value)}
                placeholder="Meridian Hiring Group"
              />
            </div>
            <div className="field-group">
              <label htmlFor="ws-org-type">Workspace type</label>
              <select
                id="ws-org-type"
                value={orgType}
                onChange={e => setOrgType(e.target.value as "agency" | "business" | "enterprise")}
              >
                <option value="agency">Agency</option>
                <option value="business">Business</option>
                <option value="enterprise">Enterprise</option>
              </select>
            </div>
            <button type="submit" className="btn-primary-blue" disabled={busy}>
              Create Organization
            </button>
          </form>

          <hr className="hairline-divider" />

          <h3>Accept Invitation Token</h3>
          <form className="form-stack" onSubmit={handleAcceptInvite}>
            <div className="field-group">
              <label htmlFor="ws-accept-token">64-character hex token</label>
              <input
                id="ws-accept-token"
                type="text"
                required
                pattern="[a-f0-9]{64}"
                value={acceptToken}
                onChange={e => setAcceptToken(e.target.value)}
                placeholder="Paste invitation token"
              />
            </div>
            <button type="submit" className="btn-ghost-light" disabled={busy}>
              Accept Workspace Invitation
            </button>
          </form>
        </section>

        <section className="panel-card">
          <h2>
            {selectedWorkspace ? `${selectedWorkspace.name} — Members & Invitations` : "Select a Workspace"}
          </h2>

          {!selectedWorkspace ? (
            <p className="muted-text">Select a workspace on the left to inspect team members.</p>
          ) : selectedWorkspace.workspace_type === "personal" ? (
            <div className="empty-state">
              <p>
                Personal workspaces have a single owner and do not accept team members. Select or create an Agency or Business workspace to manage teammates.
              </p>
            </div>
          ) : (
            <>
              <h3>Members ({members.length})</h3>
              {members.length === 0 ? (
                <p className="muted-text">No active members loaded.</p>
              ) : (
                <div className="workspace-list">
                  {members.map(member => (
                    <div className="list-row-vertical" key={member.user_id}>
                      <div className="section-title-row">
                        <div>
                          <strong>{member.display_name || member.email}</strong>
                          <div className="meta-inline">
                            <span>{member.email}</span>
                            <span aria-hidden="true">·</span>
                            <span>{member.status}</span>
                          </div>
                        </div>
                        <span className="status-label">{member.role}</span>
                      </div>
                      {canManageSelected && member.status !== "revoked" && (
                        <div className="action-row">
                          {(["admin", "member", "viewer"] as const).map(nextRole => (
                            <button
                              key={nextRole}
                              type="button"
                              className="btn-secondary-sm"
                              disabled={busy || member.role === nextRole || (nextRole === "admin" && selectedWorkspace.membership_role !== "owner")}
                              onClick={() => handleUpdateMember(member.user_id, nextRole)}
                            >
                              Set {nextRole}
                            </button>
                          ))}
                          <button
                            type="button"
                            className="btn-danger-sm"
                            disabled={busy}
                            onClick={() => handleRevokeMember(member.user_id)}
                          >
                            Revoke
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <hr className="hairline-divider" />

              <h3>Team Invitations</h3>
              {invitesAccessNote ? (
                <p className="muted-text">{invitesAccessNote}</p>
              ) : (
                <>
                  <form className="form-stack" onSubmit={handleInviteMember}>
                    <div className="grid-2">
                      <div className="field-group">
                        <label htmlFor="ws-invite-email">Invitee email</label>
                        <input
                          id="ws-invite-email"
                          type="email"
                          required
                          value={inviteEmail}
                          onChange={e => setInviteEmail(e.target.value)}
                          placeholder="teammate@company.com"
                        />
                      </div>
                      <div className="field-group">
                        <label htmlFor="ws-invite-role">Role</label>
                        <select
                          id="ws-invite-role"
                          value={inviteRole}
                          onChange={e => setInviteRole(e.target.value as "admin" | "member" | "viewer")}
                        >
                          {selectedWorkspace.membership_role === "owner" && <option value="admin">Admin</option>}
                          <option value="member">Member</option>
                          <option value="viewer">Viewer</option>
                        </select>
                      </div>
                    </div>
                    <button type="submit" className="btn-primary-gold" disabled={busy}>
                      Generate Invitation Token
                    </button>
                  </form>

                  {generatedInviteToken && (
                    <div className="token-reveal-box top-gap">
                      <p><strong>One-Time Invitation Token (shown once):</strong></p>
                      <code className="mono-token">{generatedInviteToken}</code>
                      <button
                        type="button"
                        className="btn-secondary-sm"
                        onClick={() => setGeneratedInviteToken(null)}
                      >
                        Clear displayed token
                      </button>
                    </div>
                  )}

                  <div className="workspace-list top-gap">
                    {invitations.length === 0 ? (
                      <p className="muted-text">No invitations issued for this workspace.</p>
                    ) : (
                      invitations.map(inv => (
                        <div className="list-row" key={inv.id}>
                          <div>
                            <strong>{inv.invited_email}</strong>
                            <div className="meta-inline">
                              <span>{inv.invited_role}</span>
                              <span aria-hidden="true">·</span>
                              <span>{inv.status}</span>
                              <span aria-hidden="true">·</span>
                              <span className="mono-num">Expires {formatDateTime(inv.expires_at)}</span>
                            </div>
                          </div>
                          {inv.status === "pending" && (
                            <button
                              type="button"
                              className="btn-danger-sm"
                              disabled={busy}
                              onClick={() => handleRevokeInvitation(inv.id)}
                            >
                              Revoke
                            </button>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </section>
      </div>

      <section className="panel-card">
        <div className="two-col-layout">
          <div>
            <h2>Grant Access to a Private Resource</h2>
            <p className="muted-text">
              Organizations cannot see your private career documents unless you grant scoped, purpose-bound access below.
            </p>
            {resources.length === 0 ? (
              <div className="empty-state">
                <p>You have not saved any personal documents yet. Create a resume or profile first.</p>
                <button type="button" className="btn-primary-blue" onClick={() => onNavigate("resume-builder")}>
                  Open Resume Vault
                </button>
              </div>
            ) : (
              <form className="form-stack" onSubmit={handleCreateGrant}>
                <div className="field-group">
                  <label htmlFor="grant-res">Private resource to share</label>
                  <select
                    id="grant-res"
                    value={grantResourceId}
                    onChange={e => setGrantResourceId(e.target.value)}
                    required
                  >
                    {resources.map(res => (
                      <option key={res.id} value={res.id}>
                        {res.title} ({res.resource_type.replace("_", " ")})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field-group">
                  <label htmlFor="grant-org">Recipient Organization UUID</label>
                  <input
                    id="grant-org"
                    type="text"
                    required
                    value={grantOrgId}
                    onChange={e => setGrantOrgId(e.target.value)}
                    placeholder="Organization UUID"
                  />
                  {orgIds.length > 0 && (
                    <div className="action-row">
                      {orgIds.map(ws => ws.organization_id && (
                        <button
                          key={ws.organization_id}
                          type="button"
                          className="btn-secondary-sm"
                          onClick={() => setGrantOrgId(ws.organization_id ?? "")}
                        >
                          Use {ws.organization_name || ws.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="field-group">
                  <label htmlFor="grant-purpose">Explicit access purpose (5–500 chars)</label>
                  <input
                    id="grant-purpose"
                    type="text"
                    required
                    minLength={5}
                    maxLength={500}
                    value={grantPurpose}
                    onChange={e => setGrantPurpose(e.target.value)}
                    placeholder="Evaluate application for Principal Backend Engineer role"
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="grant-expiry">Expiry (optional)</label>
                  <input
                    id="grant-expiry"
                    type="datetime-local"
                    value={grantExpiresAt}
                    onChange={e => setGrantExpiresAt(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn-primary-gold" disabled={busy}>
                  Issue Data Access Grant
                </button>
              </form>
            )}
          </div>

          <div>
            <h2>Issued Data Access Grants ({grants.length})</h2>
            {grants.length === 0 ? (
              <div className="empty-state">
                <p>No data access grants have been issued from your personal vault.</p>
              </div>
            ) : (
              <div className="workspace-list">
                {grants.map(grant => {
                  const active = !grant.revoked_at && (!grant.expires_at || Date.parse(grant.expires_at) > Date.now());
                  return (
                    <div className="list-row-vertical" key={grant.id}>
                      <div className="section-title-row">
                        <strong>{grant.purpose}</strong>
                        <span className={`status-label ${active ? "status-active" : "status-revoked"}`}>
                          {grant.revoked_at ? "Revoked" : active ? "Active" : "Expired"}
                        </span>
                      </div>
                      <div className="meta-inline">
                        <span>{grant.resource_type.replace("_", " ")}</span>
                        <span aria-hidden="true">·</span>
                        <span className="mono-id">Org {grant.organization_id}</span>
                        <span aria-hidden="true">·</span>
                        <span className="mono-num">Granted {formatDateTime(grant.granted_at)}</span>
                      </div>
                      {!grant.revoked_at && (
                        <div className="action-row">
                          <button
                            type="button"
                            className="btn-danger-sm"
                            disabled={busy}
                            onClick={() => handleRevokeGrant(grant.id)}
                          >
                            Revoke Grant Immediately
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
