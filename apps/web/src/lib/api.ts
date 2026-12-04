export const API_BASE = import.meta.env.VITE_API_BASE_URL ?? "";

export type AppView =
  | "landing"
  | "auth"
  | "individual"
  | "resume-builder"
  | "job-discovery"
  | "ai-assistant"
  | "job-agent"
  | "agency"
  | "business"
  | "workspaces"
  | "activity"
  | "settings"
  | "owner-admin";

export type ApiSessionUser = {
  id: string;
  email: string;
  displayName: string | null;
  role: string | null;
  emailVerified: boolean;
};

export type ApiWorkspace = {
  id: string;
  workspace_type: "personal" | "agency" | "business" | "enterprise";
  name: string;
  organization_id: string | null;
  organization_name: string | null;
  membership_role: "owner" | "admin" | "member" | "viewer" | null;
};

export type ApiPrivateResource = {
  id: string;
  resource_type: "career_profile" | "resume" | "cover_letter" | "private_document";
  title: string;
  content_summary: string;
  created_at: string;
  updated_at?: string;
};

export type ApiDataGrant = {
  id: string;
  organization_id: string;
  resource_type: "career_profile" | "resume" | "cover_letter" | "private_document";
  resource_id: string;
  purpose: string;
  granted_at: string;
  expires_at: string | null;
  revoked_at: string | null;
};

export type ApiActivityEvent = {
  id: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  outcome: string;
  metadata?: Record<string, unknown>;
  created_at: string;
};

export type ApiResult<T = Record<string, unknown>> = {
  ok: boolean;
  status: number;
  networkError: boolean;
  data: T | null;
  error: string | null;
};

export async function apiRequest<T = Record<string, unknown>>(
  path: string,
  options: { method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown } = {}
): Promise<ApiResult<T>> {
  const method = options.method ?? (options.body !== undefined ? "POST" : "GET");
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      credentials: "include",
      headers: options.body === undefined
        ? { "X-Requested-With": "FutureChangeWeb" }
        : { "Content-Type": "application/json", "X-Requested-With": "FutureChangeWeb" },
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    });

    const data = response.status === 204
      ? null
      : (await response.json().catch(() => null)) as (T & { error?: string }) | null;

    const isProxyOffline =
      (response.status === 500 || response.status === 502 || response.status === 503 || response.status === 504) &&
      data === null;
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        networkError: isProxyOffline,
        data: data as T | null,
        error: data?.error ?? (isProxyOffline ? "API server is currently offline in this preview." : `Request failed (${response.status}).`)
      };
    }

    return {
      ok: true,
      status: response.status,
      networkError: false,
      data: data as T | null,
      error: null
    };
  } catch {
    return {
      ok: false,
      status: 0,
      networkError: true,
      data: null,
      error: "Unable to reach the FutureChange API server."
    };
  }
}

export function safeHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "—";
  return new Date(parsed).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric"
  });
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "—";
  return new Date(parsed).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}
