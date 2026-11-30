import { FormEvent, useCallback, useEffect, useState } from "react";
import { apiRequest, formatDateTime, type ApiSessionUser, type AppView } from "../lib/api";
import { ShieldKeyIcon } from "./Icons";

type MasterOwnerAdminViewProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onAuthenticated: (user: ApiSessionUser) => Promise<void> | void;
  onNavigate: (view: AppView) => void;
};

type OwnerAccessTab = "signin" | "enroll" | "recover";

type OwnerSession = {
  id: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  user_agent: string | null;
  current: boolean;
};

type OwnerSecurityEvent = {
  id: string;
  action: string;
  target_type: string | null;
  outcome: string;
  created_at: string;
};

type OwnerIdentityState = {
  identity: {
    email: string;
    emailVerifiedAt: string | null;
    phoneNumber: string | null;
    phoneVerifiedAt: string | null;
  };
  pendingChallenges: Array<{
    id: string;
    challengeType: string;
    targetChannel: string;
    targetValue: string;
    expiresAt: string;
  }>;
  delivery: {
    emailConfigured: boolean;
    smsConfigured: boolean;
  };
};

const GOVERNANCE_MODULES = [
  {
    area: "Owner Identity & Access",
    scope: "owner.security.manage",
    status: "Active",
    detail: "Private owner sign-in, verified email/phone replacement OTPs, lost-contact recovery, PIN rotation, and session revocation."
  },
  {
    area: "Platform Settings",
    scope: "platform.settings.manage",
    status: "Grant Ready · UI Pending",
    detail: "Single-use PIN grant scope verified on backend; platform configuration routes scheduled for Stage 8."
  },
  {
    area: "Account Administration",
    scope: "accounts.manage",
    status: "Grant Ready · UI Pending",
    detail: "Support suspension/reactivation routes require dedicated backend implementation with PIN grant check."
  },
  {
    area: "Organization Governance",
    scope: "organizations.manage",
    status: "Grant Ready · UI Pending",
    detail: "Verified agency/employer registry oversight scheduled alongside Stage 6/7 tenant governance."
  },
  {
    area: "Monitoring & System Health",
    scope: "monitoring.manage",
    status: "Grant Ready · UI Pending",
    detail: "Platform-wide telemetry & queue inspection routes pending Stage 9 observability service."
  },
  {
    area: "Billing & Plan Administration",
    scope: "billing.manage",
    status: "Grant Ready · UI Pending",
    detail: "Subscription ledger and invoice routes pending Stage 8 billing integration."
  },
  {
    area: "Data Access Escalation",
    scope: "data_access.manage",
    status: "Grant Ready · UI Pending",
    detail: "No cross-tenant private resource override exists without explicit Stage 8 dual-control audit trails."
  }
] as const;

export default function MasterOwnerAdminView({
  user,
  apiOnline,
  onAuthenticated,
  onNavigate
}: MasterOwnerAdminViewProps) {
  // Unauthenticated private portal state
  const [accessTab, setAccessTab] = useState<OwnerAccessTab>("signin");
  const [deliveryStatus, setDeliveryStatus] = useState<{ emailDeliveryConfigured: boolean; smsDeliveryConfigured: boolean }>({
    emailDeliveryConfigured: false,
    smsDeliveryConfigured: false
  });

  // Private owner sign-in state
  const [ownerLoginEmail, setOwnerLoginEmail] = useState("");
  const [ownerLoginPassword, setOwnerLoginPassword] = useState("");
  const [loginChallengeId, setLoginChallengeId] = useState<string | null>(null);
  const [loginStepUpCode, setLoginStepUpCode] = useState("");

  // One-time owner enrollment state
  const [enrollName, setEnrollName] = useState("");
  const [enrollEmail, setEnrollEmail] = useState("");
  const [enrollPassword, setEnrollPassword] = useState("");
  const [enrollConfirmPassword, setEnrollConfirmPassword] = useState("");
  const [enrollPin, setEnrollPin] = useState("");
  const [enrollConfirmPin, setEnrollConfirmPin] = useState("");
  const [enrollSetupToken, setEnrollSetupToken] = useState("");
  const [enrollEmailCode, setEnrollEmailCode] = useState("");
  const [enrollCodeSent, setEnrollCodeSent] = useState(false);

  // Offline recovery state
  const [recEmail, setRecEmail] = useState("");
  const [recCode, setRecCode] = useState("");
  const [recNewPassword, setRecNewPassword] = useState("");
  const [recConfirmPassword, setRecConfirmPassword] = useState("");

  // Authenticated owner management state
  const [pinCreated, setPinCreated] = useState(false);
  const [pin, setPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [setupPassword, setSetupPassword] = useState("");

  const [verifyPin, setVerifyPin] = useState("");
  const [grantScope, setGrantScope] = useState("owner.security.manage");
  const [grantIssuedScope, setGrantIssuedScope] = useState<string | null>(null);

  const [securityActionPin, setSecurityActionPin] = useState("");
  const [currentOwnerPassword, setCurrentOwnerPassword] = useState("");
  const [newOwnerPassword, setNewOwnerPassword] = useState("");
  const [confirmOwnerPassword, setConfirmOwnerPassword] = useState("");

  const [changePin, setChangePin] = useState("");
  const [confirmChangePin, setConfirmChangePin] = useState("");
  const [changePinPassword, setChangePinPassword] = useState("");

  const [recoveryReauthPassword, setRecoveryReauthPassword] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);

  // Identity contact management state
  const [ownerIdentity, setOwnerIdentity] = useState<OwnerIdentityState | null>(null);
  const [emailChangePassword, setEmailChangePassword] = useState("");
  const [nextOwnerEmail, setNextOwnerEmail] = useState("");
  const [emailChallengeId, setEmailChallengeId] = useState<string | null>(null);
  const [emailOtpCode, setEmailOtpCode] = useState("");

  const [phoneChangePassword, setPhoneChangePassword] = useState("");
  const [nextOwnerPhone, setNextOwnerPhone] = useState("");
  const [phoneChallengeId, setPhoneChallengeId] = useState<string | null>(null);
  const [phoneOtpCode, setPhoneOtpCode] = useState("");

  const [lostPassword, setLostPassword] = useState("");
  const [lostRecoveryCode, setLostRecoveryCode] = useState("");
  const [lostChannel, setLostChannel] = useState<"email" | "phone">("email");
  const [lostNewContact, setLostNewContact] = useState("");
  const [lostChallengeId, setLostChallengeId] = useState<string | null>(null);
  const [lostOtpCode, setLostOtpCode] = useState("");

  const [sessions, setSessions] = useState<OwnerSession[]>([]);
  const [securityEvents, setSecurityEvents] = useState<OwnerSecurityEvent[]>([]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadOwnerStatus = useCallback(async () => {
    const [pinRes, identityRes] = await Promise.all([
      apiRequest<{ configured: boolean }>("/auth/owner/security-pin/status"),
      apiRequest<OwnerIdentityState>("/auth/owner/identity")
    ]);
    if (pinRes.ok && pinRes.data) {
      setPinCreated(Boolean(pinRes.data.configured));
    }
    if (identityRes.ok && identityRes.data) {
      setOwnerIdentity(identityRes.data);
      const pendingEmail = identityRes.data.pendingChallenges.find(c => c.challengeType === "email_change");
      const pendingPhone = identityRes.data.pendingChallenges.find(c => c.challengeType === "phone_change");
      const pendingLost = identityRes.data.pendingChallenges.find(c => c.challengeType === "lost_contact_recovery");
      setEmailChallengeId(pendingEmail?.id ?? null);
      setPhoneChallengeId(pendingPhone?.id ?? null);
      setLostChallengeId(pendingLost?.id ?? null);
    }
  }, []);

  useEffect(() => {
    if (apiOnline !== true) {
      return;
    }
    if (!user) {
      apiRequest<{ emailDeliveryConfigured: boolean; smsDeliveryConfigured: boolean }>("/auth/owner/enrollment/status")
        .then(res => {
          if (res.ok && res.data) setDeliveryStatus(res.data);
        });
      return;
    }
    if (user.role === "master_owner") {
      loadOwnerStatus();
    }
  }, [user, apiOnline, loadOwnerStatus]);

  async function handleOwnerSignIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const payload: Record<string, string> = {
        email: ownerLoginEmail,
        password: ownerLoginPassword
      };
      if (loginChallengeId && loginStepUpCode) {
        payload.challengeId = loginChallengeId;
        payload.stepUpCode = loginStepUpCode;
      }
      const res = await apiRequest<{ user: ApiSessionUser }>("/auth/owner/login", { body: payload });
      setOwnerLoginPassword("");
      setLoginStepUpCode("");
      if (!res.ok || !res.data?.user) {
        setError(res.error ?? "Master Owner sign-in failed.");
        return;
      }
      setLoginChallengeId(null);
      await onAuthenticated(res.data.user);
      setNotice("Signed in via private Master Owner authentication.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestLoginStepUp() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ challengeId: string; expiresInSeconds: number }>("/auth/owner/login/challenge", {
        body: { email: ownerLoginEmail, password: ownerLoginPassword }
      });
      if (!res.ok || !res.data?.challengeId) {
        setError(res.error ?? "Could not send login step-up verification code.");
        return;
      }
      setLoginChallengeId(res.data.challengeId);
      setNotice("Step-up verification code sent to your verified Master Owner email.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestEnrollCode() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ sent: boolean }>("/auth/owner/enrollment/request-code", {
        body: { email: enrollEmail, setupToken: enrollSetupToken }
      });
      if (!res.ok) {
        setError(res.error ?? "Could not send enrollment verification code.");
        return;
      }
      setEnrollCodeSent(true);
      setNotice("Verification code sent to the Master Owner enrollment email.");
    } finally {
      setBusy(false);
    }
  }

  async function handleEnrollOwner(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (enrollPassword !== enrollConfirmPassword || enrollPassword.length < 12) {
      setError("Owner passwords must match and contain 12–128 characters.");
      return;
    }
    if (!/^\d{6,12}$/.test(enrollPin) || enrollPin !== enrollConfirmPin) {
      setError("Create matching 6–12 digit Security PINs.");
      return;
    }
    setBusy(true);
    try {
      const payload: Record<string, string> = {
        displayName: enrollName,
        email: enrollEmail,
        password: enrollPassword,
        setupToken: enrollSetupToken,
        initialPin: enrollPin,
        confirmInitialPin: enrollConfirmPin
      };
      if (enrollEmailCode.trim()) {
        payload.emailVerificationCode = enrollEmailCode.trim();
      }
      const res = await apiRequest<{ user: ApiSessionUser; emailVerified: boolean }>("/auth/owner/setup", {
        body: payload
      });
      setEnrollPassword("");
      setEnrollConfirmPassword("");
      setEnrollPin("");
      setEnrollConfirmPin("");
      setEnrollSetupToken("");
      setEnrollEmailCode("");
      if (!res.ok || !res.data?.user) {
        setError(res.error ?? "Master Owner enrollment failed.");
        return;
      }
      await onAuthenticated(res.data.user);
      setNotice("One-time Master Owner enrollment completed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleOfflineRecover(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (recNewPassword !== recConfirmPassword) {
      setError("New passwords must match.");
      return;
    }
    setBusy(true);
    try {
      const res = await apiRequest("/auth/owner/password/recover", {
        body: {
          email: recEmail,
          recoveryCode: recCode,
          newPassword: recNewPassword,
          confirmPassword: recConfirmPassword
        }
      });
      setRecCode("");
      setRecNewPassword("");
      setRecConfirmPassword("");
      if (!res.ok) {
        setError(res.error ?? "Owner account recovery could not be completed.");
        return;
      }
      const meRes = await apiRequest<{ user: ApiSessionUser }>("/auth/me");
      if (meRes.ok && meRes.data?.user) {
        await onAuthenticated(meRes.data.user);
      }
      setNotice("Master Owner password recovered and prior sessions revoked.");
    } finally {
      setBusy(false);
    }
  }

  if (!user) {
    return (
      <div className="view-stack">
        <header className="view-header">
          <div>
            <p className="kicker-gold">Private Administrative Entry</p>
            <h1>Master Owner Access</h1>
            <p className="view-subtitle">
              Dedicated owner authentication separate from standard user sign-in. All enrollment, sign-in, and recovery actions are enforced server-side.
            </p>
          </div>
          <button type="button" className="btn-secondary-sm" onClick={() => onNavigate("settings")}>
            Back to Settings
          </button>
        </header>

        {apiOnline === false && (
          <div className="dev-status-banner">
            <strong>Backend Not Connected:</strong> Master Owner authentication and enrollment require a live PostgreSQL 16 + Fastify API server.
          </div>
        )}

        {error && <div className="alert-error" role="alert">{error}</div>}
        {notice && <div className="alert-success" role="status">{notice}</div>}

        <div className="two-col-layout">
          <section className="panel-card">
            <div className="segmented-tabs" role="tablist" aria-label="Master Owner access mode">
              <button
                type="button"
                className={accessTab === "signin" ? "seg-active" : ""}
                onClick={() => setAccessTab("signin")}
              >
                Owner Sign In
              </button>
              <button
                type="button"
                className={accessTab === "enroll" ? "seg-active" : ""}
                onClick={() => setAccessTab("enroll")}
              >
                One-Time Enrollment
              </button>
              <button
                type="button"
                className={accessTab === "recover" ? "seg-active" : ""}
                onClick={() => setAccessTab("recover")}
              >
                Offline Recovery
              </button>
            </div>

            {accessTab === "signin" && (
              <form className="form-stack" onSubmit={handleOwnerSignIn}>
                <div className="field-group">
                  <label htmlFor="mo-login-email">Master Owner email</label>
                  <input
                    id="mo-login-email"
                    type="email"
                    autoComplete="username"
                    required
                    value={ownerLoginEmail}
                    onChange={e => setOwnerLoginEmail(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="mo-login-pw">Password</label>
                  <input
                    id="mo-login-pw"
                    type="password"
                    autoComplete="current-password"
                    minLength={12}
                    maxLength={128}
                    required
                    value={ownerLoginPassword}
                    onChange={e => setOwnerLoginPassword(e.target.value)}
                  />
                </div>
                {deliveryStatus.emailDeliveryConfigured && (
                  <div className="action-row">
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      disabled={busy || !ownerLoginEmail || ownerLoginPassword.length < 12}
                      onClick={handleRequestLoginStepUp}
                    >
                      Send Optional Email Step-Up Code
                    </button>
                  </div>
                )}
                {loginChallengeId && (
                  <div className="field-group">
                    <label htmlFor="mo-login-otp">6-digit email verification code</label>
                    <input
                      id="mo-login-otp"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      required
                      value={loginStepUpCode}
                      onChange={e => setLoginStepUpCode(e.target.value)}
                    />
                  </div>
                )}
                <button type="submit" className="btn-primary-blue" disabled={busy}>
                  {busy ? "Signing in..." : "Sign In as Master Owner"}
                </button>
              </form>
            )}

            {accessTab === "enroll" && (
              <form className="form-stack" onSubmit={handleEnrollOwner}>
                <p className="muted-text">
                  One-time deployment bootstrap enrollment (`OWNER_SETUP_TOKEN`). Blocked permanently after the single Master Owner account exists.
                </p>
                {!deliveryStatus.emailDeliveryConfigured && (
                  <div className="dev-status-banner">
                    <strong>Email Verification Delivery Not Configured:</strong> Enrollment relies on `OWNER_SETUP_TOKEN` authorization; configure an email delivery provider before expecting live email verification codes.
                  </div>
                )}
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="mo-enroll-name">Owner display name</label>
                    <input
                      id="mo-enroll-name"
                      type="text"
                      required
                      maxLength={100}
                      value={enrollName}
                      onChange={e => setEnrollName(e.target.value)}
                    />
                  </div>
                  <div className="field-group">
                    <label htmlFor="mo-enroll-email">Owner email address</label>
                    <input
                      id="mo-enroll-email"
                      type="email"
                      required
                      value={enrollEmail}
                      onChange={e => setEnrollEmail(e.target.value)}
                    />
                  </div>
                </div>
                <div className="field-group">
                  <label htmlFor="mo-enroll-token">Deployment bootstrap token</label>
                  <input
                    id="mo-enroll-token"
                    type="password"
                    minLength={32}
                    maxLength={512}
                    required
                    value={enrollSetupToken}
                    onChange={e => setEnrollSetupToken(e.target.value)}
                  />
                </div>
                {deliveryStatus.emailDeliveryConfigured && (
                  <div className="grid-2">
                    <div className="field-group">
                      <label htmlFor="mo-enroll-otp">Email verification code</label>
                      <input
                        id="mo-enroll-otp"
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]{6}"
                        maxLength={6}
                        required
                        value={enrollEmailCode}
                        onChange={e => setEnrollEmailCode(e.target.value)}
                      />
                    </div>
                    <div className="field-group">
                      <label>Step 1 · Verify email</label>
                      <button
                        type="button"
                        className="btn-secondary-sm"
                        disabled={busy || !enrollEmail || enrollSetupToken.length < 32}
                        onClick={handleRequestEnrollCode}
                      >
                        {enrollCodeSent ? "Resend Email Code" : "Send Verification Code"}
                      </button>
                    </div>
                  </div>
                )}
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="mo-enroll-pw">Personal password (12–128 chars)</label>
                    <input
                      id="mo-enroll-pw"
                      type="password"
                      autoComplete="new-password"
                      minLength={12}
                      maxLength={128}
                      required
                      value={enrollPassword}
                      onChange={e => setEnrollPassword(e.target.value)}
                    />
                  </div>
                  <div className="field-group">
                    <label htmlFor="mo-enroll-pw2">Confirm password</label>
                    <input
                      id="mo-enroll-pw2"
                      type="password"
                      autoComplete="new-password"
                      minLength={12}
                      maxLength={128}
                      required
                      value={enrollConfirmPassword}
                      onChange={e => setEnrollConfirmPassword(e.target.value)}
                    />
                  </div>
                </div>
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="mo-enroll-pin">Create Security PIN (6–12 digits)</label>
                    <input
                      id="mo-enroll-pin"
                      type="password"
                      inputMode="numeric"
                      pattern="[0-9]{6,12}"
                      minLength={6}
                      maxLength={12}
                      required
                      value={enrollPin}
                      onChange={e => setEnrollPin(e.target.value)}
                    />
                  </div>
                  <div className="field-group">
                    <label htmlFor="mo-enroll-pin2">Confirm Security PIN</label>
                    <input
                      id="mo-enroll-pin2"
                      type="password"
                      inputMode="numeric"
                      pattern="[0-9]{6,12}"
                      minLength={6}
                      maxLength={12}
                      required
                      value={enrollConfirmPin}
                      onChange={e => setEnrollConfirmPin(e.target.value)}
                    />
                  </div>
                </div>
                <button type="submit" className="btn-primary-gold" disabled={busy}>
                  {busy ? "Enrolling..." : "Complete One-Time Owner Enrollment"}
                </button>
              </form>
            )}

            {accessTab === "recover" && (
              <form className="form-stack" onSubmit={handleOfflineRecover}>
                <p className="muted-text">
                  Use one unused 48-character offline recovery code generated in your Master Owner Security Console.
                </p>
                <div className="field-group">
                  <label htmlFor="mo-rec-email">Master Owner email</label>
                  <input
                    id="mo-rec-email"
                    type="email"
                    required
                    value={recEmail}
                    onChange={e => setRecEmail(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="mo-rec-code">Offline recovery code</label>
                  <input
                    id="mo-rec-code"
                    type="password"
                    required
                    minLength={48}
                    maxLength={48}
                    pattern="[a-f0-9]{48}"
                    value={recCode}
                    onChange={e => setRecCode(e.target.value)}
                  />
                </div>
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="mo-rec-pw">New password</label>
                    <input
                      id="mo-rec-pw"
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={12}
                      maxLength={128}
                      value={recNewPassword}
                      onChange={e => setRecNewPassword(e.target.value)}
                    />
                  </div>
                  <div className="field-group">
                    <label htmlFor="mo-rec-pw2">Confirm password</label>
                    <input
                      id="mo-rec-pw2"
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={12}
                      maxLength={128}
                      value={recConfirmPassword}
                      onChange={e => setRecConfirmPassword(e.target.value)}
                    />
                  </div>
                </div>
                <button type="submit" className="btn-primary-blue" disabled={busy}>
                  {busy ? "Recovering..." : "Recover Master Owner Access"}
                </button>
              </form>
            )}
          </section>

          <aside className="panel-card">
            <h3>Master Owner Security Controls</h3>
            <ul className="plain-list">
              <li>Separate private authentication route (`/auth/owner/login`) rejected on ordinary login.</li>
              <li>Single-owner database uniqueness prevents duplicate Master Owner registration.</li>
              <li>Personal password &amp; Security PIN hashed with Argon2id; never stored or generated in plaintext.</li>
              <li>Email &amp; phone changes require password reauthentication, Security PIN grant, OTP verification, and previous-contact security alerts.</li>
            </ul>
          </aside>
        </div>
      </div>
    );
  }

  if (user.role !== "master_owner") {
    return (
      <section className="panel-card auth-gate-card">
        <div className="gate-header">
          <ShieldKeyIcon width={22} height={22} />
          <div>
            <h2>Master Owner Access Required</h2>
            <p className="muted-text">
              Your signed-in account ({user.email}) does not hold the `master_owner` platform role.
              Platform administration routes remain strictly restricted on both frontend and backend.
            </p>
          </div>
        </div>
        <button type="button" className="btn-primary-blue" onClick={() => onNavigate("individual")}>
          Return to Career Dashboard
        </button>
      </section>
    );
  }

  async function authorizeOwnerSecurityAction() {
    if (!/^\d{6,12}$/.test(securityActionPin)) {
      throw new Error("Enter your 6–12 digit Security PIN in the Action Authorization field above.");
    }
    const res = await apiRequest("/auth/owner/security-pin/verify", {
      body: { pin: securityActionPin, scope: "owner.security.manage" }
    });
    setSecurityActionPin("");
    if (!res.ok) throw new Error(res.error ?? "Security PIN verification failed.");
    return res.data;
  }

  async function handleCreatePin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!/^\d{6,12}$/.test(pin) || pin !== confirmPin) {
      setError("Enter matching PINs containing 6–12 digits.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest("/auth/owner/security-pin/setup", {
        body: { pin, confirmPin, password: setupPassword }
      });
      setPin("");
      setConfirmPin("");
      setSetupPassword("");
      if (!res.ok) {
        setError(res.error ?? "PIN setup failed.");
        return;
      }
      setPinCreated(true);
      setNotice("Master Owner Security PIN created. Keep it private.");
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyScopePin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!/^\d{6,12}$/.test(verifyPin)) {
      setError("Enter a 6–12 digit PIN.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    setGrantIssuedScope(null);
    try {
      const res = await apiRequest<{ scope: string }>("/auth/owner/security-pin/verify", {
        body: { pin: verifyPin, scope: grantScope }
      });
      setVerifyPin("");
      if (!res.ok || !res.data) {
        setError(res.error ?? "PIN verification failed.");
        return;
      }
      setGrantIssuedScope(res.data.scope);
      setNotice(`Single-use authorization cookie issued for ${res.data.scope} (5-minute TTL).`);
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestEmailChange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await authorizeOwnerSecurityAction();
      const res = await apiRequest<{ challengeId: string }>("/auth/owner/identity/email/request-change", {
        body: { currentPassword: emailChangePassword, newEmail: nextOwnerEmail }
      });
      setEmailChangePassword("");
      if (!res.ok || !res.data?.challengeId) {
        setError(res.error ?? "Could not start email change verification.");
        return;
      }
      setEmailChallengeId(res.data.challengeId);
      setNotice("Verification code sent to replacement email and security alert dispatched to your previous email.");
      await loadOwnerStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Email change request failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmEmailChange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!emailChallengeId) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ email: string }>("/auth/owner/identity/email/confirm-change", {
        body: { challengeId: emailChallengeId, code: emailOtpCode.trim() }
      });
      setEmailOtpCode("");
      if (!res.ok || !res.data?.email) {
        setError(res.error ?? "Email verification code was rejected.");
        return;
      }
      setEmailChallengeId(null);
      setNextOwnerEmail("");
      setNotice(`Verified owner email updated to ${res.data.email}.`);
      const meRes = await apiRequest<{ user: ApiSessionUser }>("/auth/me");
      if (meRes.ok && meRes.data?.user) await onAuthenticated(meRes.data.user);
      await loadOwnerStatus();
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestPhoneChange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await authorizeOwnerSecurityAction();
      const res = await apiRequest<{ challengeId: string }>("/auth/owner/identity/phone/request-change", {
        body: { currentPassword: phoneChangePassword, newPhone: nextOwnerPhone }
      });
      setPhoneChangePassword("");
      if (!res.ok || !res.data?.challengeId) {
        setError(res.error ?? "Could not start phone verification.");
        return;
      }
      setPhoneChallengeId(res.data.challengeId);
      setNotice("SMS OTP sent to replacement phone and security alerts dispatched to prior contacts.");
      await loadOwnerStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Phone change request failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmPhoneChange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!phoneChallengeId) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ phoneNumber: string }>("/auth/owner/identity/phone/confirm-change", {
        body: { challengeId: phoneChallengeId, code: phoneOtpCode.trim() }
      });
      setPhoneOtpCode("");
      if (!res.ok || !res.data?.phoneNumber) {
        setError(res.error ?? "Phone OTP was rejected.");
        return;
      }
      setPhoneChallengeId(null);
      setNextOwnerPhone("");
      setNotice(`Verified owner phone updated to ${res.data.phoneNumber}.`);
      await loadOwnerStatus();
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestLostContact(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await authorizeOwnerSecurityAction();
      const res = await apiRequest<{ challengeId: string }>("/auth/owner/identity/lost-contact/request", {
        body: {
          currentPassword: lostPassword,
          recoveryCode: lostRecoveryCode.trim(),
          targetChannel: lostChannel,
          newContact: lostNewContact.trim()
        }
      });
      setLostPassword("");
      setLostRecoveryCode("");
      if (!res.ok || !res.data?.challengeId) {
        setError(res.error ?? "Lost-contact recovery request failed.");
        return;
      }
      setLostChallengeId(res.data.challengeId);
      setNotice("Offline recovery code verified, secondary sessions revoked, and OTP sent to the replacement contact.");
      await loadOwnerStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Lost-contact recovery failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmLostContact(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!lostChallengeId) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ targetChannel: string; targetValue: string }>(
        "/auth/owner/identity/lost-contact/confirm",
        { body: { challengeId: lostChallengeId, code: lostOtpCode.trim() } }
      );
      setLostOtpCode("");
      if (!res.ok || !res.data) {
        setError(res.error ?? "Lost-contact OTP was rejected.");
        return;
      }
      setLostChallengeId(null);
      setLostNewContact("");
      setNotice(`Replacement ${res.data.targetChannel} verified and activated (${res.data.targetValue}).`);
      const meRes = await apiRequest<{ user: ApiSessionUser }>("/auth/me");
      if (meRes.ok && meRes.data?.user) await onAuthenticated(meRes.data.user);
      await loadOwnerStatus();
    } finally {
      setBusy(false);
    }
  }

  async function handleChangePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (newOwnerPassword !== confirmOwnerPassword || newOwnerPassword.length < 12) {
      setError("Enter matching new passwords containing 12–128 characters.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await authorizeOwnerSecurityAction();
      const res = await apiRequest("/auth/owner/password/change", {
        body: {
          currentPassword: currentOwnerPassword,
          newPassword: newOwnerPassword,
          confirmPassword: confirmOwnerPassword
        }
      });
      setCurrentOwnerPassword("");
      setNewOwnerPassword("");
      setConfirmOwnerPassword("");
      if (!res.ok) {
        setError(res.error ?? "Password change failed.");
        return;
      }
      setGrantIssuedScope(null);
      setRecoveryCodes([]);
      setSessions([]);
      setSecurityEvents([]);
      setNotice("Master Owner password updated. All previous sessions and action grants were revoked.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Password change failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRegenerateCodes(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await authorizeOwnerSecurityAction();
      const res = await apiRequest<{ recoveryCodes: string[] }>("/auth/owner/recovery-codes/regenerate", {
        body: { currentPassword: recoveryReauthPassword }
      });
      setRecoveryReauthPassword("");
      if (!res.ok || !res.data?.recoveryCodes) {
        setError(res.error ?? "Could not regenerate recovery codes.");
        return;
      }
      setRecoveryCodes(res.data.recoveryCodes);
      setNotice("10 new single-use offline recovery codes generated. Save them offline and clear this display.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not generate recovery codes.");
    } finally {
      setBusy(false);
    }
  }

  async function handleChangePin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!/^\d{6,12}$/.test(changePin) || changePin !== confirmChangePin) {
      setError("Enter matching new PINs containing 6–12 digits.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await authorizeOwnerSecurityAction();
      const res = await apiRequest("/auth/owner/security-pin/change", {
        body: { pin: changePin, confirmPin: confirmChangePin, password: changePinPassword }
      });
      if (!res.ok) {
        setError(res.error ?? "PIN change failed.");
        return;
      }
      setGrantIssuedScope(null);
      setRecoveryCodes([]);
      setNotice("Security PIN rotated and previous unused action grants invalidated.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "PIN change failed.");
    } finally {
      setChangePin("");
      setConfirmChangePin("");
      setChangePinPassword("");
      setBusy(false);
    }
  }

  async function handleLoadSessions() {
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<{ sessions: OwnerSession[] }>("/auth/owner/security/sessions");
      if (!res.ok) {
        setError(res.error ?? "Could not load sessions.");
        return;
      }
      setSessions(res.data?.sessions ?? []);
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeSession(sessionId: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await authorizeOwnerSecurityAction();
      const res = await apiRequest(`/auth/owner/security/sessions/${sessionId}/revoke`, { body: {} });
      if (!res.ok) {
        setError(res.error ?? "Session revocation failed.");
        return;
      }
      setNotice("Selected session revoked.");
      await handleLoadSessions();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Session revocation failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleLoadAudit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await authorizeOwnerSecurityAction();
      const res = await apiRequest<{ events: OwnerSecurityEvent[] }>("/auth/owner/security/audit", {
        body: {}
      });
      if (!res.ok) {
        setError(res.error ?? "Could not load security history.");
        return;
      }
      setSecurityEvents(res.data?.events ?? []);
      setNotice("Master Owner security audit log loaded.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load security history.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-gold">Master Owner Administration</p>
          <h1>Owner Account &amp; Security Management</h1>
          <p className="view-subtitle">
            Signed in as <strong>{ownerIdentity?.identity.email ?? user.email}</strong> (`master_owner`). Sensitive mutations require password reauthentication and a single-use Security PIN grant.
          </p>
        </div>
      </header>

      {error && <div className="alert-error" role="alert">{error}</div>}
      {notice && <div className="alert-success" role="status">{notice}</div>}

      {!pinCreated ? (
        <section className="panel-card">
          <h2>Configure Your Master Owner Security PIN</h2>
          <p className="muted-text">
            Set a separate 6–12 digit PIN before authorizing administrative operations. The PIN is Argon2id-hashed and never stored in browser storage.
          </p>
          <form className="form-stack" onSubmit={handleCreatePin}>
            <div className="grid-2">
              <div className="field-group">
                <label htmlFor="mo-pin">Security PIN (6–12 digits)</label>
                <input
                  id="mo-pin"
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]{6,12}"
                  minLength={6}
                  maxLength={12}
                  required
                  value={pin}
                  onChange={e => setPin(e.target.value)}
                />
              </div>
              <div className="field-group">
                <label htmlFor="mo-pin-confirm">Confirm Security PIN</label>
                <input
                  id="mo-pin-confirm"
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]{6,12}"
                  minLength={6}
                  maxLength={12}
                  required
                  value={confirmPin}
                  onChange={e => setConfirmPin(e.target.value)}
                />
              </div>
            </div>
            <div className="field-group">
              <label htmlFor="mo-setup-pw">Re-enter Master Owner password</label>
              <input
                id="mo-setup-pw"
                type="password"
                minLength={12}
                maxLength={128}
                required
                value={setupPassword}
                onChange={e => setSetupPassword(e.target.value)}
              />
            </div>
            <button type="submit" className="btn-primary-gold" disabled={busy}>
              Create Master Owner Security PIN
            </button>
          </form>
        </section>
      ) : (
        <>
          <section className="panel-card">
            <h2>Verified Owner Identity &amp; Contact Governance</h2>
            <div className="grid-2 top-gap">
              <div className="list-row-vertical">
                <div className="section-title-row">
                  <strong>Primary Email Address</strong>
                  <span className={`status-label ${ownerIdentity?.identity.emailVerifiedAt ? "status-active" : "status-paused"}`}>
                    {ownerIdentity?.identity.emailVerifiedAt ? "Verified" : "Unverified"}
                  </span>
                </div>
                <span>{ownerIdentity?.identity.email ?? user.email}</span>
                <small className="muted-text">
                  {ownerIdentity?.identity.emailVerifiedAt
                    ? `Verified ${formatDateTime(ownerIdentity.identity.emailVerifiedAt)}`
                    : "Email delivery provider must be configured to send verification OTPs."}
                </small>
              </div>
              <div className="list-row-vertical">
                <div className="section-title-row">
                  <strong>Security Phone Number</strong>
                  <span className={`status-label ${ownerIdentity?.identity.phoneVerifiedAt ? "status-active" : ""}`}>
                    {ownerIdentity?.identity.phoneVerifiedAt ? "Verified" : "Not Set"}
                  </span>
                </div>
                <span>{ownerIdentity?.identity.phoneNumber ?? "No verified phone registered"}</span>
                <small className="muted-text">
                  {ownerIdentity?.identity.phoneVerifiedAt
                    ? `Verified ${formatDateTime(ownerIdentity.identity.phoneVerifiedAt)}`
                    : "Configure an SMS delivery provider to verify and attach a phone number."}
                </small>
              </div>
            </div>

            {(!ownerIdentity?.delivery.emailConfigured || !ownerIdentity?.delivery.smsConfigured) && (
              <div className="dev-status-banner top-gap">
                <strong>Delivery Provider Status:</strong>{" "}
                Email OTP: {ownerIdentity?.delivery.emailConfigured ? "Configured" : "Not Configured"} ·{" "}
                SMS OTP: {ownerIdentity?.delivery.smsConfigured ? "Configured" : "Not Configured"}.
                Contact replacements never bypass OTP verification.
              </div>
            )}
          </section>

          <div className="two-col-layout">
            <section className="panel-card">
              <h2>Action Authorization &amp; Scoped PIN Grants</h2>
              <div className="field-group">
                <label htmlFor="mo-action-pin">Action authorization PIN (6–12 digits)</label>
                <input
                  id="mo-action-pin"
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]{6,12}"
                  minLength={6}
                  maxLength={12}
                  autoComplete="off"
                  value={securityActionPin}
                  onChange={e => setSecurityActionPin(e.target.value)}
                  placeholder="Enter Security PIN before saving sensitive changes"
                />
              </div>

              <hr className="hairline-divider" />

              <h3>Issue Scoped Single-Use Grant</h3>
              <form className="form-stack" onSubmit={handleVerifyScopePin}>
                <div className="field-group">
                  <label htmlFor="mo-verify-pin">Security PIN</label>
                  <input
                    id="mo-verify-pin"
                    type="password"
                    inputMode="numeric"
                    pattern="[0-9]{6,12}"
                    minLength={6}
                    maxLength={12}
                    required
                    value={verifyPin}
                    onChange={e => setVerifyPin(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="mo-grant-scope">Authorization scope</label>
                  <select
                    id="mo-grant-scope"
                    value={grantScope}
                    onChange={e => {
                      setGrantScope(e.target.value);
                      setGrantIssuedScope(null);
                    }}
                  >
                    <option value="owner.security.manage">owner.security.manage — Owner security management</option>
                    <option value="platform.settings.manage">platform.settings.manage — Platform settings</option>
                    <option value="accounts.manage">accounts.manage — Account administration</option>
                    <option value="organizations.manage">organizations.manage — Organization administration</option>
                    <option value="monitoring.manage">monitoring.manage — Monitoring administration</option>
                    <option value="billing.manage">billing.manage — Billing administration</option>
                    <option value="data_access.manage">data_access.manage — Data access administration</option>
                  </select>
                </div>
                <button type="submit" className="btn-primary-blue" disabled={busy}>
                  Verify PIN &amp; Issue Scoped Grant
                </button>
              </form>
              {grantIssuedScope && (
                <div className="alert-success top-gap">
                  Active grant issued for <code>{grantIssuedScope}</code>.
                </div>
              )}

              <hr className="hairline-divider" />

              <h3>Change Verified Email Address</h3>
              <form className="form-stack" onSubmit={handleRequestEmailChange}>
                <div className="field-group">
                  <label htmlFor="mo-email-new">Replacement email address</label>
                  <input
                    id="mo-email-new"
                    type="email"
                    required
                    value={nextOwnerEmail}
                    onChange={e => setNextOwnerEmail(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="mo-email-pw">Master Owner password</label>
                  <input
                    id="mo-email-pw"
                    type="password"
                    minLength={12}
                    maxLength={128}
                    required
                    value={emailChangePassword}
                    onChange={e => setEmailChangePassword(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn-secondary-sm" disabled={busy}>
                  Request Email OTP (Uses Action PIN)
                </button>
              </form>
              {emailChallengeId && (
                <form className="form-stack top-gap" onSubmit={handleConfirmEmailChange}>
                  <div className="field-group">
                    <label htmlFor="mo-email-otp">6-digit email confirmation code</label>
                    <input
                      id="mo-email-otp"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      required
                      value={emailOtpCode}
                      onChange={e => setEmailOtpCode(e.target.value)}
                    />
                  </div>
                  <button type="submit" className="btn-primary-gold" disabled={busy}>
                    Confirm &amp; Activate New Email
                  </button>
                </form>
              )}

              <hr className="hairline-divider" />

              <h3>Change Verified Phone Number</h3>
              <form className="form-stack" onSubmit={handleRequestPhoneChange}>
                <div className="field-group">
                  <label htmlFor="mo-phone-new">Replacement phone (E.164, e.g. +14155552671)</label>
                  <input
                    id="mo-phone-new"
                    type="tel"
                    required
                    value={nextOwnerPhone}
                    onChange={e => setNextOwnerPhone(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="mo-phone-pw">Master Owner password</label>
                  <input
                    id="mo-phone-pw"
                    type="password"
                    minLength={12}
                    maxLength={128}
                    required
                    value={phoneChangePassword}
                    onChange={e => setPhoneChangePassword(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn-secondary-sm" disabled={busy}>
                  Request SMS OTP (Uses Action PIN)
                </button>
              </form>
              {phoneChallengeId && (
                <form className="form-stack top-gap" onSubmit={handleConfirmPhoneChange}>
                  <div className="field-group">
                    <label htmlFor="mo-phone-otp">6-digit SMS OTP</label>
                    <input
                      id="mo-phone-otp"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      required
                      value={phoneOtpCode}
                      onChange={e => setPhoneOtpCode(e.target.value)}
                    />
                  </div>
                  <button type="submit" className="btn-primary-gold" disabled={busy}>
                    Confirm &amp; Activate Phone Number
                  </button>
                </form>
              )}

              <hr className="hairline-divider" />

              <h3>Lost-Contact Identity Recovery</h3>
              <p className="muted-text">
                Use when old email or phone access is lost. Consumes an offline recovery code, revokes other sessions, and requires verifying the replacement contact.
              </p>
              <form className="form-stack" onSubmit={handleRequestLostContact}>
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="mo-lost-ch">Channel to replace</label>
                    <select
                      id="mo-lost-ch"
                      value={lostChannel}
                      onChange={e => setLostChannel(e.target.value as "email" | "phone")}
                    >
                      <option value="email">Primary Email</option>
                      <option value="phone">Security Phone</option>
                    </select>
                  </div>
                  <div className="field-group">
                    <label htmlFor="mo-lost-target">New verified {lostChannel}</label>
                    <input
                      id="mo-lost-target"
                      type="text"
                      required
                      value={lostNewContact}
                      onChange={e => setLostNewContact(e.target.value)}
                    />
                  </div>
                </div>
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="mo-lost-rc">48-char offline recovery code</label>
                    <input
                      id="mo-lost-rc"
                      type="password"
                      minLength={48}
                      maxLength={48}
                      pattern="[a-f0-9]{48}"
                      required
                      value={lostRecoveryCode}
                      onChange={e => setLostRecoveryCode(e.target.value)}
                    />
                  </div>
                  <div className="field-group">
                    <label htmlFor="mo-lost-pw">Master Owner password</label>
                    <input
                      id="mo-lost-pw"
                      type="password"
                      minLength={12}
                      maxLength={128}
                      required
                      value={lostPassword}
                      onChange={e => setLostPassword(e.target.value)}
                    />
                  </div>
                </div>
                <button type="submit" className="btn-ghost-light" disabled={busy}>
                  Initiate Lost-Contact Recovery (Uses Action PIN)
                </button>
              </form>
              {lostChallengeId && (
                <form className="form-stack top-gap" onSubmit={handleConfirmLostContact}>
                  <div className="field-group">
                    <label htmlFor="mo-lost-otp">6-digit verification code sent to new contact</label>
                    <input
                      id="mo-lost-otp"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      required
                      value={lostOtpCode}
                      onChange={e => setLostOtpCode(e.target.value)}
                    />
                  </div>
                  <button type="submit" className="btn-primary-gold" disabled={busy}>
                    Complete Lost-Contact Replacement
                  </button>
                </form>
              )}
            </section>

            <section className="panel-card">
              <h2>Credential, PIN &amp; Session Lifecycle</h2>
              <form className="form-stack" onSubmit={handleChangePassword}>
                <h3>Change Master Owner Password</h3>
                <div className="field-group">
                  <label htmlFor="mo-cur-pw">Current password</label>
                  <input
                    id="mo-cur-pw"
                    type="password"
                    minLength={12}
                    maxLength={128}
                    required
                    value={currentOwnerPassword}
                    onChange={e => setCurrentOwnerPassword(e.target.value)}
                  />
                </div>
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="mo-new-pw">New password</label>
                    <input
                      id="mo-new-pw"
                      type="password"
                      minLength={12}
                      maxLength={128}
                      required
                      value={newOwnerPassword}
                      onChange={e => setNewOwnerPassword(e.target.value)}
                    />
                  </div>
                  <div className="field-group">
                    <label htmlFor="mo-conf-pw">Confirm password</label>
                    <input
                      id="mo-conf-pw"
                      type="password"
                      minLength={12}
                      maxLength={128}
                      required
                      value={confirmOwnerPassword}
                      onChange={e => setConfirmOwnerPassword(e.target.value)}
                    />
                  </div>
                </div>
                <button type="submit" className="btn-primary-blue" disabled={busy}>
                  Change Password (Uses Action PIN)
                </button>
              </form>

              <hr className="hairline-divider" />

              <form className="form-stack" onSubmit={handleChangePin}>
                <h3>Rotate Security PIN</h3>
                <div className="grid-2">
                  <div className="field-group">
                    <label htmlFor="mo-ch-pin">New PIN (6–12 digits)</label>
                    <input
                      id="mo-ch-pin"
                      type="password"
                      inputMode="numeric"
                      pattern="[0-9]{6,12}"
                      minLength={6}
                      maxLength={12}
                      required
                      value={changePin}
                      onChange={e => setChangePin(e.target.value)}
                    />
                  </div>
                  <div className="field-group">
                    <label htmlFor="mo-ch-pin2">Confirm new PIN</label>
                    <input
                      id="mo-ch-pin2"
                      type="password"
                      inputMode="numeric"
                      pattern="[0-9]{6,12}"
                      minLength={6}
                      maxLength={12}
                      required
                      value={confirmChangePin}
                      onChange={e => setConfirmChangePin(e.target.value)}
                    />
                  </div>
                </div>
                <div className="field-group">
                  <label htmlFor="mo-ch-pin-pw">Re-enter Master Owner password</label>
                  <input
                    id="mo-ch-pin-pw"
                    type="password"
                    minLength={12}
                    maxLength={128}
                    required
                    value={changePinPassword}
                    onChange={e => setChangePinPassword(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn-ghost-light" disabled={busy}>
                  Change Security PIN (Uses Action PIN)
                </button>
              </form>

              <hr className="hairline-divider" />

              <form className="form-stack" onSubmit={handleRegenerateCodes}>
                <h3>Offline Recovery Codes</h3>
                <div className="field-group">
                  <label htmlFor="mo-rec-reauth">Re-enter Master Owner password</label>
                  <input
                    id="mo-rec-reauth"
                    type="password"
                    minLength={12}
                    maxLength={128}
                    required
                    value={recoveryReauthPassword}
                    onChange={e => setRecoveryReauthPassword(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn-primary-gold" disabled={busy}>
                  Generate 10 New Recovery Codes (Uses Action PIN)
                </button>
              </form>

              {recoveryCodes.length > 0 && (
                <div className="token-reveal-box top-gap">
                  <p><strong>Save these codes offline now. Displayed once only:</strong></p>
                  <ol className="recovery-code-list">
                    {recoveryCodes.map(code => (
                      <li key={code}><code>{code}</code></li>
                    ))}
                  </ol>
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    onClick={() => setRecoveryCodes([])}
                  >
                    Clear Displayed Codes
                  </button>
                </div>
              )}

              <hr className="hairline-divider" />

              <h3>Active Owner Sessions</h3>
              <button type="button" className="btn-secondary-sm" onClick={handleLoadSessions} disabled={busy}>
                Load Active Sessions
              </button>
              {sessions.length > 0 && (
                <div className="workspace-list top-gap">
                  {sessions.map(session => (
                    <div className="list-row-vertical" key={session.id}>
                      <div className="section-title-row">
                        <strong>{session.current ? "Current device session" : "Secondary login session"}</strong>
                        <span className={`status-label ${session.current ? "status-active" : ""}`}>
                          {session.current ? "Current" : "Active"}
                        </span>
                      </div>
                      <div className="meta-inline">
                        <span className="mono-num">Seen {formatDateTime(session.last_seen_at)}</span>
                        <span aria-hidden="true">·</span>
                        <span className="mono-num">Expires {formatDateTime(session.expires_at)}</span>
                      </div>
                      {session.user_agent && <small className="muted-text">{session.user_agent}</small>}
                      {!session.current && (
                        <button
                          type="button"
                          className="btn-danger-sm"
                          disabled={busy}
                          onClick={() => handleRevokeSession(session.id)}
                        >
                          Revoke Session (Uses Action PIN)
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <section className="panel-card">
            <div className="section-title-row">
              <h2>Owner Security Audit Log</h2>
              <form onSubmit={handleLoadAudit}>
                <button type="submit" className="btn-secondary-sm" disabled={busy}>
                  Load Audit Log (Uses Action PIN)
                </button>
              </form>
            </div>
            {securityEvents.length === 0 ? (
              <p className="muted-text">
                Enter your Action authorization PIN above and click Load Audit Log to inspect Owner security and identity events.
              </p>
            ) : (
              <div className="workspace-list">
                {securityEvents.map(item => (
                  <div className="list-row" key={item.id}>
                    <div>
                      <strong>{item.action.replace(/\./g, " · ")}</strong>
                      <div className="meta-inline">
                        <span>{item.target_type || "owner_account"}</span>
                        <span aria-hidden="true">·</span>
                        <span>{item.outcome}</span>
                      </div>
                    </div>
                    <span className="mono-num muted-text">{formatDateTime(item.created_at)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      <section className="panel-card">
        <h2>Platform Governance Scope Matrix</h2>
        <p className="muted-text">
          All administrative endpoints enforce backend single-use PIN grants matching these scopes before actions are exposed.
        </p>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Module</th>
                <th>Required PIN Scope</th>
                <th>Implementation Status</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {GOVERNANCE_MODULES.map(mod => (
                <tr key={mod.scope}>
                  <td><strong>{mod.area}</strong></td>
                  <td><code>{mod.scope}</code></td>
                  <td><span className="status-label">{mod.status}</span></td>
                  <td className="muted-text">{mod.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
