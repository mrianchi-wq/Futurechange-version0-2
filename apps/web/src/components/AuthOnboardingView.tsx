import { FormEvent, useEffect, useState } from "react";
import { apiRequest, type ApiSessionUser, type ApiWorkspace, type AppView } from "../lib/api";

type AuthMode = "login" | "register";

type AuthOnboardingViewProps = {
  user: ApiSessionUser | null;
  initialMode?: "login" | "register";
  apiOnline: boolean | null;
  onAuthenticated: (user: ApiSessionUser) => Promise<void> | void;
  onNavigate: (view: AppView) => void;
};

export default function AuthOnboardingView({
  user,
  initialMode = "login",
  apiOnline,
  onAuthenticated,
  onNavigate
}: AuthOnboardingViewProps) {
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Login state
  const [loginEmail, setLoginEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");

  // Registration state
  const [regName, setRegName] = useState("");
  const [regEmail, setRegEmail] = useState("");
  const [regPassword, setRegPassword] = useState("");
  const [regConfirm, setRegConfirm] = useState("");
  const [accountType, setAccountType] = useState<"individual" | "agency" | "business">("individual");

  // Invitation acceptance state
  const [inviteToken, setInviteToken] = useState("");
  const [verificationCode, setVerificationCode] = useState("");

  // Post-login onboarding state
  const [workspaces, setWorkspaces] = useState<ApiWorkspace[]>([]);
  const [orgName, setOrgName] = useState("");
  const [orgType, setOrgType] = useState<"agency" | "business" | "enterprise">("agency");

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (!user) {
      setWorkspaces([]);
      return;
    }
    apiRequest<{ workspaces: ApiWorkspace[] }>("/workspaces").then(res => {
      if (res.ok && res.data?.workspaces) setWorkspaces(res.data.workspaces);
    });
  }, [user]);

  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const loginRes = await apiRequest<{ user: ApiSessionUser }>("/auth/login", {
        body: { email: loginEmail, password: loginPassword }
      });
      setLoginPassword("");
      if (!loginRes.ok) {
        setErrorMessage(loginRes.error ?? "Sign-in failed.");
        return;
      }
      const meRes = await apiRequest<{ user: ApiSessionUser }>("/auth/me");
      if (!meRes.ok || !meRes.data?.user) {
        setErrorMessage("Signed in, but session verification failed.");
        return;
      }
      await onAuthenticated(meRes.data.user);
      setStatusMessage("Signed in securely.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRegister(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);
    if (regPassword !== regConfirm) {
      setErrorMessage("Passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      const regRes = await apiRequest<{ user: ApiSessionUser }>("/auth/register", {
        body: {
          email: regEmail,
          displayName: regName,
          password: regPassword,
          confirmPassword: regConfirm,
          accountType
        }
      });
      setRegPassword("");
      setRegConfirm("");
      if (!regRes.ok || !regRes.data?.user) {
        setErrorMessage(regRes.error ?? "Account creation failed.");
        return;
      }
      await onAuthenticated(regRes.data.user);
      setStatusMessage("Account and personal workspace created.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestEmailVerification() {
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await apiRequest<{ sent: boolean; alreadyVerified?: boolean }>(
        "/auth/email-verification/request",
        { method: "POST" }
      );
      if (!res.ok) {
        setErrorMessage(res.error ?? "Could not send the verification code.");
        return;
      }
      setStatusMessage(res.data?.alreadyVerified
        ? "Your email is already verified."
        : "A verification code was sent to your account email address.");
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmEmailVerification(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await apiRequest<{ verified: boolean }>(
        "/auth/email-verification/confirm",
        { body: { code: verificationCode.trim() } }
      );
      if (!res.ok || !res.data?.verified) {
        setErrorMessage(res.error ?? "Email verification failed.");
        return;
      }
      setVerificationCode("");
      const meRes = await apiRequest<{ user: ApiSessionUser }>("/auth/me");
      if (!meRes.ok || !meRes.data?.user) {
        setErrorMessage("Email verified, but session refresh failed. Please sign in again.");
        return;
      }
      await onAuthenticated(meRes.data.user);
      setStatusMessage("Email address verified successfully.");
    } finally {
      setBusy(false);
    }
  }

  async function handleAcceptInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await apiRequest<{ membership: { workspaceId: string; role: string } }>(
        "/workspace-invitations/accept",
        { body: { token: inviteToken.trim() } }
      );
      setInviteToken("");
      if (!res.ok || !res.data?.membership) {
        setErrorMessage(res.error ?? "Invitation could not be accepted.");
        return;
      }
      setStatusMessage(`Invitation accepted with ${res.data.membership.role} membership.`);
      const wsRes = await apiRequest<{ workspaces: ApiWorkspace[] }>("/workspaces");
      if (wsRes.ok && wsRes.data?.workspaces) setWorkspaces(wsRes.data.workspaces);
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateOrg(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await apiRequest("/organizations", {
        body: { name: orgName.trim(), organizationType: orgType }
      });
      if (!res.ok) {
        setErrorMessage(res.error ?? "Could not create organization.");
        return;
      }
      setOrgName("");
      setStatusMessage("Organization and owner workspace created.");
      const wsRes = await apiRequest<{ workspaces: ApiWorkspace[] }>("/workspaces");
      if (wsRes.ok && wsRes.data?.workspaces) setWorkspaces(wsRes.data.workspaces);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-blue">Identity &amp; Onboarding</p>
          <h1>{user ? "Account Onboarding & Session" : "Sign In or Create Account"}</h1>
          <p className="view-subtitle">
            {user
              ? `Signed in as ${user.displayName || user.email} (${user.email}). Complete workspace setup or accept an organization invitation.`
              : "Every session is authenticated with HttpOnly cookies, Argon2id credentials, and strict CSRF protection."}
          </p>
        </div>
      </header>

      {apiOnline === false && (
        <div className="dev-status-banner">
          <strong>Backend Not Connected:</strong> The API server (`GET /health`) is unreachable in this preview sandbox. Authentication and database mutations require a running PostgreSQL 16 + Fastify API server.
        </div>
      )}

      {errorMessage && <div className="alert-error" role="alert">{errorMessage}</div>}
      {statusMessage && <div className="alert-success" role="status">{statusMessage}</div>}

      {!user ? (
        <div className="two-col-layout">
          <section className="panel-card">
            <div className="segmented-tabs" role="tablist" aria-label="Authentication mode">
              <button type="button" className={mode === "login" ? "seg-active" : ""} onClick={() => setMode("login")}>
                Sign In
              </button>
              <button type="button" className={mode === "register" ? "seg-active" : ""} onClick={() => setMode("register")}>
                Create Account
              </button>
            </div>

            {mode === "login" && (
              <form className="form-stack" onSubmit={handleLogin}>
                <div className="field-group">
                  <label htmlFor="auth-login-email">Email address</label>
                  <input
                    id="auth-login-email"
                    type="email"
                    autoComplete="username"
                    required
                    value={loginEmail}
                    onChange={e => setLoginEmail(e.target.value)}
                    placeholder="name@company.com"
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="auth-login-password">Password</label>
                  <input
                    id="auth-login-password"
                    type="password"
                    autoComplete="current-password"
                    required
                    minLength={12}
                    maxLength={128}
                    value={loginPassword}
                    onChange={e => setLoginPassword(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn-primary-blue" disabled={busy}>
                  {busy ? "Signing in..." : "Sign In Securely"}
                </button>
              </form>
            )}

            {mode === "register" && (
              <form className="form-stack" onSubmit={handleRegister}>
                <div className="field-group">
                  <label htmlFor="auth-reg-name">Full name</label>
                  <input
                    id="auth-reg-name"
                    type="text"
                    required
                    maxLength={100}
                    value={regName}
                    onChange={e => setRegName(e.target.value)}
                    placeholder="Alex Morgan"
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="auth-reg-email">Email address</label>
                  <input
                    id="auth-reg-email"
                    type="email"
                    autoComplete="email"
                    required
                    value={regEmail}
                    onChange={e => setRegEmail(e.target.value)}
                    placeholder="alex@example.com"
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="auth-reg-intent">Primary workspace intent</label>
                  <select
                    id="auth-reg-intent"
                    value={accountType}
                    onChange={e => setAccountType(e.target.value as "individual" | "agency" | "business")}
                  >
                    <option value="individual">Individual / Job Seeker</option>
                    <option value="agency">Recruitment Agency Member</option>
                    <option value="business">Business / Employer Hiring Team</option>
                  </select>
                </div>
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="auth-reg-password">Password (12–128 chars)</label>
                    <input
                      id="auth-reg-password"
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={12}
                      maxLength={128}
                      value={regPassword}
                      onChange={e => setRegPassword(e.target.value)}
                    />
                  </div>
                  <div className="field-group">
                    <label htmlFor="auth-reg-confirm">Confirm password</label>
                    <input
                      id="auth-reg-confirm"
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={12}
                      maxLength={128}
                      value={regConfirm}
                      onChange={e => setRegConfirm(e.target.value)}
                    />
                  </div>
                </div>
                <button type="submit" className="btn-primary-gold" disabled={busy}>
                  {busy ? "Creating account..." : "Create Account & Personal Workspace"}
                </button>
              </form>
            )}
          </section>

          <aside className="panel-card">
            <h3>Security &amp; Ownership Rules</h3>
            <ul className="plain-list">
              <li>Personal accounts start with an isolated Personal Workspace owned strictly by you.</li>
              <li>Creating or joining an agency or business workspace never grants platform admin access.</li>
              <li>Passwords are hashed with Argon2id and sessions use HttpOnly SameSite=Strict cookies.</li>
              <li>Invitation tokens are shared directly by workspace owners or administrators.</li>
            </ul>
          </aside>
        </div>
      ) : (
        <div className="two-col-layout">
          <section className="panel-card">
            <h2>Active Workspaces &amp; Next Steps</h2>
            <p className="muted-text">
              Choose your workflow below or provision an organization workspace if you represent an agency or employer.
            </p>
            {!user.emailVerified && (
              <div className="dev-status-banner" role="status">
                <strong>Email verification required</strong>
                <p>
                  Verify control of {user.email} before accepting a workspace invitation.
                  We will send a short-lived code to this address.
                </p>
                <div className="action-row">
                  <button
                    type="button"
                    className="btn-primary-blue"
                    disabled={busy}
                    onClick={handleRequestEmailVerification}
                  >
                    {busy ? "Please wait..." : "Send verification code"}
                  </button>
                </div>
                <form className="form-stack top-gap" onSubmit={handleConfirmEmailVerification}>
                  <div className="field-group">
                    <label htmlFor="account-email-verification-code">Six-digit email verification code</label>
                    <input
                      id="account-email-verification-code"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="[0-9]{6}"
                      minLength={6}
                      maxLength={6}
                      required
                      value={verificationCode}
                      onChange={event => setVerificationCode(event.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
                    />
                  </div>
                  <button type="submit" className="btn-primary-gold" disabled={busy || verificationCode.length !== 6}>
                    {busy ? "Verifying..." : "Verify email address"}
                  </button>
                </form>
              </div>
            )}

            <div className="workspace-list">
              {workspaces.length === 0 ? (
                <p className="muted-text">No workspaces loaded yet.</p>
              ) : (
                workspaces.map(ws => (
                  <div className="list-row" key={ws.id}>
                    <div>
                      <strong>{ws.name}</strong>
                      <div className="meta-inline">
                        <span>{ws.workspace_type}</span>
                        <span aria-hidden="true">·</span>
                        <span>{ws.membership_role ?? "personal owner"}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() =>
                        onNavigate(
                          ws.workspace_type === "agency"
                            ? "agency"
                            : ws.workspace_type === "business" || ws.workspace_type === "enterprise"
                            ? "business"
                            : "individual"
                        )
                      }
                    >
                      Open
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="action-row top-gap">
              <button type="button" className="btn-primary-blue" onClick={() => onNavigate("resume-builder")}>
                Build Resume Vault
              </button>
              <button type="button" className="btn-ghost-light" onClick={() => onNavigate("job-agent")}>
                Configure Job Agent
              </button>
              {user.role === "master_owner" && (
                <button type="button" className="btn-primary-gold" onClick={() => onNavigate("owner-admin")}>
                  Open Owner Console
                </button>
              )}
            </div>
          </section>

          <section className="panel-card">
            <h3>Create Agency or Business Workspace</h3>
            <form className="form-stack" onSubmit={handleCreateOrg}>
              <div className="field-group">
                <label htmlFor="onboard-org-name">Organization name</label>
                <input
                  id="onboard-org-name"
                  type="text"
                  required
                  minLength={2}
                  maxLength={120}
                  value={orgName}
                  onChange={e => setOrgName(e.target.value)}
                  placeholder="Northstar Talent Partners"
                />
              </div>
              <div className="field-group">
                <label htmlFor="onboard-org-type">Organization type</label>
                <select
                  id="onboard-org-type"
                  value={orgType}
                  onChange={e => setOrgType(e.target.value as "agency" | "business" | "enterprise")}
                >
                  <option value="agency">Recruitment Agency</option>
                  <option value="business">Business / Employer</option>
                  <option value="enterprise">Enterprise Organization</option>
                </select>
              </div>
              <button type="submit" className="btn-primary-gold" disabled={busy}>
                {busy ? "Creating..." : "Create Organization Workspace"}
              </button>
            </form>

            <hr className="hairline-divider" />

            <h3>Accept Workspace Invitation</h3>
            <form className="form-stack" onSubmit={handleAcceptInvite}>
              <div className="field-group">
                <label htmlFor="onboard-invite-token">64-character invitation token</label>
                <input
                  id="onboard-invite-token"
                  type="text"
                  required
                  pattern="[a-f0-9]{64}"
                  value={inviteToken}
                  onChange={e => setInviteToken(e.target.value)}
                  placeholder="Paste one-time hex token"
                />
              </div>
              <button type="submit" className="btn-ghost-light" disabled={busy}>
                Accept Invitation
              </button>
            </form>
          </section>
        </div>
      )}
    </div>
  );
}
