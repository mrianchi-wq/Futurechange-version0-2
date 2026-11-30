import { FormEvent, useEffect, useState } from "react";
import { formatDateTime } from "../lib/api";

const STORAGE_KEY = "futurechange.branch_sync.v1";

const PRESET_BRANCHES = [
  "stage-2-security-foundation",
  "main",
  "develop"
] as const;

type SyncTrigger = "manual" | "on-push" | "scheduled";
type SyncInterval = "15m" | "1h" | "6h";

type BranchSyncSettings = {
  repository: string;
  branch: string;
  monitoringEnabled: boolean;
  triggerMode: SyncTrigger;
  scheduleInterval: SyncInterval;
  connectorScopes: string[];
  updatedAt: string | null;
};

type BranchSyncConfigProps = {
  apiOnline?: boolean | null;
};

const DEFAULT_SETTINGS: BranchSyncSettings = {
  repository: "mrianchi-wq/FutureChange",
  branch: "stage-2-security-foundation",
  monitoringEnabled: false,
  triggerMode: "on-push",
  scheduleInterval: "1h",
  connectorScopes: ["vacancy_schemas", "safety_rules"],
  updatedAt: null
};

const CONNECTOR_SCOPES = [
  { id: "vacancy_schemas", label: "Vacancy & source schemas" },
  { id: "matching_prompts", label: "Resume & skill-matching prompts" },
  { id: "safety_rules", label: "Agent safety & cap rules" }
] as const;

export function isValidGitHubRepo(value: string): boolean {
  return /^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,100}$/.test(value.trim());
}

export function isValidGitBranchName(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.endsWith(".lock")) return false;
  if (trimmed.includes("..") || trimmed.includes("//") || trimmed.includes("@{")) return false;
  return /^[A-Za-z0-9._/-]+$/.test(trimmed);
}

function loadSavedBranchSync(): BranchSyncSettings {
  if (typeof window === "undefined") return DEFAULT_SETTINGS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<BranchSyncSettings>;
    const repository = typeof parsed.repository === "string" && isValidGitHubRepo(parsed.repository)
      ? parsed.repository.trim()
      : DEFAULT_SETTINGS.repository;
    const branch = typeof parsed.branch === "string" && isValidGitBranchName(parsed.branch)
      ? parsed.branch.trim()
      : DEFAULT_SETTINGS.branch;
    const triggerMode: SyncTrigger =
      parsed.triggerMode === "manual" || parsed.triggerMode === "on-push" || parsed.triggerMode === "scheduled"
        ? parsed.triggerMode
        : DEFAULT_SETTINGS.triggerMode;
    const scheduleInterval: SyncInterval =
      parsed.scheduleInterval === "15m" || parsed.scheduleInterval === "1h" || parsed.scheduleInterval === "6h"
        ? parsed.scheduleInterval
        : DEFAULT_SETTINGS.scheduleInterval;
    const connectorScopes = Array.isArray(parsed.connectorScopes)
      ? parsed.connectorScopes.filter((item): item is string => typeof item === "string")
      : DEFAULT_SETTINGS.connectorScopes;
    return {
      repository,
      branch,
      monitoringEnabled: Boolean(parsed.monitoringEnabled),
      triggerMode,
      scheduleInterval,
      connectorScopes,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export default function BranchSyncConfig({ apiOnline = null }: BranchSyncConfigProps) {
  const [settings, setSettings] = useState<BranchSyncSettings>(DEFAULT_SETTINGS);
  const [branchMode, setBranchMode] = useState<"preset" | "custom">("preset");
  const [customBranch, setCustomBranch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [connectorNotice, setConnectorNotice] = useState<string | null>(null);

  useEffect(() => {
    const saved = loadSavedBranchSync();
    setSettings(saved);
    const isPreset = (PRESET_BRANCHES as readonly string[]).includes(saved.branch);
    setBranchMode(isPreset ? "preset" : "custom");
    if (!isPreset) {
      setCustomBranch(saved.branch);
    }
  }, []);

  const effectiveBranch = branchMode === "preset" ? settings.branch : customBranch.trim();

  function toggleScope(scopeId: string) {
    setSettings(current => ({
      ...current,
      connectorScopes: current.connectorScopes.includes(scopeId)
        ? current.connectorScopes.filter(item => item !== scopeId)
        : [...current.connectorScopes, scopeId]
    }));
  }

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    setConnectorNotice(null);

    const repo = settings.repository.trim();
    const branch = effectiveBranch;

    if (!isValidGitHubRepo(repo)) {
      setError("Enter a valid GitHub repository in owner/repository format.");
      return;
    }
    if (!isValidGitBranchName(branch)) {
      setError("Enter a valid Git branch name without spaces, '..', leading/trailing '/', or '.lock'.");
      return;
    }
    if (settings.connectorScopes.length === 0) {
      setError("Select at least one AI connector monitoring scope.");
      return;
    }

    const next: BranchSyncSettings = {
      ...settings,
      repository: repo,
      branch,
      updatedAt: new Date().toISOString()
    };
    setSettings(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota / privacy mode restrictions cleanly.
    }
    setNotice(
      `Branch Sync target saved locally (${repo} · ${branch}). Monitoring is ${next.monitoringEnabled ? "armed for connector integration" : "paused"}.`
    );
  }

  function handleVerifyConnector() {
    setError(null);
    setNotice(null);
    if (!isValidGitHubRepo(settings.repository) || !isValidGitBranchName(effectiveBranch)) {
      setError("Fix repository and branch format before checking AI connector status.");
      return;
    }
    setConnectorNotice(
      `Connector Check (${settings.repository} @ ${effectiveBranch}): GitHub OAuth & AI repository synchronization worker are not yet connected in this Stage 2 environment${apiOnline === false ? " (API preview mode)" : ""}. No external repository read or sync was executed.`
    );
  }

  function handleReset() {
    setSettings(DEFAULT_SETTINGS);
    setBranchMode("preset");
    setCustomBranch("");
    setError(null);
    setNotice(null);
    setConnectorNotice(null);
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage errors cleanly.
    }
  }

  return (
    <section className="panel-card" aria-labelledby="branch-sync-heading">
      <div className="section-title-row">
        <div>
          <p className="kicker-blue">GitHub AI Connector</p>
          <h2 id="branch-sync-heading">Branch Sync Configuration</h2>
          <p className="muted-text">
            Select a specific GitHub repository and branch for future monitoring and synchronization with the FutureChange AI connector.
          </p>
        </div>
        <span className={`status-label ${settings.monitoringEnabled ? "status-active" : "status-paused"}`}>
          {settings.monitoringEnabled ? "Armed" : "Paused"}
        </span>
      </div>

      {error && <div className="alert-error top-gap" role="alert">{error}</div>}
      {notice && <div className="alert-success top-gap" role="status">{notice}</div>}
      {connectorNotice && <div className="dev-status-banner top-gap" role="status">{connectorNotice}</div>}

      <form className="form-stack top-gap" onSubmit={handleSave}>
        <div className="grid-2">
          <div className="field-group">
            <label htmlFor="bs-repo">GitHub repository (owner/repo)</label>
            <input
              id="bs-repo"
              type="text"
              required
              maxLength={165}
              value={settings.repository}
              onChange={e => setSettings(cur => ({ ...cur, repository: e.target.value }))}
              placeholder="mrianchi-wq/FutureChange"
            />
          </div>

          <div className="field-group">
            <label htmlFor="bs-branch-select">Monitored GitHub branch</label>
            <select
              id="bs-branch-select"
              value={branchMode === "custom" ? "__custom__" : settings.branch}
              onChange={e => {
                const val = e.target.value;
                if (val === "__custom__") {
                  setBranchMode("custom");
                  setCustomBranch(cur => cur || settings.branch);
                } else {
                  setBranchMode("preset");
                  setSettings(cur => ({ ...cur, branch: val }));
                }
              }}
            >
              {PRESET_BRANCHES.map(branch => (
                <option key={branch} value={branch}>
                  {branch}
                </option>
              ))}
              <option value="__custom__">Custom branch ref...</option>
            </select>
          </div>
        </div>

        {branchMode === "custom" && (
          <div className="field-group">
            <label htmlFor="bs-custom-branch">Custom branch name</label>
            <input
              id="bs-custom-branch"
              type="text"
              required
              maxLength={120}
              value={customBranch}
              onChange={e => setCustomBranch(e.target.value)}
              placeholder="feature/job-agent-connector"
            />
          </div>
        )}

        <div className="grid-2">
          <div className="field-group">
            <label htmlFor="bs-trigger">Synchronization trigger</label>
            <select
              id="bs-trigger"
              value={settings.triggerMode}
              onChange={e => setSettings(cur => ({ ...cur, triggerMode: e.target.value as SyncTrigger }))}
            >
              <option value="on-push">On branch commit / push webhook</option>
              <option value="scheduled">Scheduled polling interval</option>
              <option value="manual">Manual sync only</option>
            </select>
          </div>

          <div className="field-group">
            <label htmlFor="bs-interval">Schedule interval</label>
            <select
              id="bs-interval"
              disabled={settings.triggerMode !== "scheduled"}
              value={settings.scheduleInterval}
              onChange={e => setSettings(cur => ({ ...cur, scheduleInterval: e.target.value as SyncInterval }))}
            >
              <option value="15m">Every 15 minutes</option>
              <option value="1h">Every 1 hour</option>
              <option value="6h">Every 6 hours</option>
            </select>
          </div>
        </div>

        <div className="field-group">
          <label>AI connector synchronization scope</label>
          <div className="choice-row">
            {CONNECTOR_SCOPES.map(scope => (
              <label className="check-choice" key={scope.id}>
                <input
                  type="checkbox"
                  checked={settings.connectorScopes.includes(scope.id)}
                  onChange={() => toggleScope(scope.id)}
                />
                <span>{scope.label}</span>
              </label>
            ))}
          </div>
        </div>

        <label className="consent-box">
          <input
            type="checkbox"
            checked={settings.monitoringEnabled}
            onChange={e => setSettings(cur => ({ ...cur, monitoringEnabled: e.target.checked }))}
          />
          <span>
            Enable repository monitoring on <code>{effectiveBranch || "selected branch"}</code> once the GitHub AI connector integration is connected. Only non-sensitive repository and branch preferences are saved locally; GitHub tokens are never stored in browser storage.
          </span>
        </label>

        <div className="action-row">
          <button type="submit" className="btn-primary-blue">
            Save Branch Sync Config
          </button>
          <button type="button" className="btn-secondary-sm" onClick={handleVerifyConnector}>
            Check AI Connector Status
          </button>
          <button type="button" className="btn-ghost-light" onClick={handleReset}>
            Reset
          </button>
        </div>

        <div className="meta-inline">
          <span>Target: <code>{settings.repository}</code></span>
          <span aria-hidden="true">·</span>
          <span>Branch: <code>{effectiveBranch || "—"}</code></span>
          <span aria-hidden="true">·</span>
          <span className="mono-num">
            {settings.updatedAt ? `Saved ${formatDateTime(settings.updatedAt)}` : "Not yet saved"}
          </span>
        </div>
      </form>
    </section>
  );
}
