import { apiRequest, type ApiSessionUser, type AppView } from "./api";

export type AssistantChatMessage = { role: "user" | "model"; text: string };

export type AssistantPromptRequest = {
  prompt: string;
  history: AssistantChatMessage[];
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

/** Sends the current message and a bounded conversation history to the authenticated AI route. */
export async function submitAssistantPrompt(
  input: AssistantPromptRequest
): Promise<AssistantResponseResult> {
  if (!input.user) {
    return {
      connected: false,
      status: "unavailable",
      headline: "Authentication Required",
      message: "Sign in first to use FutureChange AI."
    };
  }

  const suggestion = VIEW_SUGGESTION_MAP[input.currentView] ?? {
    view: "ai-assistant" as AppView,
    label: "Open AI Career Assistant Details"
  };

  if (input.apiOnline === false) {
    return {
      connected: false,
      status: "unavailable",
      headline: "FutureChange API Offline",
      message: "The FutureChange API is not reachable. Please try again when it is online.",
      suggestedView: suggestion.view,
      suggestedLabel: suggestion.label
    };
  }

  const messages = [
    ...input.history.slice(-18),
    { role: "user" as const, text: input.prompt }
  ];
  const result = await apiRequest<{ answer?: string; provider?: string; model?: string }>(
    "/ai/chat",
    { method: "POST", body: { messages } }
  );

  if (result.ok && result.data?.answer) {
    return {
      connected: true,
      status: "ok",
      headline: result.data.provider ? `${result.data.provider} is responding` : "FutureChange AI",
      message: result.data.answer
    };
  }

  return {
    connected: false,
    status: result.status === 503 || result.networkError ? "unavailable" : "error",
    headline: result.status === 503 ? "AI Provider Not Configured" : "AI Request Failed",
    message: result.error ?? "FutureChange could not get an answer from the AI provider.",
    suggestedView: suggestion.view,
    suggestedLabel: suggestion.label
  };
}
