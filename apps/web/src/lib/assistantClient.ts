import type { ApiSessionUser, AppView } from "./api";

export type AssistantPromptRequest = {
  prompt: string;
  currentView: AppView;
  viewLabel: string;
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
};

export type AssistantResponseResult = {
  connected: boolean;
  status: "unavailable" | "error" | "ok";
  headline: string;
  message: string;
  suggestedView?: AppView;
  suggestedLabel?: string;
};

const VIEW_SUGGESTION_MAP: Partial<Record<AppView, { view: AppView; label: string }>> = {
  "resume-builder": { view: "resume-builder", label: "Continue in AI Resume Builder" },
  "job-discovery": { view: "job-agent", label: "Review Job Agent Permissions" },
  "job-agent": { view: "job-agent", label: "Inspect Advance Consent Controls" },
  agency: { view: "workspaces", label: "Manage Agency Team & Access" },
  business: { view: "workspaces", label: "Manage Employer Team & Grants" },
  workspaces: { view: "workspaces", label: "Review Tenant Access Grants" },
  "owner-admin": { view: "owner-admin", label: "Open Security PIN Controls" },
  settings: { view: "settings", label: "Appearance Settings" }
};

/**
 * Clean integration boundary for the future Stage 4/10 FutureChange AI Assistant backend.
 * Currently, no conversational AI orchestration route is implemented in apps/api/src.
 * Never fabricates AI answers, executes unauthenticated cross-tenant queries, or fakes actions.
 */
export async function submitAssistantPrompt(
  input: AssistantPromptRequest
): Promise<AssistantResponseResult> {
  if (!input.user) {
    return {
      connected: false,
      status: "unavailable",
      headline: "Authentication Required",
      message:
        "Sign in first so FutureChange AI can enforce personal, agency, or business workspace boundaries before processing any request."
    };
  }

  const suggestion = VIEW_SUGGESTION_MAP[input.currentView] ?? {
    view: "ai-assistant",
    label: "Open AI Career Assistant Details"
  };

  if (input.apiOnline === false) {
    return {
      connected: false,
      status: "unavailable",
      headline: "AI Assistant Backend Not Connected (Preview Offline)",
      message:
        "The Fastify API server and Stage 4/10 AI orchestration service are not connected in this environment. No prompt was transmitted or fabricated.",
      suggestedView: suggestion.view,
      suggestedLabel: suggestion.label
    };
  }

  return {
    connected: false,
    status: "unavailable",
    headline: "AI Assistant Orchestration Service Pending (Stage 4/10)",
    message: `Your message regarding "${input.viewLabel}" was not sent to an external model or executed as an action. Real FutureChange AI responses will activate once the server-side conversational AI endpoint and role-scoped retrieval guardrails are connected.`,
    suggestedView: suggestion.view,
    suggestedLabel: suggestion.label
  };
}
