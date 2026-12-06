const LOCAL_TEST_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "db", "postgres"]);

const BLOCKED_PRODUCTION_DB_NAMES = new Set([
  "postgres",
  "neondb",
  "futurechange",
  "futurechange_prod",
  "futurechange_production",
  "prod",
  "production",
  "main",
  "live",
  "primary",
  "defaultdb"
]);

const PRODUCTION_NAME_SEGMENT = /(^|[_.-])(prod|production|main|primary|live)([_.-]|$)/i;
const DISPOSABLE_DB_SEGMENT = /(^|[_-])(test|tmp|temp|disposable|ephemeral|ci|scratch|stage\d+)([_-]|$)/i;

export const REMOTE_DISPOSABLE_CONFIRMATION_VALUE = "I_CONFIRM_DISPOSABLE_TEST_BRANCH";

export function assertDisposableTestDatabase(
  rawUrl: string,
  env: NodeJS.ProcessEnv = process.env
): { hostname: string; database: string; isLocal: boolean } {
  if (env.NODE_ENV === "production") {
    throw new Error(
      "Refusing destructive PostgreSQL integration tests because NODE_ENV=production."
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      "Refusing destructive PostgreSQL integration tests: connection URL could not be parsed safely."
    );
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      "Refusing destructive PostgreSQL integration tests: only postgres:// or postgresql:// URLs are permitted."
    );
  }

  const hostname = parsed.hostname.trim().toLowerCase();
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, "")).trim().toLowerCase();

  if (!hostname || !database) {
    throw new Error(
      "Refusing destructive PostgreSQL integration tests: target host and database name could not be positively identified."
    );
  }

  if (BLOCKED_PRODUCTION_DB_NAMES.has(database) || PRODUCTION_NAME_SEGMENT.test(database)) {
    throw new Error(
      `Refusing destructive PostgreSQL integration tests against protected or production database "${database}".`
    );
  }

  if (!DISPOSABLE_DB_SEGMENT.test(database)) {
    throw new Error(
      `Refusing destructive PostgreSQL integration tests: database "${database}" is not positively identified as disposable (expected test/tmp/disposable/ci naming).`
    );
  }

  const isLocal = LOCAL_TEST_HOSTS.has(hostname);
  if (!isLocal) {
    if (PRODUCTION_NAME_SEGMENT.test(hostname)) {
      throw new Error(
        `Refusing destructive PostgreSQL integration tests against production-like host "${hostname}".`
      );
    }

    if (env.ALLOW_DESTRUCTIVE_REMOTE_TEST_DB !== REMOTE_DISPOSABLE_CONFIRMATION_VALUE) {
      throw new Error(
        `Refusing destructive PostgreSQL integration tests against remote host "${hostname}". Use a local disposable database, or if targeting an explicitly isolated disposable cloud test branch, set ALLOW_DESTRUCTIVE_REMOTE_TEST_DB=${REMOTE_DISPOSABLE_CONFIRMATION_VALUE}.`
      );
    }
  }

  return { hostname, database, isLocal };
}
