import { apiRequest, type ApiSessionUser, type AppView } from "./api";

export type AssistantPromptRequest = {
  prompt: string;
  currentView: AppView;
  viewLabel: string;
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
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

export async function submitAssistantPrompt(
  input: AssistantPromptRequest
): Promise<AssistantResponseResult> {
  if (!input.user) {
    return {
      connected: false,
      status: "unavailable",
      headline: "Authentication Required",
      message: "Sign in first so FutureChange AI can protect your account and workspace boundaries."
    };
  }

  const suggestion = VIEW_SUGGESTION_MAP[input.currentView] ?? {
    view: "ai-assistant" as AppView,
    label: "Open AI Career Assistant"
  };

  if (input.apiOnline === false) {
    return {
      connected: false,
      status: "unavailable",
      headline: "AI Service Unavailable",
      message: "The FutureChange API is offline. Your message was not sent.",
      suggestedView: suggestion.view,
      suggestedLabel: suggestion.label
    };
  }

  const result = await apiRequest<{ answer: string }>("/ai-assistant/chat", {
    method: "POST",
    body: {
      message: input.prompt,
      currentView: input.viewLabel,
      history: (input.history ?? []).slice(-12)
    }
  });

  if (!result.ok || !result.data?.answer) {
    return {
      connected: false,
      status: "error",
      headline: result.status === 503 ? "AI Model Not Configured" : "FutureChange AI Could Not Respond",
      message: result.error ?? "The assistant service is not ready. Please try again later.",
      suggestedView: suggestion.view,
      suggestedLabel: suggestion.label
    };
  }

  return {
    connected: true,
    status: "ok",
    headline: "FutureChange AI",
    message: result.data.answer
  };
}
