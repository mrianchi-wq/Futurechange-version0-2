import { FormEvent, useCallback, useEffect, useState } from "react";
import { apiRequest, formatDateTime, type ApiSessionUser, type AppView } from "../lib/api";
import { ShieldKeyIcon } from "./Icons";

type MasterOwnerAdminViewProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onAuthenticated: (user: ApiSessionUser) => Promise<void> | void;
  onSwitchToOwnerPortal: () => Promise<void> | void;
  onNavigate: (view: AppView) => void;
};

type OwnerAccessTab = "signin" | "enroll" | "recover";

type OwnerEnrollmentStatus = {
  ownerEnrolled: boolean;
  ownerEmailMasked: string | null;
  setupTokenRequired: boolean;
  enrollmentAvailable: boolean;
  emailDeliveryConfigured: boolean;
  smsDeliveryConfigured: boolean;
};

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

type OwnerFinanceOverview = {
  gateway_mode: "sandbox" | "live";
  live_provider_configured: boolean;
  bank_verification_configured: boolean;
  payout_provider_configured: boolean;
  provider_readiness: {
    credentialsConfigured: boolean;
    sourceAccountConfigured: boolean;
    webhookSecretConfigured: boolean;
    payoutActivationEnabled: boolean;
    validationActivationEnabled: boolean;
  };
  metrics: {
    total_verified_payments_paise: number;
    total_verified_payments_count: number;
    subscription_revenue_paise: number;
    failed_transactions_count: number;
    pending_transactions_count: number;
    active_paid_subscribers_count: number;
    verified_subscription_payments_count: number;
    pending_subscription_payments_count: number;
    open_fraud_alerts_count: number;
    ledger_balanced: boolean;
  };
  recent_payments: Array<{
    id: string;
    user_email: string;
    order_kind: string;
    plan_code: string | null;
    amount_paise: number;
    status: string;
    provider: string;
    provider_order_id: string;
    provider_payment_id: string | null;
    verified_at: string | null;
    failure_reason: string | null;
    created_at: string;
  }>;
};

type OwnerBusinessAccounts = {
  bank_accounts: Array<{
    id: string; account_holder_name: string; ifsc_code: string; bank_name: string;
    masked_account_number: string; verification_status: string; is_primary: boolean;
  }>;
  upi_accounts: Array<{
    id: string; upi_id: string; account_holder_name: string;
    verification_status: string; is_primary: boolean;
  }>;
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
    status: "Overview Active · Billing Controls Pending",
    detail: "Provider-confirmed payment metrics, pending/failed payment reporting, and recent transaction oversight are available. Refund and billing mutations remain separately gated."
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
  onSwitchToOwnerPortal,
  onNavigate
}: MasterOwnerAdminViewProps) {
  // Unauthenticated private portal state
  const [accessTab, setAccessTab] = useState<OwnerAccessTab>("signin");
  const [enrollmentStatus, setEnrollmentStatus] = useState<OwnerEnrollmentStatus>({
    ownerEnrolled: false,
    ownerEmailMasked: null,
    setupTokenRequired: false,
    enrollmentAvailable: false,
    emailDeliveryConfigured: false,
    smsDeliveryConfigured: false
  });
  const [statusLoaded, setStatusLoaded] = useState(false);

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
  const [enrollmentRecoveryCodes, setEnrollmentRecoveryCodes] = useState<string[]>([]);

  // Offline recovery state
  const [recEmail, setRecEmail] = useState("");
  const [recOtpCode, setRecOtpCode] = useState("");
  const [recOtpRequested, setRecOtpRequested] = useState(false);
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
  const [financeOverview, setFinanceOverview] = useState<OwnerFinanceOverview | null>(null);
  const [financeLoading, setFinanceLoading] = useState(false);
  const [financeError, setFinanceError] = useState<string | null>(null);
  const [businessAccounts, setBusinessAccounts] = useState<OwnerBusinessAccounts | null>(null);
  const [businessAccountsLoading, setBusinessAccountsLoading] = useState(false);
  const [businessAccountHolder, setBusinessAccountHolder] = useState("");
  const [businessAccountNumber, setBusinessAccountNumber] = useState("");
  const [businessIfsc, setBusinessIfsc] = useState("");
  const [businessUpi, setBusinessUpi] = useState("");
  const [businessAccountType, setBusinessAccountType] = useState<"bank" | "upi">("bank");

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
      setEnrollmentRecoveryCodes([]);
      apiRequest<OwnerEnrollmentStatus>("/auth/owner/enrollment/status")
        .then(res => {
          if (res.ok && res.data) {
            setEnrollmentStatus(res.data);
            setStatusLoaded(true);
            setAccessTab(res.data.ownerEnrolled ? "signin" : "enroll");
          }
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
      const payload: Record<string, string> = { email: enrollEmail };
      if (enrollSetupToken.trim()) {
        payload.setupToken = enrollSetupToken.trim();
      }
      const res = await apiRequest<{ sent: boolean }>("/auth/owner/enrollment/request-code", {
        body: payload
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
    if (enrollmentStatus.setupTokenRequired && enrollSetupToken.trim().length < 32) {
      setError("Enter the 32+ character deployment setup token.");
      return;
    }
    setBusy(true);
    try {
      const payload: Record<string, string> = {
        displayName: enrollName,
        email: enrollEmail,
        password: enrollPassword,
        initialPin: enrollPin,
        confirmInitialPin: enrollConfirmPin
      };
      if (enrollSetupToken.trim()) {
        payload.setupToken = enrollSetupToken.trim();
      }
      if (enrollEmailCode.trim()) {
        payload.emailVerificationCode = enrollEmailCode.trim();
      }
      const res = await apiRequest<{
        user: ApiSessionUser;
        emailVerified: boolean;
        recoveryCodes?: string[];
      }>("/auth/owner/setup", {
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
      if (Array.isArray(res.data.recoveryCodes) && res.data.recoveryCodes.length > 0) {
        setEnrollmentRecoveryCodes(res.data.recoveryCodes);
      }
      setEnrollmentStatus(prev => ({
        ...prev,
        ownerEnrolled: true,
        enrollmentAvailable: false
      }));
      await onAuthenticated(res.data.user);
      setNotice("One-time Master Owner enrollment completed. Save your 10 offline recovery codes below now.");
    } finally {
      setBusy(false);
    }
  }

  async function handleOfflineRecover(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (!recOtpRequested) {
      setBusy(true);
      try {
        const res = await apiRequest<{ sent: boolean; message?: string }>("/auth/owner/password/recovery/request", {
          body: { email: recEmail.trim() }
        });
        if (!res.ok) {
          setError(res.error ?? "Could not request the Master Owner email OTP.");
          return;
        }
        setRecOtpRequested(true);
        setNotice("If this is the email registered to the existing Master Owner account, an OTP has been sent. Check your inbox and spam folder.");
      } finally {
        setBusy(false);
      }
      return;
    }
    if (recNewPassword !== recConfirmPassword) {
      setError("New passwords must match.");
      return;
    }
    setBusy(true);
    try {
      const res = await apiRequest("/auth/owner/password/recovery/verify", {
        body: {
          email: recEmail.trim(),
          code: recOtpCode.trim(),
          newPassword: recNewPassword,
          confirmPassword: recConfirmPassword
        }
      });
      if (!res.ok) {
        setError(res.error ?? "Owner account recovery could not be completed.");
        return;
      }
      setRecOtpCode("");
      setRecNewPassword("");
      setRecConfirmPassword("");
      setRecOtpRequested(false);
      const meRes = await apiRequest<{ user: ApiSessionUser }>("/auth/me");
      if (meRes.ok && meRes.data?.user) {
        await onAuthenticated(meRes.data.user);
      }
      setNotice("Master Owner password recovered. Previous sessions were revoked.");
    } finally {
      setBusy(false);
    }
  }

  if (!user) {
    const enrollmentOpen = statusLoaded && !enrollmentStatus.ownerEnrolled;

    return (
      <div className="view-stack">
        <header className="view-header">
          <div>
            <p className="kicker-gold">
              {enrollmentOpen ? "One-Time Master Owner Setup" : "Private Administrative Entry"}
            </p>
            <h1>{enrollmentOpen ? "Master Owner Enrollment" : "Master Owner Sign In"}</h1>
            <p className="view-subtitle">
              {enrollmentOpen
                ? "Independent one-time Master Owner enrollment. You do not need an ordinary customer account. Enrollment permanently locks once finished."
                : "Dedicated owner authentication separate from ordinary customer sign-in. Enrollment is permanently locked."}
            </p>
          </div>
          <button type="button" className="btn-secondary-sm" onClick={() => onNavigate("settings")}>
            Back to Settings
          </button>
        </header>

        {apiOnline === false && (
          <div className="dev-status-banner">
            <strong>Backend Not Connected:</strong> Master Owner authentication and enrollment require a live PostgreSQL + Fastify API server.
          </div>
        )}

        {error && <div className="alert-error" role="alert">{error}</div>}
        {notice && <div className="alert-success" role="status">{notice}</div>}

        <div className="two-col-layout">
          <section className="panel-card">
            {enrollmentOpen ? (
              <div className="segmented-tabs" role="tablist" aria-label="Master Owner enrollment">
                <button type="button" className="seg-active" onClick={() => setAccessTab("enroll")}>
                  One-Time Enrollment
                </button>
              </div>
            ) : (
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
                  className={accessTab === "recover" ? "seg-active" : ""}
                  onClick={() => setAccessTab("recover")}
                >
                  Offline Recovery
                </button>
              </div>
            )}

            {!enrollmentOpen && accessTab === "signin" && (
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
                {enrollmentStatus.emailDeliveryConfigured && (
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

            {enrollmentOpen && (
              <form className="form-stack" onSubmit={handleEnrollOwner}>
                <p className="muted-text">
                  Create your dedicated Master Owner credentials (password, 6–12 digit Security PIN, and 10 single-use offline recovery codes generated on completion). Never create or use a customer account for Master Owner access.
                </p>
                {!enrollmentStatus.enrollmentAvailable && (
                  <div className="dev-status-banner">
                    <strong>Deployment Token Required:</strong> Set `OWNER_SETUP_TOKEN` (minimum 32 characters) in server secrets before completing production enrollment.
                  </div>
                )}
                {!enrollmentStatus.setupTokenRequired && enrollmentStatus.enrollmentAvailable && (
                  <div className="dev-status-banner">
                    <strong>Private Preview Enrollment Open:</strong> Tokenless first-run enrollment is enabled in this private non-production preview until the first Master Owner is enrolled.
                  </div>
                )}
                {!enrollmentStatus.emailDeliveryConfigured && (
                  <div className="dev-status-banner">
                    <strong>Recovery Method:</strong> 10 single-use offline recovery codes will be generated automatically when enrollment completes. Configure an email/SMS provider later if you also want OTP verification.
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
                    <label htmlFor="mo-enroll-email">Dedicated Master Owner email</label>
                    <input
                      id="mo-enroll-email"
                      type="email"
                      required
                      value={enrollEmail}
                      onChange={e => setEnrollEmail(e.target.value)}
                    />
                  </div>
                </div>
                {enrollmentStatus.setupTokenRequired && (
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
                )}
                {enrollmentStatus.emailDeliveryConfigured && (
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
                        disabled={
                          busy ||
                          !enrollEmail ||
                          (enrollmentStatus.setupTokenRequired && enrollSetupToken.length < 32)
                        }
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
                <button type="submit" className="btn-primary-gold" disabled={busy || !enrollmentStatus.enrollmentAvailable}>
                  {busy ? "Enrolling..." : "Complete One-Time Owner Enrollment"}
                </button>
              </form>
            )}

            {!enrollmentOpen && accessTab === "recover" && (
              <form className="form-stack" onSubmit={handleOfflineRecover}>
                <p className="muted-text">
                  Recover the existing Master Owner account using a one-time code sent to its registered email. This does not create or replace an owner account.
                </p>
                {enrollmentStatus.ownerEmailMasked && (
                  <p className="status-label">Registered email on file: {enrollmentStatus.ownerEmailMasked}</p>
                )}
                {!enrollmentStatus.ownerEmailMasked && (
                  <p className="muted-text">The registered email could not be displayed. Enter the email you used when the existing Master Owner account was enrolled.</p>
                )}
                <div className="field-group">
                  <label htmlFor="mo-rec-email">Master Owner email</label>
                  <input
                    id="mo-rec-email"
                    type="email"
                    required
                    autoComplete="email"
                    value={recEmail}
                    onChange={e => setRecEmail(e.target.value)}
                    disabled={recOtpRequested}
                  />
                </div>
                {recOtpRequested && (
                  <>
                    <div className="field-group">
                      <label htmlFor="mo-rec-otp">Six-digit email verification code</label>
                      <input
                        id="mo-rec-otp"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        required
                        minLength={6}
                        maxLength={6}
                        pattern="[0-9]{6}"
                        value={recOtpCode}
                        onChange={e => setRecOtpCode(e.target.value)}
                      />
                    </div>
                    <div className="grid-2">
                      <div className="field-group">
                        <label htmlFor="mo-rec-pw">New password (12–128 characters)</label>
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
                        <label htmlFor="mo-rec-pw2">Confirm new password</label>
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
                  </>
                )}
                <button type="submit" className="btn-primary-blue" disabled={busy}>
                  {busy ? "Please wait…" : recOtpRequested ? "Verify OTP & Set New Password" : "Send Recovery OTP"}
                </button>
                {recOtpRequested && (
                  <button type="button" className="btn-secondary-sm" disabled={busy} onClick={() => {
                    setRecOtpRequested(false);
                    setRecOtpCode("");
                    setRecNewPassword("");
                    setRecConfirmPassword("");
                    setNotice("You can request a new code or correct the email address.");
                  }}>
                    Change email / request another code
                  </button>
                )}
              </form>
            )}
          </section>

          <aside className="panel-card">
            <h3>Master Owner Security Controls</h3>
            <ul className="plain-list">
              <li>Completely independent of ordinary customer registration and workspaces.</li>
              <li>Separate private authentication route (`/auth/owner/login`) rejected on ordinary login.</li>
              <li>Single-owner database uniqueness permanently blocks duplicate Master Owner enrollment.</li>
              <li>Personal password, 6–12 digit Security PIN, and 10 offline recovery codes are created during one-time enrollment and never stored in plaintext.</li>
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
            <h2>Master Owner Session Kept Separate</h2>
            <p className="muted-text">
              You are currently signed in to an ordinary customer account ({user.email}). Customer and Master Owner sessions are never mixed. Sign out of the customer session before opening private Master Owner sign-in or enrollment.
            </p>
          </div>
        </div>
        <div className="action-row">
          <button
            type="button"
            className="btn-primary-gold"
            disabled={busy}
            onClick={() => onSwitchToOwnerPortal()}
          >
            Sign Out &amp; Switch to Master Owner Access
          </button>
          <button type="button" className="btn-primary-blue" onClick={() => onNavigate("individual")}>
            Return to Career Dashboard
          </button>
        </div>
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

  async function handleLoadFinanceOverview() {
    setFinanceLoading(true);
    setFinanceError(null);
    try {
      const res = await apiRequest<OwnerFinanceOverview>("/owner/finance/overview");
      if (!res.ok || !res.data) {
        setFinanceError(res.error ?? "Could not load the financial verification report.");
        return;
      }
      setFinanceOverview(res.data);
    } finally {
      setFinanceLoading(false);
    }
  }

  async function handleLoadBusinessAccounts() {
    setBusinessAccountsLoading(true);
    setError(null);
    try {
      const res = await apiRequest<OwnerBusinessAccounts>("/finance/dashboard");
      if (!res.ok || !res.data) {
        setError(res.error ?? "Could not load the Master Owner business payout details.");
        return;
      }
      setBusinessAccounts({
        bank_accounts: res.data.bank_accounts ?? [],
        upi_accounts: res.data.upi_accounts ?? []
      });
    } finally {
      setBusinessAccountsLoading(false);
    }
  }

  async function handleSaveBusinessAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await authorizeOwnerSecurityAction();
      const res = businessAccountType === "bank"
        ? await apiRequest("/finance/bank-accounts", {
            body: {
              accountHolderName: businessAccountHolder,
              accountNumber: businessAccountNumber,
              ifscCode: businessIfsc,
              isPrimary: true
            }
          })
        : await apiRequest("/finance/upi-accounts", {
            body: {
              accountHolderName: businessAccountHolder,
              upiId: businessUpi,
              isPrimary: true
            }
          });
      if (!res.ok) {
        setError(res.error ?? "Business payout details could not be saved.");
        return;
      }
      setBusinessAccountNumber("");
      setBusinessUpi("");
      setBusinessIfsc("");
      setNotice("Business payout details saved. Provider ownership verification and live payout connection are still separate steps.");
      await handleLoadBusinessAccounts();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Business payout details could not be saved.");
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

      {enrollmentRecoveryCodes.length > 0 && (
        <section className="panel-card" aria-label="Initial Master Owner recovery codes">
          <h2>Save Your 10 One-Time Recovery Codes Offline Now</h2>
          <p className="muted-text">
            These codes were generated during enrollment. Each 48-character code works once to recover Master Owner access or replace a lost contact channel. They are shown only once and cannot be retrieved again.
          </p>
          <div className="token-reveal-box top-gap">
            <ol className="recovery-code-list">
              {enrollmentRecoveryCodes.map(code => (
                <li key={code}><code>{code}</code></li>
              ))}
            </ol>
            <div className="action-row">
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => setEnrollmentRecoveryCodes([])}
              >
                I Saved These Offline — Clear Display
              </button>
            </div>
          </div>
        </section>
      )}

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

      {pinCreated && user.role === "master_owner" && (
        <section className="panel-card">
          <div className="section-title-row">
            <div>
              <h2>Financial Verification &amp; Subscription Report</h2>
              <p className="muted-text">Payment figures come from FutureChange's backend ledger and provider-verification records—not user screenshots or claims.</p>
            </div>
            <button type="button" className="btn-secondary-sm" onClick={handleLoadFinanceOverview} disabled={financeLoading}>
              {financeLoading ? "Loading…" : "Refresh Report"}
            </button>
          </div>
          {financeError && <div className="alert-error" role="alert">{financeError}</div>}
          {!financeOverview ? (
            <p className="muted-text">Load the report to inspect verified subscriptions, payments awaiting provider confirmation, failures, and recent transactions.</p>
          ) : (
            <>
              <div className="grid-2 top-gap">
                <div className="list-row-vertical">
                  <strong>Currently active paid subscribers</strong>
                  <span className="mono-num">{financeOverview.metrics.active_paid_subscribers_count}</span>
                </div>
                <div className="list-row-vertical">
                  <strong>Verified subscription payments</strong>
                  <span className="mono-num">{financeOverview.metrics.verified_subscription_payments_count}</span>
                </div>
                <div className="list-row-vertical">
                  <strong>Pending subscription payments</strong>
                  <span className="mono-num">{financeOverview.metrics.pending_subscription_payments_count}</span>
                </div>
                <div className="list-row-vertical">
                  <strong>All verified payment records</strong>
                  <span className="mono-num">{financeOverview.metrics.total_verified_payments_count}</span>
                </div>
                <div className="list-row-vertical">
                  <strong>Transactions awaiting confirmation</strong>
                  <span className="mono-num">{financeOverview.metrics.pending_transactions_count}</span>
                </div>
                <div className="list-row-vertical">
                  <strong>Failed transactions</strong>
                  <span className="mono-num">{financeOverview.metrics.failed_transactions_count}</span>
                </div>
                <div className="list-row-vertical">
                  <strong>Verified subscription revenue</strong>
                  <span className="mono-num">{new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(financeOverview.metrics.subscription_revenue_paise / 100)}</span>
                </div>
              </div>
              <div className="meta-inline top-gap">
                <span className={financeOverview.live_provider_configured ? "status-label status-active" : "status-label status-paused"}>
                  {financeOverview.live_provider_configured ? "Live payment adapter configured" : `Gateway mode: ${financeOverview.gateway_mode} · live adapter unavailable`}
                </span>
                <span className={financeOverview.bank_verification_configured ? "status-label status-active" : "status-label status-paused"}>
                  {financeOverview.bank_verification_configured ? "Bank verification configured" : "Real bank verification unavailable"}
                </span>
                <span className={financeOverview.payout_provider_configured ? "status-label status-active" : "status-label status-paused"}>
                  {financeOverview.payout_provider_configured ? "Payout provider configured" : "Automated payouts unavailable · settlement disabled"}
                </span>
                <span className={financeOverview.metrics.ledger_balanced ? "status-label status-active" : "status-label status-paused"}>
                  {financeOverview.metrics.ledger_balanced ? "Ledger balanced" : "Ledger imbalance — investigate"}
                </span>
              </div>
              <h3 className="top-gap">Recent payment records</h3>
              {financeOverview.recent_payments.length === 0 ? (
                <p className="muted-text">No payment records found.</p>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr><th>User</th><th>Type / Plan</th><th>Amount</th><th>Status</th><th>Verified</th></tr>
                    </thead>
                    <tbody>
                      {financeOverview.recent_payments.map(payment => (
                        <tr key={payment.id}>
                          <td>{payment.user_email}</td>
                          <td>{payment.order_kind} {payment.plan_code ? `· ${payment.plan_code}` : ""}</td>
                          <td className="mono-num">{new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(payment.amount_paise / 100)}</td>
                          <td><span className={`status-label ${payment.status === "verified" ? "status-active" : payment.status === "failed" ? "status-paused" : ""}`}>{payment.status}</span></td>
                          <td>{payment.verified_at ? formatDateTime(payment.verified_at) : "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <p className="muted-text top-gap">A pending payment is not counted as a paid subscription. Live payments remain disabled until provider credentials, webhook configuration, real test-account checks, and release approval are completed.</p>
            </>
          )}
        </section>
      )}

      {pinCreated && user.role === "master_owner" && (
        <section className="panel-card" id="business-bank-upi-connection">
          <div className="section-title-row">
            <div>
              <p className="kicker-gold">Master Owner · Finance Settings</p>
              <h2>Business Bank &amp; UPI Connection</h2>
              <p className="muted-text">Add the business bank account or business UPI ID that FutureChange should use as its payout destination. Account numbers are encrypted by the backend; only masked details are shown here.</p>
            </div>
            <button type="button" className="btn-secondary-sm" onClick={handleLoadBusinessAccounts} disabled={businessAccountsLoading}>
              {businessAccountsLoading ? "Loading…" : "Load Saved Accounts"}
            </button>
          </div>
          <div className="alert-info top-gap">
            <strong>Connection status matters:</strong> Saving bank/UPI details does not itself connect your bank to a payout API. Automatic transfers require an approved bank/provider API, verified business ownership, server credentials and provider activation. No live transfers are enabled by this form.
          </div>
          <div className="top-gap">
            <div className="section-title-row">
              <h3>Automatic payout API readiness</h3>
              <button type="button" className="btn-secondary-sm" onClick={handleLoadFinanceOverview} disabled={financeLoading}>
                {financeLoading ? "Checking…" : "Check Provider Status"}
              </button>
            </div>
            {financeOverview ? (
              <div className="meta-inline">
                <span className={financeOverview.provider_readiness.credentialsConfigured ? "status-label status-active" : "status-label status-paused"}>{financeOverview.provider_readiness.credentialsConfigured ? "API credentials configured" : "API credentials missing"}</span>
                <span className={financeOverview.provider_readiness.sourceAccountConfigured ? "status-label status-active" : "status-label status-paused"}>{financeOverview.provider_readiness.sourceAccountConfigured ? "Source account number configured" : "Source account not configured"}</span>
                <span className={financeOverview.provider_readiness.webhookSecretConfigured ? "status-label status-active" : "status-label status-paused"}>{financeOverview.provider_readiness.webhookSecretConfigured ? "Webhook secret configured" : "Webhook secret missing"}</span>
                <span className={financeOverview.provider_readiness.payoutActivationEnabled ? "status-label status-active" : "status-label status-paused"}>{financeOverview.provider_readiness.payoutActivationEnabled ? "Live payout gate enabled" : "Live payout gate disabled"}</span>
                <span className={financeOverview.provider_readiness.validationActivationEnabled ? "status-label status-active" : "status-label status-paused"}>{financeOverview.provider_readiness.validationActivationEnabled ? "Legacy validation gate enabled" : "Live beneficiary validation unavailable"}</span>
              </div>
            ) : (
              <p className="muted-text">Check provider status to see which server-side connection requirements are configured. Secret values are never returned to the browser.</p>
            )}
          </div>
          <form className="form-stack top-gap" onSubmit={handleSaveBusinessAccount}>
            <div className="field-group">
              <label htmlFor="mo-business-account-type">Business payout destination</label>
              <select id="mo-business-account-type" value={businessAccountType} onChange={e => setBusinessAccountType(e.target.value as "bank" | "upi")}>
                <option value="bank">Business bank account</option>
                <option value="upi">Business UPI ID</option>
              </select>
            </div>
            <div className="field-group">
              <label htmlFor="mo-business-holder">Account / business holder name</label>
              <input id="mo-business-holder" value={businessAccountHolder} onChange={e => setBusinessAccountHolder(e.target.value)} minLength={2} maxLength={120} required />
            </div>
            {businessAccountType === "bank" ? (
              <div className="grid-2">
                <div className="field-group">
                  <label htmlFor="mo-business-account-number">Bank account number</label>
                  <input id="mo-business-account-number" type="password" inputMode="numeric" autoComplete="off" value={businessAccountNumber} onChange={e => setBusinessAccountNumber(e.target.value)} minLength={9} maxLength={24} required />
                </div>
                <div className="field-group">
                  <label htmlFor="mo-business-ifsc">IFSC code</label>
                  <input id="mo-business-ifsc" value={businessIfsc} onChange={e => setBusinessIfsc(e.target.value.toUpperCase())} minLength={11} maxLength={11} required />
                </div>
              </div>
            ) : (
              <div className="field-group">
                <label htmlFor="mo-business-upi">Business UPI ID</label>
                <input id="mo-business-upi" value={businessUpi} onChange={e => setBusinessUpi(e.target.value)} placeholder="business@bank" minLength={5} maxLength={120} required />
              </div>
            )}
            <button type="submit" className="btn-primary-gold" disabled={busy || !businessAccountHolder.trim() || (businessAccountType === "bank" ? !businessAccountNumber || !businessIfsc : !businessUpi)}>
              {busy ? "Saving…" : "Save Business Payout Details"}
            </button>
          </form>
          {businessAccounts && (
            <div className="top-gap">
              <h3>Saved business payout destinations</h3>
              {businessAccounts.bank_accounts.length === 0 && businessAccounts.upi_accounts.length === 0 ? (
                <p className="muted-text">No business payout details have been saved yet.</p>
              ) : (
                <div className="list-stack">
                  {businessAccounts.bank_accounts.map(account => (
                    <div className="list-row" key={account.id}>
                      <div>
                        <strong>{account.bank_name} · {account.masked_account_number}</strong>
                        <div className="meta-inline"><span>{account.account_holder_name}</span><span>{account.ifsc_code}</span><span>{account.is_primary ? "Primary" : "Secondary"}</span></div>
                      </div>
                      <span className={`status-label ${account.verification_status === "verified" ? "status-active" : "status-paused"}`}>{account.verification_status}</span>
                    </div>
                  ))}
                  {businessAccounts.upi_accounts.map(account => (
                    <div className="list-row" key={account.id}>
                      <div>
                        <strong>{account.upi_id}</strong>
                        <div className="meta-inline"><span>{account.account_holder_name}</span><span>{account.is_primary ? "Primary" : "Secondary"}</span></div>
                      </div>
                      <span className={`status-label ${account.verification_status === "verified" ? "status-active" : "status-paused"}`}>{account.verification_status}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <p className="muted-text top-gap">For an actual automatic payout connection, the business account must also be onboarded and approved by the chosen bank or payout provider. Provider API keys must be provisioned as server-side secrets—not typed into this browser form.</p>
        </section>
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
