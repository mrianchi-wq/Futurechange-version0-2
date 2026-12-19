import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import argon2 from "argon2";
import { createEnvContactDeliveryProvider, type ContactDeliveryProvider } from "./contact-delivery.js";

const SESSION_COOKIE = "fc_session";
const OWNER_ACTION_COOKIE = "fc_owner_action";
const OWNER_ACTION_GRANT_TTL_SECONDS = 5 * 60;
const OWNER_IDENTITY_CHALLENGE_TTL_SECONDS = 10 * 60;
const OWNER_ACTION_SCOPES = [
  "owner.security.manage",
  "platform.settings.manage",
  "accounts.manage",
  "organizations.manage",
  "monitoring.manage",
  "billing.manage",
  "data_access.manage"
] as const;
export type OwnerActionScope = typeof OWNER_ACTION_SCOPES[number];
const SESSION_TTL_SECONDS = 60 * 60 * 8;
const PASSWORD_MIN_BYTES = 12;
const PASSWORD_MAX_BYTES = 128;

type AuthBody = { email: string; password: string };
type OwnerSetupBody = AuthBody & {
  displayName: string;
  setupToken: string;
  initialPin?: string;
  confirmInitialPin?: string;
  emailVerificationCode?: string;
};
type OwnerLoginBody = AuthBody & { challengeId?: string; stepUpCode?: string };
type SecurityPinBody = { pin: string; confirmPin?: string; scope?: OwnerActionScope; password?: string };
type OwnerPasswordChangeBody = { currentPassword: string; newPassword: string; confirmPassword: string };
type OwnerRecoveryCodesBody = { currentPassword: string };
type OwnerPasswordRecoveryBody = { email: string; recoveryCode: string; newPassword: string; confirmPassword: string };
type OwnerEmailChangeRequestBody = { currentPassword: string; newEmail: string };
type OwnerPhoneChangeRequestBody = { currentPassword: string; newPhone: string };
type OwnerChallengeConfirmBody = { challengeId: string; code: string };
type OwnerLostContactRequestBody = {
  currentPassword: string;
  recoveryCode: string;
  targetChannel: "email" | "phone";
  newContact: string;
};
export type SessionUser = {
  id: string;
  email: string;
  display_name: string | null;
  role: string | null;
};

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function validEmail(value: string): boolean {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function normalizePhone(value: string): string {
  return value.trim().replace(/[\s()-]/g, "");
}

function isValidE164Phone(value: string): boolean {
  return /^\+[1-9]\d{6,14}$/.test(value);
}

function generateOtpCode(): string {
  return String(randomInt(100000, 1000000));
}

export function isValidOwnerSecurityPin(value: string): boolean {
  return /^\d{6,12}$/.test(value);
}

function validPassword(value: string): boolean {
  const bytes = Buffer.byteLength(value, "utf8");
  return bytes >= PASSWORD_MIN_BYTES && bytes <= PASSWORD_MAX_BYTES;
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function digestMatches(rawValue: string, expectedHashHex: string): boolean {
  const left = Buffer.from(digest(rawValue), "hex");
  const right = Buffer.from(expectedHashHex, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function cookieValue(request: FastifyRequest, name: string): string | null {
  const header = request.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      try {
        return decodeURIComponent(part.slice(separator + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function setSessionCookie(reply: FastifyReply, token: string): void {
  const secure = process.env.NODE_ENV === "production" ? " Secure;" : "";
  reply.header(
    "Set-Cookie",
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict;${secure} Max-Age=${SESSION_TTL_SECONDS}`
  );
}

function clearSessionCookie(reply: FastifyReply): void {
  const secure = process.env.NODE_ENV === "production" ? " Secure;" : "";
  reply.header(
    "Set-Cookie",
    `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict;${secure} Max-Age=0`
  );
}

function setOwnerActionCookie(reply: FastifyReply, token: string): void {
  const secure = process.env.NODE_ENV === "production" ? " Secure;" : "";
  reply.header(
    "Set-Cookie",
    `${OWNER_ACTION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict;${secure} Max-Age=${OWNER_ACTION_GRANT_TTL_SECONDS}`
  );
}

function clearOwnerActionCookie(reply: FastifyReply): void {
  const secure = process.env.NODE_ENV === "production" ? " Secure;" : "";
  reply.header(
    "Set-Cookie",
    `${OWNER_ACTION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict;${secure} Max-Age=0`
  );
}

export async function consumeOwnerActionGrant(
  pool: Pool,
  request: FastifyRequest,
  reply: FastifyReply,
  requiredScope: OwnerActionScope
): Promise<boolean> {
  const owner = await loadSession(pool, request);
  const token = cookieValue(request, OWNER_ACTION_COOKIE);
  const sessionToken = cookieValue(request, SESSION_COOKIE);
  if (!owner || owner.role !== "master_owner" || !token || token.length > 200 || !sessionToken) {
    clearOwnerActionCookie(reply);
    return false;
  }

  const client = await pool.connect();
  let authorized = false;
  try {
    await client.query("BEGIN");
    const activeSession = await client.query(
      "SELECT id FROM auth_sessions WHERE user_id = $1 AND token_hash = $2 AND revoked_at IS NULL AND expires_at > now() FOR UPDATE",
      [owner.id, digest(sessionToken)]
    );
    if (!activeSession.rowCount) {
      await client.query("ROLLBACK");
      return false;
    }

    const consumed = await client.query<{ id: string }>(
      "UPDATE owner_action_grants SET consumed_at = now() WHERE user_id = $1 AND session_token_hash = $2 AND token_hash = $3 AND scope = $4 AND consumed_at IS NULL AND expires_at > now() RETURNING id",
      [owner.id, digest(sessionToken), digest(token), requiredScope]
    );
    if (!consumed.rowCount) {
      await client.query(
        "INSERT INTO audit_events (actor_user_id, action, target_type, outcome) VALUES ($1, 'owner.action_grant.denied', 'owner_action', 'denied')",
        [owner.id]
      );
    } else {
      await client.query(
        "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.action_grant.consumed', 'owner_action', $2, 'success')",
        [owner.id, consumed.rows[0].id]
      );
      authorized = true;
    }
    await client.query("COMMIT");
    return authorized;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
    throw error;
  } finally {
    client.release();
    clearOwnerActionCookie(reply);
  }
}

function setupTokenMatches(provided: string, expected: string): boolean {
  const left = Buffer.from(digest(provided), "hex");
  const right = Buffer.from(digest(expected), "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function getConfiguredOwnerSetupToken(): { token: string | null; misconfigured: boolean } {
  const raw = process.env.OWNER_SETUP_TOKEN ?? process.env.OWNERSETUPTOKEN;
  if (raw === undefined) return { token: null, misconfigured: false };
  const trimmed = raw.trim();
  if (!trimmed) return { token: null, misconfigured: false };
  if (trimmed.length < 32) return { token: null, misconfigured: true };
  return { token: trimmed, misconfigured: false };
}

function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === "production";
}

function sanitizeUserAgent(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 256);
  return cleaned.length > 0 ? cleaned : null;
}

async function createSession(
  db: Pool | PoolClient,
  userId: string,
  userAgent: unknown = null
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = digest(token);
  await db.query(
    `INSERT INTO auth_sessions (user_id, token_hash, expires_at, user_agent)
     VALUES ($1, $2, now() + interval '8 hours', $3)`,
    [userId, tokenHash, sanitizeUserAgent(userAgent)]
  );
  return token;
}

export async function loadSession(pool: Pool, request: FastifyRequest): Promise<SessionUser | null> {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token || token.length > 200) return null;

  const result = await pool.query<SessionUser>(
    `SELECT u.id, u.email, u.display_name, pr.role
       FROM auth_sessions s
       JOIN app_users u ON u.id = s.user_id
       LEFT JOIN platform_roles pr
         ON pr.user_id = u.id AND pr.revoked_at IS NULL
      WHERE s.token_hash = $1
        AND s.revoked_at IS NULL
        AND s.expires_at > now()
      LIMIT 1`,
    [digest(token)]
  );
  if (!result.rows[0]) return null;

  await pool.query(
    "UPDATE auth_sessions SET last_seen_at = now() WHERE token_hash = $1",
    [digest(token)]
  );
  return result.rows[0];
}

function maskEmailAddress(value: string): string {
  const [localPart, domain] = value.split("@");
  if (!localPart || !domain) return "Hidden";
  const domainParts = domain.split(".");
  const maskedLocal = localPart.length <= 2
    ? `${localPart[0] ?? "*"}*`
    : `${localPart[0]}***${localPart[localPart.length - 1]}`;
  const maskedDomain = domainParts.map((part, index) =>
    index === 0 ? `${part[0] ?? "*"}***` : part
  ).join(".");
  return `${maskedLocal}@${maskedDomain}`;
}

function passwordBodySchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["email", "password"],
    properties: {
      email: { type: "string", minLength: 3, maxLength: 254 },
      password: { type: "string", minLength: 12, maxLength: 128 }
    }
  } as const;
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  pool: Pool,
  options: { contactDelivery?: ContactDeliveryProvider } = {}
): Promise<void> {
  const contactDelivery = options.contactDelivery ?? createEnvContactDeliveryProvider();
  // A process-local dummy hash equalizes the expensive password-verification
  // path for unknown accounts without introducing a permanent account lockout.
  const dummyPasswordHash = await argon2.hash(randomBytes(32).toString("hex"), {
    type: argon2.argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1
  });

  app.get("/auth/owner/enrollment/status", async (_request, reply) => {
    const { token, misconfigured } = getConfiguredOwnerSetupToken();
    const isProduction = isProductionRuntime();
    const existing = await pool.query<{ enrolled: boolean; owner_email: string | null }>(
      `SELECT
         EXISTS (SELECT 1 FROM platform_roles WHERE role = 'master_owner' AND revoked_at IS NULL) AS enrolled,
         (SELECT u.email
            FROM app_users u
            JOIN platform_roles pr ON pr.user_id = u.id
           WHERE pr.role = 'master_owner' AND pr.revoked_at IS NULL
           ORDER BY pr.granted_at ASC
           LIMIT 1) AS owner_email`
    );
    const ownerEnrolled = Boolean(existing.rows[0]?.enrolled);
    const setupTokenRequired = isProduction || Boolean(token);
    const enrollmentAvailable = !ownerEnrolled && !misconfigured && (!isProduction || Boolean(token));
    return reply.send({
      ownerEnrolled,
      ownerEmailMasked: existing.rows[0]?.owner_email
        ? maskEmailAddress(existing.rows[0].owner_email)
        : null,
      setupTokenRequired,
      enrollmentAvailable,
      emailDeliveryConfigured: contactDelivery.isEmailConfigured(),
      smsDeliveryConfigured: contactDelivery.isSmsConfigured()
    });
  });

  app.post<{ Body: { email: string; setupToken?: string } }>(
    "/auth/owner/enrollment/request-code",
    {
      config: { rateLimit: { max: 3, timeWindow: "1 hour" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["email"],
          properties: {
            email: { type: "string", minLength: 3, maxLength: 254 },
            setupToken: { type: "string", minLength: 32, maxLength: 512 }
          }
        }
      }
    },
    async (request, reply) => {
      const activeSession = await loadSession(pool, request);
      if (activeSession && activeSession.role !== "master_owner") {
        return reply.code(403).send({ error: "Sign out of the customer account before Master Owner enrollment." });
      }
      const { token: expectedToken, misconfigured } = getConfiguredOwnerSetupToken();
      const isProduction = isProductionRuntime();
      if (misconfigured || (isProduction && !expectedToken)) {
        return reply.code(503).send({ error: "Owner setup is not configured." });
      }
      if (expectedToken && (!request.body.setupToken || !setupTokenMatches(request.body.setupToken, expectedToken))) {
        return reply.code(403).send({ error: "Owner setup authorization is invalid." });
      }
      const email = normalizeEmail(request.body.email);
      if (!validEmail(email)) {
        return reply.code(400).send({ error: "Enter a valid Master Owner email address." });
      }
      if (!contactDelivery.isEmailConfigured()) {
        return reply.code(503).send({ error: "Email verification delivery provider is not configured." });
      }

      const code = generateOtpCode();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const existing = await client.query(
          "SELECT 1 FROM platform_roles WHERE role = 'master_owner' AND revoked_at IS NULL LIMIT 1"
        );
        if (existing.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "Master Owner setup has already been completed." });
        }
        await client.query(
          `UPDATE owner_identity_challenges
              SET consumed_at = now()
            WHERE challenge_type = 'owner_enrollment_email'
              AND target_value = $1
              AND consumed_at IS NULL`,
          [email]
        );
        await client.query(
          `INSERT INTO owner_identity_challenges
             (user_id, challenge_type, target_channel, target_value, code_hash, expires_at)
           VALUES (NULL, 'owner_enrollment_email', 'email', $1, $2, now() + interval '10 minutes')`,
          [email, digest(code)]
        );
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      } finally {
        client.release();
      }

      await contactDelivery.sendEmailVerification({
        to: email,
        code,
        purpose: "master_owner_enrollment"
      });
      return reply.send({ sent: true, expiresInSeconds: OWNER_IDENTITY_CHALLENGE_TTL_SECONDS });
    }
  );

  app.post<{ Body: Omit<OwnerSetupBody, "setupToken"> & { setupToken?: string } }>(
    "/auth/owner/setup",
    {
      config: { rateLimit: { max: 3, timeWindow: "1 hour" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["email", "password", "displayName"],
          properties: {
            email: { type: "string", minLength: 3, maxLength: 254 },
            password: { type: "string", minLength: 12, maxLength: 128 },
            displayName: { type: "string", minLength: 1, maxLength: 100 },
            setupToken: { type: "string", minLength: 32, maxLength: 512 },
            initialPin: { type: "string", minLength: 6, maxLength: 12, pattern: "^[0-9]+$" },
            confirmInitialPin: { type: "string", minLength: 6, maxLength: 12, pattern: "^[0-9]+$" },
            emailVerificationCode: { type: "string", minLength: 6, maxLength: 6, pattern: "^[0-9]{6}$" }
          }
        }
      }
    },
    async (request, reply) => {
      const activeSession = await loadSession(pool, request);
      if (activeSession && activeSession.role !== "master_owner") {
        return reply.code(403).send({ error: "Sign out of the customer account before Master Owner enrollment." });
      }
      const { token: expectedToken, misconfigured } = getConfiguredOwnerSetupToken();
      const isProduction = isProductionRuntime();
      if (misconfigured || (isProduction && !expectedToken)) {
        return reply.code(503).send({ error: "Owner setup is not configured." });
      }
      if (expectedToken && (!request.body.setupToken || !setupTokenMatches(request.body.setupToken, expectedToken))) {
        return reply.code(403).send({ error: "Owner setup is unavailable or the setup authorization is invalid." });
      }

      const email = normalizeEmail(request.body.email);
      const displayName = request.body.displayName.trim();
      if (!validEmail(email) || !displayName || !validPassword(request.body.password)) {
        return reply.code(400).send({ error: "Please check the supplied details and password requirements." });
      }
      const emailConfigured = contactDelivery.isEmailConfigured();
      if (emailConfigured && !request.body.emailVerificationCode) {
        return reply.code(400).send({ error: "Verify your initial Master Owner email code before completing enrollment." });
      }

      const client: PoolClient = await pool.connect();
      let userId: string;
      let emailVerified = false;
      const recoveryCodes = Array.from({ length: 10 }, () => randomBytes(24).toString("hex"));
      try {
        await client.query("BEGIN");
        const existing = await client.query(
          "SELECT 1 FROM platform_roles WHERE role = 'master_owner' AND revoked_at IS NULL LIMIT 1"
        );
        if (existing.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "Master Owner setup has already been completed." });
        }

        if (
          !request.body.initialPin ||
          !isValidOwnerSecurityPin(request.body.initialPin) ||
          request.body.initialPin !== request.body.confirmInitialPin
        ) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "Initial Security PINs must match and contain 6 to 12 digits." });
        }

        const existingUser = await client.query(
          "SELECT 1 FROM app_users WHERE lower(email) = $1 LIMIT 1",
          [email]
        );
        if (existingUser.rows.length > 0) {
          await client.query("ROLLBACK");
          return reply.code(409).send({
            error: "That email belongs to an existing user account. Use a separate dedicated email for Master Owner."
          });
        }

        if (emailConfigured && request.body.emailVerificationCode) {
          const challengeRes = await client.query<{
            id: string;
            code_hash: string;
            failed_attempts: number;
            max_attempts: number;
          }>(
            `SELECT id, code_hash, failed_attempts, max_attempts
               FROM owner_identity_challenges
              WHERE challenge_type = 'owner_enrollment_email'
                AND target_value = $1
                AND consumed_at IS NULL
                AND expires_at > now()
              ORDER BY created_at DESC
              LIMIT 1
              FOR UPDATE`,
            [email]
          );
          const challenge = challengeRes.rows[0];
          if (!challenge || challenge.failed_attempts >= challenge.max_attempts) {
            await client.query("ROLLBACK");
            return reply.code(403).send({ error: "Email verification code is invalid or expired." });
          }
          if (!digestMatches(request.body.emailVerificationCode, challenge.code_hash)) {
            const nextAttempts = challenge.failed_attempts + 1;
            await client.query(
              `UPDATE owner_identity_challenges
                  SET failed_attempts = $2,
                      consumed_at = CASE WHEN $2 >= max_attempts THEN now() ELSE NULL END
                WHERE id = $1`,
              [challenge.id, nextAttempts]
            );
            await client.query("COMMIT");
            return reply.code(403).send({ error: "Email verification code is invalid or expired." });
          }
          await client.query(
            "UPDATE owner_identity_challenges SET verified_at = now(), consumed_at = now() WHERE id = $1",
            [challenge.id]
          );
          emailVerified = true;
        }

        const user = await client.query<{ id: string }>(
          emailVerified
            ? "INSERT INTO app_users (email, display_name, email_verified_at) VALUES ($1, $2, now()) RETURNING id"
            : "INSERT INTO app_users (email, display_name) VALUES ($1, $2) RETURNING id",
          [email, displayName]
        );
        userId = user.rows[0].id;
        const passwordHash = await argon2.hash(request.body.password, {
          type: argon2.argon2id,
          memoryCost: 19456,
          timeCost: 2,
          parallelism: 1
        });
        await client.query(
          "INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)",
          [userId, passwordHash]
        );
        await client.query(
          "INSERT INTO platform_roles (user_id, role) VALUES ($1, 'master_owner')",
          [userId]
        );
        const pinHash = await argon2.hash(request.body.initialPin, {
          type: argon2.argon2id,
          memoryCost: 19456,
          timeCost: 2,
          parallelism: 1
        });
        await client.query(
          "INSERT INTO owner_security_credentials (user_id, pin_hash) VALUES ($1, $2)",
          [userId, pinHash]
        );
        for (const recoveryCode of recoveryCodes) {
          await client.query(
            "INSERT INTO owner_password_recovery_codes (user_id, code_hash) VALUES ($1, $2)",
            [userId, digest(recoveryCode)]
          );
        }
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata) VALUES ($1, 'owner.bootstrap.completed', 'user', $1, 'success', $2::jsonb)",
          [
            userId,
            JSON.stringify({
              emailVerified,
              pinConfigured: true,
              recoveryCodesGenerated: recoveryCodes.length,
              tokenlessPreviewEnrollment: !expectedToken
            })
          ]
        );
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
        app.log.error({ err: error }, "Owner setup failed");
        return reply.code(409).send({ error: "Owner setup could not be completed." });
      } finally {
        client.release();
      }

      const existingSessionToken = cookieValue(request, SESSION_COOKIE);
      if (existingSessionToken && existingSessionToken.length <= 200) {
        await pool.query(
          "UPDATE auth_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL",
          [digest(existingSessionToken)]
        );
      }

      const token = await createSession(pool, userId!, request.headers["user-agent"]);
      setSessionCookie(reply, token);
      clearOwnerActionCookie(reply);
      return reply.code(201).send({
        user: { id: userId!, email, displayName, role: "master_owner" },
        emailVerified,
        pinConfigured: true,
        recoveryCodes,
        recoveryWarning: "Save these 10 one-time offline recovery codes now. They are displayed once and cannot be retrieved later."
      });
    }
  );

  app.post<{
    Body: AuthBody & {
      confirmPassword: string;
      displayName: string;
      accountType?: "individual" | "agency" | "business";
    };
  }>(
    "/auth/register",
    {
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["email", "password", "confirmPassword", "displayName"],
          properties: {
            email: { type: "string", minLength: 3, maxLength: 254 },
            password: { type: "string", minLength: 12, maxLength: 128 },
            confirmPassword: { type: "string", minLength: 12, maxLength: 128 },
            displayName: { type: "string", minLength: 1, maxLength: 100 },
            accountType: { type: "string", enum: ["individual", "agency", "business"] }
          }
        }
      }
    },
    async (request, reply) => {
      const activeSession = await loadSession(pool, request);
      if (activeSession?.role === "master_owner") {
        return reply.code(403).send({ error: "Sign out of the Master Owner session before registering a customer account." });
      }
      const email = normalizeEmail(request.body.email);
      const displayName = request.body.displayName.trim();
      const { password, confirmPassword } = request.body;
      const accountType = request.body.accountType ?? "individual";
      if (!validEmail(email) || !displayName || !validPassword(password) || password !== confirmPassword) {
        return reply.code(400).send({ error: "Please provide a valid email, display name, and matching 12–128 character password." });
      }

      const passwordHash = await argon2.hash(password, {
        type: argon2.argon2id,
        memoryCost: 19456,
        timeCost: 2,
        parallelism: 1
      });

      const client: PoolClient = await pool.connect();
      let userId: string | null = null;
      let sessionToken: string | null = null;
      try {
        await client.query("BEGIN");
        const existing = await client.query(
          "SELECT 1 FROM app_users WHERE lower(email) = $1 LIMIT 1",
          [email]
        );
        if (existing.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "An account with that email address already exists." });
        }

        const insertedUser = await client.query<{ id: string }>(
          "INSERT INTO app_users (email, display_name) VALUES ($1, $2) RETURNING id",
          [email, displayName]
        );
        userId = insertedUser.rows[0].id;

        await client.query(
          "INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)",
          [userId, passwordHash]
        );
        await client.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
        await client.query(
          "INSERT INTO workspaces (workspace_type, name, owner_user_id) VALUES ('personal', $1, $2)",
          [`${displayName} Personal Workspace`, userId]
        );
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata) VALUES ($1, 'auth.registered', 'user', $1, 'success', $2::jsonb)",
          [userId, JSON.stringify({ accountIntent: accountType })]
        );
        sessionToken = await createSession(client, userId, request.headers["user-agent"]);
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
        if ((error as { code?: string }).code === "23505") {
          return reply.code(409).send({ error: "An account with that email address already exists." });
        }
        throw error;
      } finally {
        client.release();
      }

      setSessionCookie(reply, sessionToken!);
      clearOwnerActionCookie(reply);
      return reply.code(201).send({
        user: { id: userId!, email, displayName, role: null }
      });
    }
  );

  app.post<{ Body: AuthBody }>(
    "/auth/login",
    {
      config: { rateLimit: { max: 8, timeWindow: "15 minutes" } },
      schema: { body: passwordBodySchema() }
    },
    async (request, reply) => {
      const activeSession = await loadSession(pool, request);
      if (activeSession?.role === "master_owner") {
        return reply.code(403).send({ error: "Sign out of the Master Owner session before signing into a customer account." });
      }
      const email = normalizeEmail(request.body.email);
      if (!validEmail(email) || !validPassword(request.body.password)) {
        return reply.code(401).send({ error: "Invalid email or password." });
      }

      const result = await pool.query<{
        id: string;
        email: string;
        display_name: string | null;
        password_hash: string;
        failed_login_count: number;
        locked_until: Date | null;
        role: string | null;
      }>(
        `SELECT u.id, u.email, u.display_name, c.password_hash,
                c.failed_login_count, c.locked_until, pr.role
           FROM app_users u
           JOIN user_credentials c ON c.user_id = u.id
           LEFT JOIN platform_roles pr
             ON pr.user_id = u.id AND pr.revoked_at IS NULL
          WHERE lower(u.email) = $1
          LIMIT 1`,
        [email]
      );
      const account = result.rows[0];
      const genericFailure = () => reply.code(401).send({ error: "Invalid email or password." });

      if (!account) {
        // Perform a dummy Argon2 verification so unknown accounts do not return
        // substantially faster than accounts with an incorrect password.
        await argon2.verify(dummyPasswordHash, request.body.password);
        // Record the failed attempt without storing the submitted email address.
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, outcome) VALUES (NULL, 'auth.login.failed', 'account', 'denied')"
        );
        return genericFailure();
      }

      // Locked accounts still perform an Argon2id verification to avoid
      // exposing account lock state through a noticeably faster response.
      const matches = await argon2.verify(account.password_hash, request.body.password);
      if (account.locked_until && account.locked_until.getTime() > Date.now()) {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'auth.login.locked', 'user', $1, 'denied')",
          [account.id]
        );
        return genericFailure();
      }
      if (!matches) {
        await pool.query(
          `UPDATE user_credentials
              SET failed_login_count = CASE
                    WHEN updated_at < now() - interval '15 minutes' THEN 1
                    ELSE failed_login_count + 1
                  END,
                  locked_until = CASE
                    WHEN (CASE
                      WHEN updated_at < now() - interval '15 minutes' THEN 1
                      ELSE failed_login_count + 1
                    END) >= 10
                    THEN now() + interval '15 minutes'
                    ELSE NULL
                  END,
                  updated_at = now()
            WHERE user_id = $1`,
          [account.id]
        );
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'auth.login.failed', 'user', $1, 'denied')",
          [account.id]
        );
        return genericFailure();
      }

      // Re-check lockout atomically after password verification. A concurrent
      // failed login may have reached the lockout threshold after the initial
      // account read; a stale unlocked snapshot must never issue a new session.
      const unlocked = await pool.query<{ user_id: string }>(
        `UPDATE user_credentials
            SET failed_login_count = 0, locked_until = NULL, updated_at = now()
          WHERE user_id = $1
            AND (locked_until IS NULL OR locked_until <= now())
          RETURNING user_id`,
        [account.id]
      );
      if (!unlocked.rowCount) {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'auth.login.locked', 'user', $1, 'denied')",
          [account.id]
        );
        return genericFailure();
      }

      // Separate ordinary account sign-in from private Master Owner authentication.
      if (account.role === "master_owner") {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'auth.login.owner_route_required', 'user', $1, 'denied')",
          [account.id]
        );
        return genericFailure();
      }

      await pool.query(
        "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'auth.login.succeeded', 'user', $1, 'success')",
        [account.id]
      );

      const existingSessionToken = cookieValue(request, SESSION_COOKIE);
      if (existingSessionToken && existingSessionToken.length <= 200) {
        await pool.query(
          "UPDATE auth_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL",
          [digest(existingSessionToken)]
        );
      }

      const token = await createSession(pool, account.id, request.headers["user-agent"]);
      setSessionCookie(reply, token);
      clearOwnerActionCookie(reply);
      return reply.send({
        user: { id: account.id, email: account.email, displayName: account.display_name, role: account.role }
      });
    }
  );

  app.post<{ Body: AuthBody }>(
    "/auth/owner/login/challenge",
    {
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
      schema: { body: passwordBodySchema() }
    },
    async (request, reply) => {
      const activeSession = await loadSession(pool, request);
      if (activeSession && activeSession.role !== "master_owner") {
        return reply.code(403).send({ error: "Sign out of the customer account before Master Owner sign-in." });
      }
      if (!contactDelivery.isEmailConfigured()) {
        return reply.code(503).send({ error: "Email verification delivery provider is not configured." });
      }
      const email = normalizeEmail(request.body.email);
      if (!validEmail(email) || !validPassword(request.body.password)) {
        return reply.code(401).send({ error: "Invalid Master Owner credentials." });
      }
      const result = await pool.query<{
        id: string;
        email: string;
        password_hash: string;
        locked_until: Date | null;
        role: string | null;
      }>(
        `SELECT u.id, u.email, c.password_hash, c.locked_until, pr.role
           FROM app_users u
           JOIN user_credentials c ON c.user_id = u.id
           JOIN platform_roles pr ON pr.user_id = u.id AND pr.role = 'master_owner' AND pr.revoked_at IS NULL
          WHERE lower(u.email) = $1
          LIMIT 1`,
        [email]
      );
      const account = result.rows[0];
      if (!account) {
        await argon2.verify(dummyPasswordHash, request.body.password);
        return reply.code(401).send({ error: "Invalid Master Owner credentials." });
      }
      const matches = await argon2.verify(account.password_hash, request.body.password);
      if ((account.locked_until && account.locked_until.getTime() > Date.now()) || !matches) {
        return reply.code(401).send({ error: "Invalid Master Owner credentials." });
      }

      const code = generateOtpCode();
      const challengeRes = await pool.query<{ id: string }>(
        `INSERT INTO owner_identity_challenges
           (user_id, challenge_type, target_channel, target_value, code_hash, expires_at)
         VALUES ($1, 'owner_login_step_up', 'email', $2, $3, now() + interval '10 minutes')
         RETURNING id`,
        [account.id, account.email, digest(code)]
      );
      await contactDelivery.sendEmailVerification({
        to: account.email,
        code,
        purpose: "master_owner_login_step_up"
      });
      await pool.query(
        "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.login.challenge_sent', 'user', $1, 'success')",
        [account.id]
      );
      return reply.send({
        challengeId: challengeRes.rows[0]?.id,
        expiresInSeconds: OWNER_IDENTITY_CHALLENGE_TTL_SECONDS
      });
    }
  );

  app.post<{ Body: OwnerLoginBody }>(
    "/auth/owner/login",
    {
      config: { rateLimit: { max: 6, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["email", "password"],
          properties: {
            email: { type: "string", minLength: 3, maxLength: 254 },
            password: { type: "string", minLength: 12, maxLength: 128 },
            challengeId: { type: "string", format: "uuid" },
            stepUpCode: { type: "string", minLength: 6, maxLength: 6, pattern: "^[0-9]{6}$" }
          }
        }
      }
    },
    async (request, reply) => {
      const activeSession = await loadSession(pool, request);
      if (activeSession && activeSession.role !== "master_owner") {
        return reply.code(403).send({ error: "Sign out of the customer account before Master Owner sign-in." });
      }
      const email = normalizeEmail(request.body.email);
      const genericFailure = () => reply.code(401).send({ error: "Invalid Master Owner credentials." });
      if (!validEmail(email) || !validPassword(request.body.password)) {
        return genericFailure();
      }

      const result = await pool.query<{
        id: string;
        email: string;
        display_name: string | null;
        password_hash: string;
        failed_login_count: number;
        locked_until: Date | null;
        role: string | null;
      }>(
        `SELECT u.id, u.email, u.display_name, c.password_hash,
                c.failed_login_count, c.locked_until, pr.role
           FROM app_users u
           JOIN user_credentials c ON c.user_id = u.id
           JOIN platform_roles pr
             ON pr.user_id = u.id AND pr.role = 'master_owner' AND pr.revoked_at IS NULL
          WHERE lower(u.email) = $1
          LIMIT 1`,
        [email]
      );
      const account = result.rows[0];
      if (!account) {
        await argon2.verify(dummyPasswordHash, request.body.password);
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, outcome) VALUES (NULL, 'owner.login.failed', 'owner_account', 'denied')"
        );
        return genericFailure();
      }

      const matches = await argon2.verify(account.password_hash, request.body.password);
      if (account.locked_until && account.locked_until.getTime() > Date.now()) {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.login.locked', 'user', $1, 'denied')",
          [account.id]
        );
        return genericFailure();
      }
      if (!matches) {
        await pool.query(
          `UPDATE user_credentials
              SET failed_login_count = CASE
                    WHEN updated_at < now() - interval '15 minutes' THEN 1
                    ELSE failed_login_count + 1
                  END,
                  locked_until = CASE
                    WHEN (CASE
                      WHEN updated_at < now() - interval '15 minutes' THEN 1
                      ELSE failed_login_count + 1
                    END) >= 10
                    THEN now() + interval '15 minutes'
                    ELSE NULL
                  END,
                  updated_at = now()
            WHERE user_id = $1`,
          [account.id]
        );
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.login.failed', 'user', $1, 'denied')",
          [account.id]
        );
        return genericFailure();
      }

      const unlocked = await pool.query<{ user_id: string }>(
        `UPDATE user_credentials
            SET failed_login_count = 0, locked_until = NULL, updated_at = now()
          WHERE user_id = $1
            AND (locked_until IS NULL OR locked_until <= now())
          RETURNING user_id`,
        [account.id]
      );
      if (!unlocked.rowCount) {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.login.locked', 'user', $1, 'denied')",
          [account.id]
        );
        return genericFailure();
      }

      if (request.body.challengeId || request.body.stepUpCode) {
        if (!request.body.challengeId || !request.body.stepUpCode) {
          return reply.code(401).send({ error: "Both step-up challenge ID and verification code are required." });
        }
        const stepClient = await pool.connect();
        try {
          await stepClient.query("BEGIN");
          const chRes = await stepClient.query<{
            id: string;
            code_hash: string;
            failed_attempts: number;
            max_attempts: number;
          }>(
            `SELECT id, code_hash, failed_attempts, max_attempts
               FROM owner_identity_challenges
              WHERE id = $1
                AND user_id = $2
                AND challenge_type = 'owner_login_step_up'
                AND consumed_at IS NULL
                AND expires_at > now()
              FOR UPDATE`,
            [request.body.challengeId, account.id]
          );
          const ch = chRes.rows[0];
          if (!ch || ch.failed_attempts >= ch.max_attempts) {
            await stepClient.query("ROLLBACK");
            return reply.code(401).send({ error: "Verification challenge is invalid or expired." });
          }
          if (!digestMatches(request.body.stepUpCode, ch.code_hash)) {
            const nextAttempts = ch.failed_attempts + 1;
            await stepClient.query(
              `UPDATE owner_identity_challenges
                  SET failed_attempts = $2,
                      consumed_at = CASE WHEN $2 >= max_attempts THEN now() ELSE NULL END
                WHERE id = $1`,
              [ch.id, nextAttempts]
            );
            await stepClient.query(
              "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.login.step_up_failed', 'user', $1, 'denied')",
              [account.id]
            );
            await stepClient.query("COMMIT");
            return reply.code(401).send({ error: "Verification challenge is invalid or expired." });
          }
          await stepClient.query(
            "UPDATE owner_identity_challenges SET verified_at = now(), consumed_at = now() WHERE id = $1",
            [ch.id]
          );
          await stepClient.query("COMMIT");
        } catch (error) {
          try { await stepClient.query("ROLLBACK"); } catch { /* preserve error */ }
          throw error;
        } finally {
          stepClient.release();
        }
      }

      await pool.query(
        "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.login.succeeded', 'user', $1, 'success')",
        [account.id]
      );

      const existingSessionToken = cookieValue(request, SESSION_COOKIE);
      if (existingSessionToken && existingSessionToken.length <= 200) {
        await pool.query(
          "UPDATE auth_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL",
          [digest(existingSessionToken)]
        );
      }

      const token = await createSession(pool, account.id, request.headers["user-agent"]);
      setSessionCookie(reply, token);
      clearOwnerActionCookie(reply);
      return reply.send({
        user: { id: account.id, email: account.email, displayName: account.display_name, role: account.role }
      });
    }
  );

  app.get("/auth/owner/security-pin/status", async (request, reply) => {
    const owner = await loadSession(pool, request);
    if (!owner) return reply.code(401).send({ error: "Authentication required." });
    if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });
    const result = await pool.query(
      "SELECT 1 FROM owner_security_credentials WHERE user_id = $1 LIMIT 1",
      [owner.id]
    );
    return reply.send({ configured: Boolean(result.rowCount) });
  });

  app.post<{ Body: SecurityPinBody }>(
    "/auth/owner/security-pin/setup",
    {
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["pin", "confirmPin", "password"],
          properties: {
            pin: { type: "string", minLength: 6, maxLength: 12, pattern: "^[0-9]+$" },
            confirmPin: { type: "string", minLength: 6, maxLength: 12, pattern: "^[0-9]+$" },
            password: { type: "string", minLength: 12, maxLength: 128 }
          }
        }
      }
    },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });
      clearOwnerActionCookie(reply);
      if (!isValidOwnerSecurityPin(request.body.pin) || request.body.pin !== request.body.confirmPin) {
        return reply.code(400).send({ error: "PINs must match and contain 6 to 12 digits." });
      }
      if (!request.body.password || !validPassword(request.body.password)) {
        return reply.code(400).send({ error: "Re-enter your Master Owner password to configure the Security PIN." });
      }
      const credentialResult = await pool.query<{ password_hash: string }>(
        "SELECT password_hash FROM user_credentials WHERE user_id = $1",
        [owner.id]
      );
      const passwordHash = credentialResult.rows[0]?.password_hash;
      if (!passwordHash || !(await argon2.verify(passwordHash, request.body.password))) {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.security_pin.setup_reauth_failed', 'user', $1, 'denied')",
          [owner.id]
        );
        return reply.code(401).send({ error: "Owner password verification failed." });
      }

      const pinHash = await argon2.hash(request.body.pin, {
        type: argon2.argon2id,
        memoryCost: 19456,
        timeCost: 2,
        parallelism: 1
      });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const inserted = await client.query(
          "INSERT INTO owner_security_credentials (user_id, pin_hash) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING RETURNING user_id",
          [owner.id, pinHash]
        );
        if (!inserted.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "Master Owner Security PIN is already configured." });
        }
        const oldSessionToken = cookieValue(request, SESSION_COOKIE);
        if (oldSessionToken && oldSessionToken.length <= 200) {
          await client.query(
            "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND token_hash = $2 AND revoked_at IS NULL",
            [owner.id, digest(oldSessionToken)]
          );
        }
        const rotatedSessionToken = await createSession(client, owner.id, request.headers["user-agent"]);
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.security_pin.created', 'user', $1, 'success')",
          [owner.id]
        );
        await client.query("COMMIT");
        setSessionCookie(reply, rotatedSessionToken);
      } catch (error) {
        await client.query("ROLLBACK");
        app.log.error({ err: error }, "Owner Security PIN setup failed");
        return reply.code(500).send({ error: "Security PIN setup could not be completed." });
      } finally {
        client.release();
      }
      return reply.code(201).send({ configured: true });
    }
  );

  app.post<{ Body: SecurityPinBody }>(
    "/auth/owner/security-pin/verify",
    {
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["pin", "scope"],
          properties: {
            pin: { type: "string", minLength: 6, maxLength: 12, pattern: "^[0-9]+$" },
            scope: { type: "string", enum: OWNER_ACTION_SCOPES }
          }
        }
      }
    },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });

      // A failed or locked verification must never leave an older grant cookie
      // available for accidental use by a later sensitive request.
      clearOwnerActionCookie(reply);
      const sessionToken = cookieValue(request, SESSION_COOKIE);
      if (!sessionToken) return reply.code(401).send({ error: "Authentication required." });
      const grantToken = randomBytes(32).toString("base64url");
      const grantClient = await pool.connect();
      try {
        await grantClient.query("BEGIN");
        const result = await grantClient.query<{ pin_hash: string; failed_attempts: number; locked_until: Date | null }>(
          "SELECT pin_hash, failed_attempts, locked_until FROM owner_security_credentials WHERE user_id = $1 FOR UPDATE",
          [owner.id]
        );
        const credential = result.rows[0];
        if (!credential) {
          await grantClient.query("ROLLBACK");
          return reply.code(409).send({ error: "Master Owner Security PIN has not been configured." });
        }
        if (credential.locked_until && credential.locked_until.getTime() > Date.now()) {
          await grantClient.query(
            "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.security_pin.locked', 'user', $1, 'denied')",
            [owner.id]
          );
          await grantClient.query("COMMIT");
          return reply.code(429).send({ error: "PIN verification is temporarily locked. Try again later." });
        }

        const matches = await argon2.verify(credential.pin_hash, request.body.pin);
        if (!matches) {
          await grantClient.query(
            `UPDATE owner_security_credentials
                SET failed_attempts = CASE
                      WHEN (locked_until IS NOT NULL AND locked_until <= now())
                        OR updated_at < now() - interval '15 minutes'
                      THEN 1
                      ELSE failed_attempts + 1
                    END,
                    locked_until = CASE
                      WHEN (CASE
                        WHEN (locked_until IS NOT NULL AND locked_until <= now())
                          OR updated_at < now() - interval '15 minutes'
                        THEN 1
                        ELSE failed_attempts + 1
                      END) >= 5
                      THEN now() + interval '15 minutes'
                      ELSE NULL
                    END,
                    updated_at = now()
              WHERE user_id = $1`,
            [owner.id]
          );
          await grantClient.query(
            "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.security_pin.verify_failed', 'user', $1, 'denied')",
            [owner.id]
          );
          await grantClient.query("COMMIT");
          return reply.code(401).send({ verified: false, error: "Security PIN is incorrect." });
        }

        const unlocked = await grantClient.query<{ user_id: string }>(
          `UPDATE owner_security_credentials
              SET failed_attempts = 0, locked_until = NULL, updated_at = now()
            WHERE user_id = $1
              AND (locked_until IS NULL OR locked_until <= now())
            RETURNING user_id`,
          [owner.id]
        );
        if (!unlocked.rowCount) {
          await grantClient.query(
            "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.security_pin.locked', 'user', $1, 'denied')",
            [owner.id]
          );
          await grantClient.query("COMMIT");
          return reply.code(429).send({ error: "PIN verification is temporarily locked. Try again later." });
        }

        await grantClient.query(
          "DELETE FROM owner_action_grants WHERE user_id = $1 AND (expires_at <= now() OR consumed_at IS NOT NULL)",
          [owner.id]
        );
        // Keep only one outstanding authorization for this owner session. The
        // delete and insert share a transaction so parallel PIN checks cannot
        // leave multiple usable grants behind.
        await grantClient.query(
          "DELETE FROM owner_action_grants WHERE user_id = $1 AND session_token_hash = $2 AND consumed_at IS NULL",
          [owner.id, digest(sessionToken)]
        );
        await grantClient.query(
          `INSERT INTO owner_action_grants (user_id, session_token_hash, token_hash, scope, expires_at)
           VALUES ($1, $2, $3, $4, now() + interval '5 minutes')`,
          [owner.id, digest(sessionToken), digest(grantToken), request.body.scope]
        );
        await grantClient.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata) VALUES ($1, 'owner.security_pin.verified', 'user', $1, 'success', $2::jsonb)",
          [owner.id, JSON.stringify({ scope: request.body.scope })]
        );
        await grantClient.query("COMMIT");
      } catch (error) {
        try { await grantClient.query("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      } finally {
        grantClient.release();
      }
      setOwnerActionCookie(reply, grantToken);
      return reply.send({ verified: true, scope: request.body.scope, expiresInSeconds: OWNER_ACTION_GRANT_TTL_SECONDS });
    }
  );


  // Owner security management: session inventory, revocation, and PIN rotation.
  // Sensitive mutations consume a fresh, session-bound owner.security.manage grant.
  app.get("/auth/owner/security/sessions", async (request, reply) => {
    const owner = await loadSession(pool, request);
    if (!owner) return reply.code(401).send({ error: "Authentication required." });
    if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });
    const currentToken = cookieValue(request, SESSION_COOKIE);
    if (!currentToken) return reply.code(401).send({ error: "Authentication required." });
    const sessions = await pool.query<{
      id: string; created_at: Date; last_seen_at: Date; expires_at: Date;
      user_agent: string | null; current: boolean;
    }>(
      `SELECT id, created_at, last_seen_at, expires_at, user_agent,
              token_hash = $2 AS current
         FROM auth_sessions
        WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
        ORDER BY last_seen_at DESC
        LIMIT 100`,
      [owner.id, digest(currentToken)]
    );
    return reply.send({ sessions: sessions.rows });
  });

  app.post<{ Params: { sessionId: string } }>(
    "/auth/owner/security/sessions/:sessionId/revoke",
    {
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
      schema: {
        params: {
          type: "object", additionalProperties: false, required: ["sessionId"],
          properties: { sessionId: { type: "string", format: "uuid" } }
        }
      }
    },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });
      if (!(await consumeOwnerActionGrant(pool, request, reply, "owner.security.manage"))) {
        return reply.code(403).send({ error: "Verify your Security PIN to authorize this action." });
      }
      const currentToken = cookieValue(request, SESSION_COOKIE);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const target = await client.query<{ token_hash: string }>(
          "SELECT token_hash FROM auth_sessions WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL FOR UPDATE",
          [request.params.sessionId, owner.id]
        );
        if (!target.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(404).send({ error: "Active session not found." });
        }
        if (target.rows[0].token_hash === digest(currentToken ?? "")) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "Use sign out to end the current session." });
        }
        await client.query(
          "UPDATE auth_sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
          [request.params.sessionId, owner.id]
        );
        await client.query(
          "DELETE FROM owner_action_grants WHERE user_id = $1 AND session_token_hash = $2 AND consumed_at IS NULL",
          [owner.id, target.rows[0].token_hash]
        );
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.security.session_revoked', 'auth_session', $2, 'success')",
          [owner.id, request.params.sessionId]
        );
        await client.query("COMMIT");
        return reply.send({ revoked: true });
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      } finally {
        client.release();
      }
    }
  );

  app.post(
    "/auth/owner/security/audit",
    { config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });
      if (!(await consumeOwnerActionGrant(pool, request, reply, "owner.security.manage"))) {
        return reply.code(403).send({ error: "Verify your Security PIN to view security history." });
      }
      const events = await pool.query<{
        id: string; action: string; target_type: string | null; outcome: string;
        metadata: Record<string, unknown>; created_at: Date;
      }>(
        `SELECT id, action, target_type, outcome, metadata, created_at
           FROM audit_events
          WHERE actor_user_id = $1
            AND (
              action LIKE 'owner.security.%'
              OR action LIKE 'owner.action_grant.%'
              OR action LIKE 'owner.password.%'
              OR action LIKE 'owner.recovery_codes.%'
              OR action LIKE 'owner.identity.%'
              OR action LIKE 'owner.login.%'
              OR action LIKE 'owner.bootstrap.%'
              OR action LIKE 'auth.%'
            )
          ORDER BY created_at DESC
          LIMIT 100`,
        [owner.id]
      );
      return reply.send({ events: events.rows });
    }
  );

  // Owner identity management: verified email, verified phone, contact change OTP flows, and lost-contact recovery.
  app.get("/auth/owner/identity", async (request, reply) => {
    const owner = await loadSession(pool, request);
    if (!owner) return reply.code(401).send({ error: "Authentication required." });
    if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });

    const profileRes = await pool.query<{
      email: string;
      email_verified_at: Date | null;
      phone_number: string | null;
      phone_verified_at: Date | null;
    }>(
      "SELECT email, email_verified_at, phone_number, phone_verified_at FROM app_users WHERE id = $1 LIMIT 1",
      [owner.id]
    );
    const pendingRes = await pool.query<{
      id: string;
      challenge_type: string;
      target_channel: string;
      target_value: string;
      expires_at: Date;
    }>(
      `SELECT id, challenge_type, target_channel, target_value, expires_at
         FROM owner_identity_challenges
        WHERE user_id = $1
          AND challenge_type IN ('email_change', 'phone_change', 'lost_contact_recovery')
          AND consumed_at IS NULL
          AND expires_at > now()
        ORDER BY created_at DESC
        LIMIT 10`,
      [owner.id]
    );
    const profile = profileRes.rows[0];
    return reply.send({
      identity: {
        email: profile?.email ?? owner.email,
        emailVerifiedAt: profile?.email_verified_at ?? null,
        phoneNumber: profile?.phone_number ?? null,
        phoneVerifiedAt: profile?.phone_verified_at ?? null
      },
      pendingChallenges: pendingRes.rows.map(row => ({
        id: row.id,
        challengeType: row.challenge_type,
        targetChannel: row.target_channel,
        targetValue: row.target_value,
        expiresAt: row.expires_at
      })),
      delivery: {
        emailConfigured: contactDelivery.isEmailConfigured(),
        smsConfigured: contactDelivery.isSmsConfigured()
      }
    });
  });

  app.post<{ Body: OwnerEmailChangeRequestBody }>(
    "/auth/owner/identity/email/request-change",
    {
      config: { rateLimit: { max: 3, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["currentPassword", "newEmail"],
          properties: {
            currentPassword: { type: "string", minLength: 12, maxLength: 128 },
            newEmail: { type: "string", minLength: 3, maxLength: 254 }
          }
        }
      }
    },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });
      if (!(await consumeOwnerActionGrant(pool, request, reply, "owner.security.manage"))) {
        return reply.code(403).send({ error: "Verify your Security PIN to authorize this action." });
      }
      const newEmail = normalizeEmail(request.body.newEmail);
      if (!validEmail(newEmail) || newEmail === normalizeEmail(owner.email)) {
        return reply.code(400).send({ error: "Provide a valid replacement email address different from your current email." });
      }
      if (!contactDelivery.isEmailConfigured()) {
        return reply.code(503).send({ error: "Email delivery provider is not configured." });
      }
      const credentials = await pool.query<{ password_hash: string }>(
        "SELECT password_hash FROM user_credentials WHERE user_id = $1",
        [owner.id]
      );
      if (!credentials.rows[0] || !(await argon2.verify(credentials.rows[0].password_hash, request.body.currentPassword))) {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.identity.email_change_reauth_failed', 'user', $1, 'denied')",
          [owner.id]
        );
        return reply.code(401).send({ error: "Current Owner password verification failed." });
      }

      const code = generateOtpCode();
      const client = await pool.connect();
      let challengeId: string;
      try {
        await client.query("BEGIN");
        const inUse = await client.query(
          "SELECT 1 FROM app_users WHERE lower(email) = $1 AND id <> $2 LIMIT 1",
          [newEmail, owner.id]
        );
        if (inUse.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "That email address is already associated with an account." });
        }
        await client.query(
          `UPDATE owner_identity_challenges
              SET consumed_at = now()
            WHERE user_id = $1 AND challenge_type = 'email_change' AND consumed_at IS NULL`,
          [owner.id]
        );
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO owner_identity_challenges
             (user_id, challenge_type, target_channel, target_value, code_hash, expires_at)
           VALUES ($1, 'email_change', 'email', $2, $3, now() + interval '10 minutes')
           RETURNING id`,
          [owner.id, newEmail, digest(code)]
        );
        challengeId = inserted.rows[0].id;
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.identity.email_change_requested', 'user', $1, 'success')",
          [owner.id]
        );
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve error */ }
        throw error;
      } finally {
        client.release();
      }

      await contactDelivery.sendEmailVerification({
        to: newEmail,
        code,
        purpose: "owner_email_change"
      });
      await contactDelivery.sendEmailSecurityNotice({
        to: owner.email,
        subject: "FutureChange Master Owner email change requested",
        eventSummary: "A verified Master Owner session requested changing your primary email address. Your previous email stays active until verification completes."
      });
      return reply.send({
        pendingVerification: true,
        challengeId: challengeId!,
        targetEmail: newEmail,
        expiresInSeconds: OWNER_IDENTITY_CHALLENGE_TTL_SECONDS
      });
    }
  );

  app.post<{ Body: OwnerChallengeConfirmBody }>(
    "/auth/owner/identity/email/confirm-change",
    {
      config: { rateLimit: { max: 6, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["challengeId", "code"],
          properties: {
            challengeId: { type: "string", format: "uuid" },
            code: { type: "string", minLength: 6, maxLength: 6, pattern: "^[0-9]{6}$" }
          }
        }
      }
    },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });

      const currentSessionToken = cookieValue(request, SESSION_COOKIE);
      const client = await pool.connect();
      let updatedEmail: string | null = null;
      const previousEmail = owner.email;
      try {
        await client.query("BEGIN");
        const chRes = await client.query<{
          id: string;
          target_value: string;
          code_hash: string;
          failed_attempts: number;
          max_attempts: number;
        }>(
          `SELECT id, target_value, code_hash, failed_attempts, max_attempts
             FROM owner_identity_challenges
            WHERE id = $1
              AND user_id = $2
              AND challenge_type = 'email_change'
              AND consumed_at IS NULL
              AND expires_at > now()
            FOR UPDATE`,
          [request.body.challengeId, owner.id]
        );
        const challenge = chRes.rows[0];
        if (!challenge || challenge.failed_attempts >= challenge.max_attempts) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "Email verification challenge is invalid or expired." });
        }
        if (!digestMatches(request.body.code, challenge.code_hash)) {
          const nextAttempts = challenge.failed_attempts + 1;
          await client.query(
            `UPDATE owner_identity_challenges
                SET failed_attempts = $2,
                    consumed_at = CASE WHEN $2 >= max_attempts THEN now() ELSE NULL END
              WHERE id = $1`,
            [challenge.id, nextAttempts]
          );
          await client.query(
            "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.identity.email_change_failed', 'user', $1, 'denied')",
            [owner.id]
          );
          await client.query("COMMIT");
          return reply.code(400).send({ error: "Email verification code is incorrect." });
        }
        const conflict = await client.query(
          "SELECT 1 FROM app_users WHERE lower(email) = $1 AND id <> $2 LIMIT 1",
          [challenge.target_value, owner.id]
        );
        if (conflict.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "That email address is already associated with an account." });
        }
        await client.query(
          "UPDATE app_users SET email = $2, email_verified_at = now() WHERE id = $1",
          [owner.id, challenge.target_value]
        );
        await client.query(
          "UPDATE owner_identity_challenges SET verified_at = now(), consumed_at = now() WHERE id = $1",
          [challenge.id]
        );
        if (currentSessionToken && currentSessionToken.length <= 200) {
          await client.query(
            "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND token_hash <> $2 AND revoked_at IS NULL",
            [owner.id, digest(currentSessionToken)]
          );
        }
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.identity.email_changed', 'user', $1, 'success')",
          [owner.id]
        );
        await client.query("COMMIT");
        updatedEmail = challenge.target_value;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve error */ }
        throw error;
      } finally {
        client.release();
      }

      if (contactDelivery.isEmailConfigured() && previousEmail) {
        await contactDelivery.sendEmailSecurityNotice({
          to: previousEmail,
          subject: "FutureChange Master Owner email address changed",
          eventSummary: "Your Master Owner primary email address has been changed after verification."
        });
      }
      return reply.send({ changed: true, email: updatedEmail });
    }
  );

  app.post<{ Body: OwnerPhoneChangeRequestBody }>(
    "/auth/owner/identity/phone/request-change",
    {
      config: { rateLimit: { max: 3, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["currentPassword", "newPhone"],
          properties: {
            currentPassword: { type: "string", minLength: 12, maxLength: 128 },
            newPhone: { type: "string", minLength: 8, maxLength: 24 }
          }
        }
      }
    },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });
      if (!(await consumeOwnerActionGrant(pool, request, reply, "owner.security.manage"))) {
        return reply.code(403).send({ error: "Verify your Security PIN to authorize this action." });
      }
      const newPhone = normalizePhone(request.body.newPhone);
      if (!isValidE164Phone(newPhone)) {
        return reply.code(400).send({ error: "Enter a valid international phone number in E.164 format (for example +14155552671)." });
      }
      if (!contactDelivery.isSmsConfigured()) {
        return reply.code(503).send({ error: "SMS delivery provider is not configured." });
      }
      const credentials = await pool.query<{ password_hash: string }>(
        "SELECT password_hash FROM user_credentials WHERE user_id = $1",
        [owner.id]
      );
      if (!credentials.rows[0] || !(await argon2.verify(credentials.rows[0].password_hash, request.body.currentPassword))) {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.identity.phone_change_reauth_failed', 'user', $1, 'denied')",
          [owner.id]
        );
        return reply.code(401).send({ error: "Current Owner password verification failed." });
      }

      const currentContactRes = await pool.query<{ phone_number: string | null }>(
        "SELECT phone_number FROM app_users WHERE id = $1 LIMIT 1",
        [owner.id]
      );
      const previousPhone = currentContactRes.rows[0]?.phone_number ?? null;
      if (previousPhone === newPhone) {
        return reply.code(400).send({ error: "Provide a phone number different from your current verified phone number." });
      }

      const code = generateOtpCode();
      const client = await pool.connect();
      let challengeId: string;
      try {
        await client.query("BEGIN");
        const inUse = await client.query(
          "SELECT 1 FROM app_users WHERE phone_number = $1 AND id <> $2 LIMIT 1",
          [newPhone, owner.id]
        );
        if (inUse.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "That phone number is already associated with an account." });
        }
        await client.query(
          `UPDATE owner_identity_challenges
              SET consumed_at = now()
            WHERE user_id = $1 AND challenge_type = 'phone_change' AND consumed_at IS NULL`,
          [owner.id]
        );
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO owner_identity_challenges
             (user_id, challenge_type, target_channel, target_value, code_hash, expires_at)
           VALUES ($1, 'phone_change', 'phone', $2, $3, now() + interval '10 minutes')
           RETURNING id`,
          [owner.id, newPhone, digest(code)]
        );
        challengeId = inserted.rows[0].id;
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.identity.phone_change_requested', 'user', $1, 'success')",
          [owner.id]
        );
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve error */ }
        throw error;
      } finally {
        client.release();
      }

      await contactDelivery.sendPhoneOtp({
        to: newPhone,
        code,
        purpose: "owner_phone_change"
      });
      if (previousPhone) {
        await contactDelivery.sendPhoneSecurityNotice({
          to: previousPhone,
          message: "FutureChange security notice: a request to change your Master Owner phone number was initiated."
        });
      }
      if (contactDelivery.isEmailConfigured()) {
        await contactDelivery.sendEmailSecurityNotice({
          to: owner.email,
          subject: "FutureChange Master Owner phone change requested",
          eventSummary: "A verified Master Owner session requested changing your verified phone number. Your existing phone remains active until OTP verification completes."
        });
      }
      return reply.send({
        pendingVerification: true,
        challengeId: challengeId!,
        targetPhone: newPhone,
        expiresInSeconds: OWNER_IDENTITY_CHALLENGE_TTL_SECONDS
      });
    }
  );

  app.post<{ Body: OwnerChallengeConfirmBody }>(
    "/auth/owner/identity/phone/confirm-change",
    {
      config: { rateLimit: { max: 6, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["challengeId", "code"],
          properties: {
            challengeId: { type: "string", format: "uuid" },
            code: { type: "string", minLength: 6, maxLength: 6, pattern: "^[0-9]{6}$" }
          }
        }
      }
    },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });

      const currentSessionToken = cookieValue(request, SESSION_COOKIE);
      const client = await pool.connect();
      let updatedPhone: string | null = null;
      try {
        await client.query("BEGIN");
        const chRes = await client.query<{
          id: string;
          target_value: string;
          code_hash: string;
          failed_attempts: number;
          max_attempts: number;
        }>(
          `SELECT id, target_value, code_hash, failed_attempts, max_attempts
             FROM owner_identity_challenges
            WHERE id = $1
              AND user_id = $2
              AND challenge_type = 'phone_change'
              AND consumed_at IS NULL
              AND expires_at > now()
            FOR UPDATE`,
          [request.body.challengeId, owner.id]
        );
        const challenge = chRes.rows[0];
        if (!challenge || challenge.failed_attempts >= challenge.max_attempts) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "Phone verification challenge is invalid or expired." });
        }
        if (!digestMatches(request.body.code, challenge.code_hash)) {
          const nextAttempts = challenge.failed_attempts + 1;
          await client.query(
            `UPDATE owner_identity_challenges
                SET failed_attempts = $2,
                    consumed_at = CASE WHEN $2 >= max_attempts THEN now() ELSE NULL END
              WHERE id = $1`,
            [challenge.id, nextAttempts]
          );
          await client.query(
            "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.identity.phone_change_failed', 'user', $1, 'denied')",
            [owner.id]
          );
          await client.query("COMMIT");
          return reply.code(400).send({ error: "Phone verification OTP is incorrect." });
        }
        const conflict = await client.query(
          "SELECT 1 FROM app_users WHERE phone_number = $1 AND id <> $2 LIMIT 1",
          [challenge.target_value, owner.id]
        );
        if (conflict.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "That phone number is already associated with an account." });
        }
        await client.query(
          "UPDATE app_users SET phone_number = $2, phone_verified_at = now() WHERE id = $1",
          [owner.id, challenge.target_value]
        );
        await client.query(
          "UPDATE owner_identity_challenges SET verified_at = now(), consumed_at = now() WHERE id = $1",
          [challenge.id]
        );
        if (currentSessionToken && currentSessionToken.length <= 200) {
          await client.query(
            "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND token_hash <> $2 AND revoked_at IS NULL",
            [owner.id, digest(currentSessionToken)]
          );
        }
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.identity.phone_changed', 'user', $1, 'success')",
          [owner.id]
        );
        await client.query("COMMIT");
        updatedPhone = challenge.target_value;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve error */ }
        throw error;
      } finally {
        client.release();
      }
      return reply.send({ changed: true, phoneNumber: updatedPhone });
    }
  );

  app.post<{ Body: OwnerLostContactRequestBody }>(
    "/auth/owner/identity/lost-contact/request",
    {
      config: { rateLimit: { max: 3, timeWindow: "1 hour" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["currentPassword", "recoveryCode", "targetChannel", "newContact"],
          properties: {
            currentPassword: { type: "string", minLength: 12, maxLength: 128 },
            recoveryCode: { type: "string", minLength: 48, maxLength: 48, pattern: "^[a-f0-9]{48}$" },
            targetChannel: { type: "string", enum: ["email", "phone"] },
            newContact: { type: "string", minLength: 3, maxLength: 254 }
          }
        }
      }
    },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });
      if (!(await consumeOwnerActionGrant(pool, request, reply, "owner.security.manage"))) {
        return reply.code(403).send({ error: "Verify your Security PIN to authorize lost-contact recovery." });
      }

      const { targetChannel, recoveryCode, currentPassword } = request.body;
      const targetValue = targetChannel === "email"
        ? normalizeEmail(request.body.newContact)
        : normalizePhone(request.body.newContact);

      if (targetChannel === "email" && !validEmail(targetValue)) {
        return reply.code(400).send({ error: "Provide a valid replacement email address." });
      }
      if (targetChannel === "phone" && !isValidE164Phone(targetValue)) {
        return reply.code(400).send({ error: "Provide a valid replacement phone number in E.164 format." });
      }
      if (targetChannel === "email" && !contactDelivery.isEmailConfigured()) {
        return reply.code(503).send({ error: "Email delivery provider is not configured." });
      }
      if (targetChannel === "phone" && !contactDelivery.isSmsConfigured()) {
        return reply.code(503).send({ error: "SMS delivery provider is not configured." });
      }

      const credentials = await pool.query<{ password_hash: string }>(
        "SELECT password_hash FROM user_credentials WHERE user_id = $1",
        [owner.id]
      );
      if (!credentials.rows[0] || !(await argon2.verify(credentials.rows[0].password_hash, currentPassword))) {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.identity.lost_contact_denied', 'user', $1, 'denied')",
          [owner.id]
        );
        return reply.code(401).send({ error: "Current Owner password verification failed." });
      }

      const currentSessionToken = cookieValue(request, SESSION_COOKIE);
      const otpCode = generateOtpCode();
      const client = await pool.connect();
      let challengeId: string;
      try {
        await client.query("BEGIN");
        const rcMatch = await client.query<{ id: string }>(
          `SELECT id
             FROM owner_password_recovery_codes
            WHERE user_id = $1
              AND code_hash = $2
              AND used_at IS NULL
            FOR UPDATE`,
          [owner.id, digest(recoveryCode)]
        );
        const recoveryRow = rcMatch.rows[0];
        if (!recoveryRow) {
          await client.query(
            "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.identity.lost_contact_denied', 'user', $1, 'denied')",
            [owner.id]
          );
          await client.query("COMMIT");
          return reply.code(400).send({ error: "Lost-contact recovery verification failed." });
        }
        const consumedCode = await client.query(
          "UPDATE owner_password_recovery_codes SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id",
          [recoveryRow.id]
        );
        if (!consumedCode.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "Lost-contact recovery verification failed." });
        }

        const conflict = targetChannel === "email"
          ? await client.query("SELECT 1 FROM app_users WHERE lower(email) = $1 AND id <> $2 LIMIT 1", [targetValue, owner.id])
          : await client.query("SELECT 1 FROM app_users WHERE phone_number = $1 AND id <> $2 LIMIT 1", [targetValue, owner.id]);
        if (conflict.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "That replacement contact detail is already in use." });
        }

        await client.query(
          `UPDATE owner_identity_challenges
              SET consumed_at = now()
            WHERE user_id = $1 AND challenge_type = 'lost_contact_recovery' AND consumed_at IS NULL`,
          [owner.id]
        );
        const ch = await client.query<{ id: string }>(
          `INSERT INTO owner_identity_challenges
             (user_id, challenge_type, target_channel, target_value, code_hash, expires_at)
           VALUES ($1, 'lost_contact_recovery', $2, $3, $4, now() + interval '10 minutes')
           RETURNING id`,
          [owner.id, targetChannel, targetValue, digest(otpCode)]
        );
        challengeId = ch.rows[0].id;
        if (currentSessionToken && currentSessionToken.length <= 200) {
          await client.query(
            "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND token_hash <> $2 AND revoked_at IS NULL",
            [owner.id, digest(currentSessionToken)]
          );
        }
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata) VALUES ($1, 'owner.identity.lost_contact_requested', 'user', $1, 'success', $2::jsonb)",
          [owner.id, JSON.stringify({ channel: targetChannel })]
        );
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve error */ }
        throw error;
      } finally {
        client.release();
      }

      if (targetChannel === "email") {
        await contactDelivery.sendEmailVerification({
          to: targetValue,
          code: otpCode,
          purpose: "owner_lost_contact_recovery"
        });
      } else {
        await contactDelivery.sendPhoneOtp({
          to: targetValue,
          code: otpCode,
          purpose: "owner_lost_contact_recovery"
        });
      }
      return reply.send({
        pendingVerification: true,
        challengeId: challengeId!,
        targetChannel,
        targetValue,
        expiresInSeconds: OWNER_IDENTITY_CHALLENGE_TTL_SECONDS
      });
    }
  );

  app.post<{ Body: OwnerChallengeConfirmBody }>(
    "/auth/owner/identity/lost-contact/confirm",
    {
      config: { rateLimit: { max: 6, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["challengeId", "code"],
          properties: {
            challengeId: { type: "string", format: "uuid" },
            code: { type: "string", minLength: 6, maxLength: 6, pattern: "^[0-9]{6}$" }
          }
        }
      }
    },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });

      const client = await pool.connect();
      let recoveredChannel: "email" | "phone" | null = null;
      let recoveredValue: string | null = null;
      try {
        await client.query("BEGIN");
        const chRes = await client.query<{
          id: string;
          target_channel: "email" | "phone";
          target_value: string;
          code_hash: string;
          failed_attempts: number;
          max_attempts: number;
        }>(
          `SELECT id, target_channel, target_value, code_hash, failed_attempts, max_attempts
             FROM owner_identity_challenges
            WHERE id = $1
              AND user_id = $2
              AND challenge_type = 'lost_contact_recovery'
              AND consumed_at IS NULL
              AND expires_at > now()
            FOR UPDATE`,
          [request.body.challengeId, owner.id]
        );
        const challenge = chRes.rows[0];
        if (!challenge || challenge.failed_attempts >= challenge.max_attempts) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "Lost-contact recovery challenge is invalid or expired." });
        }
        if (!digestMatches(request.body.code, challenge.code_hash)) {
          const nextAttempts = challenge.failed_attempts + 1;
          await client.query(
            `UPDATE owner_identity_challenges
                SET failed_attempts = $2,
                    consumed_at = CASE WHEN $2 >= max_attempts THEN now() ELSE NULL END
              WHERE id = $1`,
            [challenge.id, nextAttempts]
          );
          await client.query(
            "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.identity.lost_contact_confirm_failed', 'user', $1, 'denied')",
            [owner.id]
          );
          await client.query("COMMIT");
          return reply.code(400).send({ error: "Verification code is incorrect." });
        }

        if (challenge.target_channel === "email") {
          const conflict = await client.query(
            "SELECT 1 FROM app_users WHERE lower(email) = $1 AND id <> $2 LIMIT 1",
            [challenge.target_value, owner.id]
          );
          if (conflict.rowCount) {
            await client.query("ROLLBACK");
            return reply.code(409).send({ error: "That email address is already in use." });
          }
          await client.query(
            "UPDATE app_users SET email = $2, email_verified_at = now() WHERE id = $1",
            [owner.id, challenge.target_value]
          );
        } else {
          const conflict = await client.query(
            "SELECT 1 FROM app_users WHERE phone_number = $1 AND id <> $2 LIMIT 1",
            [challenge.target_value, owner.id]
          );
          if (conflict.rowCount) {
            await client.query("ROLLBACK");
            return reply.code(409).send({ error: "That phone number is already in use." });
          }
          await client.query(
            "UPDATE app_users SET phone_number = $2, phone_verified_at = now() WHERE id = $1",
            [owner.id, challenge.target_value]
          );
        }

        await client.query(
          "UPDATE owner_identity_challenges SET verified_at = now(), consumed_at = now() WHERE id = $1",
          [challenge.id]
        );
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata) VALUES ($1, 'owner.identity.lost_contact_completed', 'user', $1, 'success', $2::jsonb)",
          [owner.id, JSON.stringify({ channel: challenge.target_channel })]
        );
        await client.query("COMMIT");
        recoveredChannel = challenge.target_channel;
        recoveredValue = challenge.target_value;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve error */ }
        throw error;
      } finally {
        client.release();
      }
      return reply.send({
        recovered: true,
        targetChannel: recoveredChannel,
        targetValue: recoveredValue
      });
    }
  );

  app.post<{ Body: SecurityPinBody }>(
    "/auth/owner/security-pin/change",
    {
      config: { rateLimit: { max: 3, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object", additionalProperties: false,
          required: ["pin", "confirmPin", "password"],
          properties: {
            pin: { type: "string", minLength: 6, maxLength: 12, pattern: "^[0-9]+$" },
            confirmPin: { type: "string", minLength: 6, maxLength: 12, pattern: "^[0-9]+$" },
            password: { type: "string", minLength: 12, maxLength: 128 }
          }
        }
      }
    },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });
      if (!(await consumeOwnerActionGrant(pool, request, reply, "owner.security.manage"))) {
        return reply.code(403).send({ error: "Verify your Security PIN to authorize this action." });
      }
      if (!isValidOwnerSecurityPin(request.body.pin) || request.body.pin !== request.body.confirmPin) {
        return reply.code(400).send({ error: "PINs must match and contain 6 to 12 digits." });
      }
      const ownerPassword = request.body.password;
      if (!ownerPassword || !validPassword(ownerPassword)) {
        return reply.code(400).send({ error: "Re-enter your Master Owner password to change the Security PIN." });
      }
      const credentials = await pool.query<{ password_hash: string }>(
        "SELECT password_hash FROM user_credentials WHERE user_id = $1",
        [owner.id]
      );
      if (!credentials.rows[0] || !(await argon2.verify(credentials.rows[0].password_hash, ownerPassword))) {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.security_pin.change_reauth_failed', 'user', $1, 'denied')",
          [owner.id]
        );
        return reply.code(401).send({ error: "Owner password verification failed." });
      }
      const pinHash = await argon2.hash(request.body.pin, {
        type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1
      });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const changed = await client.query(
          `UPDATE owner_security_credentials
              SET pin_hash = $2, failed_attempts = 0, locked_until = NULL, updated_at = now()
            WHERE user_id = $1
            RETURNING user_id`,
          [owner.id, pinHash]
        );
        if (!changed.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "Configure your Security PIN before changing it." });
        }
        await client.query(
          "DELETE FROM owner_action_grants WHERE user_id = $1 AND consumed_at IS NULL",
          [owner.id]
        );
        const currentSessionToken = cookieValue(request, SESSION_COOKIE);
        if (currentSessionToken && currentSessionToken.length <= 200) {
          await client.query(
            "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND token_hash = $2 AND revoked_at IS NULL",
            [owner.id, digest(currentSessionToken)]
          );
        }
        const rotatedSessionToken = await createSession(client, owner.id, request.headers["user-agent"]);
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.security_pin.changed', 'user', $1, 'success')",
          [owner.id]
        );
        await client.query("COMMIT");
        setSessionCookie(reply, rotatedSessionToken);
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      } finally {
        client.release();
      }
      clearOwnerActionCookie(reply);
      return reply.send({ changed: true });
    }
  );

  app.post<{ Body: OwnerRecoveryCodesBody }>(
    "/auth/owner/recovery-codes/regenerate",
    {
      config: { rateLimit: { max: 3, timeWindow: "1 hour" } },
      schema: {
        body: {
          type: "object", additionalProperties: false, required: ["currentPassword"],
          properties: { currentPassword: { type: "string", minLength: 12, maxLength: 128 } }
        }
      }
    },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });
      if (!(await consumeOwnerActionGrant(pool, request, reply, "owner.security.manage"))) {
        return reply.code(403).send({ error: "Verify your Security PIN to authorize this action." });
      }
      const credentials = await pool.query<{ password_hash: string }>(
        "SELECT password_hash FROM user_credentials WHERE user_id = $1",
        [owner.id]
      );
      if (!credentials.rows[0] || !(await argon2.verify(credentials.rows[0].password_hash, request.body.currentPassword))) {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.recovery_codes.regeneration_denied', 'user', $1, 'denied')",
          [owner.id]
        );
        return reply.code(401).send({ error: "Owner password verification failed." });
      }

      const codes = Array.from({ length: 10 }, () => randomBytes(24).toString("hex"));
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          "DELETE FROM owner_password_recovery_codes WHERE user_id = $1 AND used_at IS NULL",
          [owner.id]
        );
        for (const code of codes) {
          await client.query(
            "INSERT INTO owner_password_recovery_codes (user_id, code_hash) VALUES ($1, $2)",
            [owner.id, digest(code)]
          );
        }
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata) VALUES ($1, 'owner.recovery_codes.regenerated', 'user', $1, 'success', jsonb_build_object('count', 10))",
          [owner.id]
        );
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      } finally {
        client.release();
      }
      return reply.send({
        recoveryCodes: codes,
        warning: "These codes are shown once. Store them offline in a secure place. Generating new codes invalidates all previous unused codes."
      });
    }
  );

  // Email OTP recovery for the existing Master Owner account. This never enrolls or replaces an owner.
  app.post<{ Body: { email: string } }>(
    "/auth/owner/password/recovery/request",
    {
      config: { rateLimit: { max: 3, timeWindow: "1 hour" } },
      schema: { body: {
        type: "object", additionalProperties: false, required: ["email"],
        properties: { email: { type: "string", minLength: 3, maxLength: 254 } }
      } }
    },
    async (request, reply) => {
      const email = normalizeEmail(request.body.email);
      if (!validEmail(email)) {
        return reply.code(400).send({ error: "Enter the email address registered to Master Owner." });
      }
      if (!contactDelivery.isEmailConfigured()) {
        return reply.code(503).send({ error: "Email OTP delivery is not configured on the server yet." });
      }
      const code = generateOtpCode();
      const client = await pool.connect();
      let challengeId: string | null = null;
      let ownerId: string | null = null;
      try {
        await client.query("BEGIN");
        const owner = await client.query<{ id: string }>(
          `SELECT u.id
             FROM app_users u
             JOIN platform_roles pr ON pr.user_id = u.id
            WHERE lower(u.email) = $1
              AND pr.role = 'master_owner'
              AND pr.revoked_at IS NULL
            LIMIT 1
            FOR UPDATE OF u`,
          [email]
        );
        ownerId = owner.rows[0]?.id ?? null;
        if (ownerId) {
          await client.query(
            `UPDATE owner_password_reset_challenges
                SET consumed_at = now()
              WHERE user_id = $1 AND consumed_at IS NULL`,
            [ownerId]
          );
          const inserted = await client.query<{ id: string }>(
            `INSERT INTO owner_password_reset_challenges (user_id, code_hash, expires_at)
             VALUES ($1, $2, now() + interval '10 minutes')
             RETURNING id`,
            [ownerId, digest(code)]
          );
          challengeId = inserted.rows[0].id;
          await client.query(
            "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.password.otp_requested', 'user', $1, 'success')",
            [ownerId]
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      } finally {
        client.release();
      }
      if (ownerId && challengeId) {
        try {
          await contactDelivery.sendEmailVerification({
            to: email, code, purpose: "master_owner_password_recovery"
          });
        } catch {
          await pool.query(
            "UPDATE owner_password_reset_challenges SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL",
            [challengeId]
          );
          return reply.code(503).send({ error: "The email provider could not deliver the OTP. Please try again later." });
        }
      }
      // Same response for unknown and known addresses to avoid account enumeration.
      return reply.send({
        sent: true,
        message: "If this address belongs to the existing Master Owner account, a verification code has been sent.",
        expiresInSeconds: OWNER_IDENTITY_CHALLENGE_TTL_SECONDS
      });
    }
  );

  app.post<{ Body: { email: string; challengeId: string; code: string; newPassword: string; confirmPassword: string } }>(
    "/auth/owner/password/recovery/verify",
    {
      config: { rateLimit: { max: 6, timeWindow: "15 minutes" } },
      schema: { body: {
        type: "object", additionalProperties: false,
        required: ["email", "code", "newPassword", "confirmPassword"],
        properties: {
          email: { type: "string", minLength: 3, maxLength: 254 },
          code: { type: "string", minLength: 6, maxLength: 6, pattern: "^[0-9]{6}$" },
          newPassword: { type: "string", minLength: 12, maxLength: 128 },
          confirmPassword: { type: "string", minLength: 12, maxLength: 128 }
        }
      } }
    },
    async (request, reply) => {
      const email = normalizeEmail(request.body.email);
      const { code, newPassword, confirmPassword } = request.body;
      if (!validEmail(email) || !validPassword(newPassword) || newPassword !== confirmPassword) {
        return reply.code(400).send({ error: "Recovery could not be completed. Check the supplied details." });
      }
      const replacementSessionToken = randomBytes(32).toString("base64url");
      const replacementPasswordHash = await argon2.hash(newPassword, {
        type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1
      });
      const client = await pool.connect();
      let ownerId: string | null = null;
      let ownerEmail: string | null = null;
      try {
        await client.query("BEGIN");
        const found = await client.query<{
          owner_id: string; email: string; challenge_id: string; code_hash: string; failed_attempts: number; max_attempts: number;
        }>(
          `SELECT u.id AS owner_id, u.email, c.id AS challenge_id,
                  c.code_hash, c.failed_attempts, c.max_attempts
             FROM owner_password_reset_challenges c
             JOIN app_users u ON u.id = c.user_id
             JOIN platform_roles pr ON pr.user_id = u.id
            WHERE lower(u.email) = $1
              AND pr.role = 'master_owner' AND pr.revoked_at IS NULL
              AND c.consumed_at IS NULL AND c.expires_at > now()
            ORDER BY c.created_at DESC
            LIMIT 1
            FOR UPDATE OF c, u`,
          [email]
        );
        const challenge = found.rows[0];
        if (!challenge || challenge.failed_attempts >= challenge.max_attempts) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "The verification code is invalid or expired. Request a new code." });
        }
        if (!digestMatches(code, challenge.code_hash)) {
          await client.query(
            `UPDATE owner_password_reset_challenges
                SET failed_attempts = failed_attempts + 1,
                    consumed_at = CASE WHEN failed_attempts + 1 >= max_attempts THEN now() ELSE NULL END
              WHERE id = $1`,
            [challenge.challenge_id]
          );
          await client.query(
            "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.password.otp_failed', 'user', $1, 'denied')",
            [challenge.owner_id]
          );
          await client.query("COMMIT");
          return reply.code(400).send({ error: "The verification code is incorrect or expired." });
        }
        ownerId = challenge.owner_id;
        ownerEmail = challenge.email;
        await client.query(
          "UPDATE owner_password_reset_challenges SET consumed_at = now(), verified_at = now() WHERE id = $1",
          [challenge.challenge_id]
        );
        await client.query(
          `INSERT INTO user_credentials
             (user_id, password_hash, password_changed_at, password_version, failed_login_count, locked_until, updated_at)
           VALUES ($1, $2, now(), 1, 0, NULL, now())
           ON CONFLICT (user_id) DO UPDATE
             SET password_hash = EXCLUDED.password_hash,
                 password_changed_at = now(),
                 password_version = user_credentials.password_version + 1,
                 failed_login_count = 0, locked_until = NULL, updated_at = now()`,
          [ownerId, replacementPasswordHash]
        );
        await client.query(
          "UPDATE owner_password_reset_challenges SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL",
          [ownerId]
        );
        await client.query(
          "UPDATE owner_password_recovery_codes SET used_at = now() WHERE user_id = $1 AND used_at IS NULL",
          [ownerId]
        );
        await client.query(
          "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
          [ownerId]
        );
        await client.query("DELETE FROM owner_action_grants WHERE user_id = $1", [ownerId]);
        await client.query(
          "INSERT INTO auth_sessions (user_id, token_hash, expires_at, user_agent) VALUES ($1, $2, now() + interval '8 hours', $3)",
          [ownerId, digest(replacementSessionToken), sanitizeUserAgent(request.headers["user-agent"])]
        );
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.password.recovered_by_email_otp', 'user', $1, 'success')",
          [ownerId]
        );
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      } finally {
        client.release();
      }
      if (!ownerId || !ownerEmail) {
        return reply.code(400).send({ error: "Recovery could not be completed. Check the supplied details." });
      }
      setSessionCookie(reply, replacementSessionToken);
      clearOwnerActionCookie(reply);
      try {
        await contactDelivery.sendEmailSecurityNotice({
          to: ownerEmail,
          subject: "FutureChange Master Owner password changed",
          eventSummary: "Your Master Owner password was reset after email OTP verification. All previous sessions were revoked."
        });
      } catch {
        // Password reset is committed; delivery failure must not undo account recovery.
      }
      return reply.send({ recovered: true, sessionsRevoked: true });
    }
  );

  app.post<{ Body: OwnerPasswordRecoveryBody }>(
    "/auth/owner/password/recover",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 hour" } },
      schema: {
        body: {
          type: "object", additionalProperties: false,
          required: ["email", "recoveryCode", "newPassword", "confirmPassword"],
          properties: {
            email: { type: "string", minLength: 3, maxLength: 254 },
            recoveryCode: { type: "string", minLength: 48, maxLength: 48, pattern: "^[a-f0-9]{48}$" },
            newPassword: { type: "string", minLength: 12, maxLength: 128 },
            confirmPassword: { type: "string", minLength: 12, maxLength: 128 }
          }
        }
      }
    },
    async (request, reply) => {
      const email = normalizeEmail(request.body.email);
      const { recoveryCode, newPassword, confirmPassword } = request.body;
      if (!validEmail(email) || !validPassword(newPassword) || newPassword !== confirmPassword) {
        return reply.code(400).send({ error: "Recovery could not be completed. Check the supplied details." });
      }
      const replacementSessionToken = randomBytes(32).toString("base64url");
      const client = await pool.connect();
      let recoveredUserId: string | null = null;
      try {
        await client.query("BEGIN");
        const ownerAccount = await client.query<{ id: string }>(
          `SELECT u.id
             FROM app_users u
             JOIN platform_roles pr ON pr.user_id = u.id
            WHERE lower(u.email) = $1
              AND pr.role = 'master_owner'
              AND pr.revoked_at IS NULL
            LIMIT 1`,
          [email]
        );
        const ownerUserId = ownerAccount.rows[0]?.id ?? null;
        if (ownerUserId) {
          const recentFailures = await client.query<{ count: string }>(
            `SELECT count(*)::text AS count
               FROM audit_events
              WHERE actor_user_id = $1
                AND action = 'owner.password.recovery_denied'
                AND created_at >= now() - interval '1 hour'`,
            [ownerUserId]
          );
          if (Number(recentFailures.rows[0]?.count ?? 0) >= 10) {
            await client.query(
              "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.password.recovery_throttled', 'owner_account', $1, 'denied')",
              [ownerUserId]
            );
            await client.query("COMMIT");
            return reply.code(400).send({ error: "Recovery could not be completed. Check the supplied details." });
          }
        }

        const match = await client.query<{ id: string; user_id: string }>(
          `SELECT rc.id, rc.user_id
             FROM owner_password_recovery_codes rc
             JOIN app_users u ON u.id = rc.user_id
             JOIN platform_roles pr ON pr.user_id = u.id
            WHERE lower(u.email) = $1
              AND rc.code_hash = $2
              AND rc.used_at IS NULL
              AND pr.role = 'master_owner'
              AND pr.revoked_at IS NULL
            FOR UPDATE OF rc`,
          [email, digest(recoveryCode)]
        );
        const recovery = match.rows[0];
        if (!recovery) {
          await client.query(
            "INSERT INTO audit_events (actor_user_id, action, target_type, outcome) VALUES ($1, 'owner.password.recovery_denied', 'owner_account', 'denied')",
            [ownerUserId]
          );
          await client.query("COMMIT");
          return reply.code(400).send({ error: "Recovery could not be completed. Check the supplied details." });
        }
        const replacementPasswordHash = await argon2.hash(newPassword, {
          type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1
        });
        recoveredUserId = recovery.user_id;
        const consumed = await client.query(
          "UPDATE owner_password_recovery_codes SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id",
          [recovery.id]
        );
        if (!consumed.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "Recovery could not be completed. Check the supplied details." });
        }
        await client.query(
          "UPDATE owner_password_recovery_codes SET used_at = now() WHERE user_id = $1 AND used_at IS NULL",
          [recovery.user_id]
        );
        const changed = await client.query(
          `UPDATE user_credentials
              SET password_hash = $2, password_changed_at = now(),
                  password_version = password_version + 1,
                  failed_login_count = 0, locked_until = NULL, updated_at = now()
            WHERE user_id = $1
            RETURNING user_id`,
          [recovery.user_id, replacementPasswordHash]
        );
        if (!changed.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "Recovery could not be completed. Check the supplied details." });
        }
        await client.query(
          "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
          [recovery.user_id]
        );
        await client.query(
          "DELETE FROM owner_action_grants WHERE user_id = $1",
          [recovery.user_id]
        );
        await client.query(
          "INSERT INTO auth_sessions (user_id, token_hash, expires_at, user_agent) VALUES ($1, $2, now() + interval '8 hours', $3)",
          [recovery.user_id, digest(replacementSessionToken), sanitizeUserAgent(request.headers["user-agent"])]
        );
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.password.recovered', 'user', $1, 'success')",
          [recovery.user_id]
        );
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      } finally {
        client.release();
      }
      if (!recoveredUserId) return reply.code(400).send({ error: "Recovery could not be completed. Check the supplied details." });
      setSessionCookie(reply, replacementSessionToken);
      clearOwnerActionCookie(reply);
      return reply.send({ recovered: true, sessionsRevoked: true });
    }
  );

  app.post<{ Body: OwnerPasswordChangeBody }>(
    "/auth/owner/password/change",
    {
      config: { rateLimit: { max: 3, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["currentPassword", "newPassword", "confirmPassword"],
          properties: {
            currentPassword: { type: "string", minLength: 12, maxLength: 128 },
            newPassword: { type: "string", minLength: 12, maxLength: 128 },
            confirmPassword: { type: "string", minLength: 12, maxLength: 128 }
          }
        }
      }
    },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") return reply.code(403).send({ error: "Master Owner access required." });
      if (!(await consumeOwnerActionGrant(pool, request, reply, "owner.security.manage"))) {
        return reply.code(403).send({ error: "Verify your Security PIN to authorize this action." });
      }

      const { currentPassword, newPassword, confirmPassword } = request.body;
      if (!validPassword(currentPassword) || !validPassword(newPassword) || newPassword !== confirmPassword) {
        return reply.code(400).send({ error: "Passwords must match and contain 12 to 128 UTF-8 bytes." });
      }
      const credentials = await pool.query<{ password_hash: string }>(
        "SELECT password_hash FROM user_credentials WHERE user_id = $1",
        [owner.id]
      );
      const currentHash = credentials.rows[0]?.password_hash;
      if (!currentHash || !(await argon2.verify(currentHash, currentPassword))) {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.password.change_reauth_failed', 'user', $1, 'denied')",
          [owner.id]
        );
        return reply.code(401).send({ error: "Current Owner password verification failed." });
      }
      if (await argon2.verify(currentHash, newPassword)) {
        return reply.code(400).send({ error: "Choose a new password that is different from the current password." });
      }

      const sessionToken = cookieValue(request, SESSION_COOKIE);
      if (!sessionToken) return reply.code(401).send({ error: "Authentication required." });
      const replacementSessionToken = randomBytes(32).toString("base64url");
      const replacementPasswordHash = await argon2.hash(newPassword, {
        type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1
      });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const changed = await client.query(
          `UPDATE user_credentials
              SET password_hash = $2, password_changed_at = now(),
                  password_version = password_version + 1,
                  failed_login_count = 0, locked_until = NULL, updated_at = now()
            WHERE user_id = $1
            RETURNING user_id`,
          [owner.id, replacementPasswordHash]
        );
        if (!changed.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(409).send({ error: "Owner password credentials are not configured." });
        }
        await client.query(
          "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
          [owner.id]
        );
        await client.query(
          "INSERT INTO auth_sessions (user_id, token_hash, expires_at, user_agent) VALUES ($1, $2, now() + interval '8 hours', $3)",
          [owner.id, digest(replacementSessionToken), sanitizeUserAgent(request.headers["user-agent"])]
        );
        await client.query(
          "DELETE FROM owner_action_grants WHERE user_id = $1",
          [owner.id]
        );
        await client.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'owner.password.changed', 'user', $1, 'success')",
          [owner.id]
        );
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      } finally {
        client.release();
      }
      setSessionCookie(reply, replacementSessionToken);
      clearOwnerActionCookie(reply);
      return reply.send({ changed: true, sessionsRevoked: true });
    }
  );

  app.get(
    "/auth/me",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      return reply.send({
        user: { id: user.id, email: user.email, displayName: user.display_name, role: user.role }
      });
    }
  );

  app.post(
    "/auth/logout",
    { config: { rateLimit: { max: 20, timeWindow: "15 minutes" } } },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      const token = cookieValue(request, SESSION_COOKIE);
      if (token && token.length <= 200) {
        const tokenHash = digest(token);
        await pool.query(
          "UPDATE auth_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL",
          [tokenHash]
        );
        if (owner?.role === "master_owner") {
          await pool.query(
            "DELETE FROM owner_action_grants WHERE user_id = $1 AND session_token_hash = $2 AND consumed_at IS NULL",
            [owner.id, tokenHash]
          );
        }
      }
      if (owner) {
        await pool.query(
          "INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome) VALUES ($1, 'auth.logout', 'user', $1, 'success')",
          [owner.id]
        );
      }
      clearSessionCookie(reply);
      clearOwnerActionCookie(reply);
      return reply.code(204).send();
    }
  );
}
