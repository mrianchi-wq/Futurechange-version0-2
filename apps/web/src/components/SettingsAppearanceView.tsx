import { useEffect, useState } from "react";
import { apiRequest, type ApiSessionUser, type AppView } from "../lib/api";
import { useTheme } from "../theme/ThemeProvider";
import {
  DEFAULT_DISPLAY_MODE,
  DEFAULT_THEME,
  DISPLAY_MODE_OPTIONS,
  THEME_OPTIONS
} from "../theme/themeConfig";
import { CheckIcon, MonitorIcon, MoonIcon, SunIcon } from "./Icons";

type SettingsAppearanceViewProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onNavigate: (view: AppView) => void;
};

type OwnerEnrollmentSummary = {
  ownerEnrolled: boolean;
  setupTokenRequired: boolean;
  enrollmentAvailable: boolean;
};

export default function SettingsAppearanceView({
  user,
  apiOnline,
  onNavigate
}: SettingsAppearanceViewProps) {
  const {
    theme,
    mode,
    resolvedAppearance,
    activeThemeDefinition,
    setTheme,
    setMode,
    resetAppearance
  } = useTheme();

  const [enrollmentSummary, setEnrollmentSummary] = useState<OwnerEnrollmentSummary | null>(null);

  useEffect(() => {
    if (apiOnline !== true || (user && user.role !== "master_owner")) {
      return;
    }
    let active = true;
    apiRequest<OwnerEnrollmentSummary>("/auth/owner/enrollment/status").then(res => {
      if (active && res.ok && res.data) {
        setEnrollmentSummary(res.data);
      }
    });
    return () => {
      active = false;
    };
  }, [user, apiOnline]);

  const isDefault = theme === DEFAULT_THEME && mode === DEFAULT_DISPLAY_MODE;
  const isOwner = user?.role === "master_owner";
  const showPreEnrollmentCard = !user && enrollmentSummary?.ownerEnrolled === false;
  const showDiscreetOwnerAccess = !user && enrollmentSummary?.ownerEnrolled !== false;

  return (
    <div className="view-stack">
      <header className="view-header">
        <div>
          <p className="kicker-gold">Workspace Preferences</p>
          <h1>Settings &amp; Appearance</h1>
          <p className="view-subtitle">
            Choose from six coordinated FutureChange colour themes and Light, Dark, or System display modes. Changes apply live across every page and persist across reloads and browser tabs.
          </p>
        </div>
        <div className="action-row">
          {!isDefault && (
            <button type="button" className="btn-secondary-sm" onClick={resetAppearance}>
              Reset to Royal Purple · Light
            </button>
          )}
          <button
            type="button"
            className="btn-primary-blue"
            onClick={() => onNavigate(isOwner ? "owner-admin" : user ? "individual" : "landing")}
          >
            {isOwner ? "Open Owner Console" : user ? "Return to Dashboard" : "Back to Overview"}
          </button>
        </div>
      </header>

      <section className="panel-card" aria-labelledby="appearance-heading">
        <div className="section-title-row">
          <div>
            <h2 id="appearance-heading">Colour Theme</h2>
            <p className="muted-text">
              Active selection: <strong>{activeThemeDefinition.name}</strong> ·{" "}
              <span>
                {mode === "system"
                  ? `System (${resolvedAppearance === "dark" ? "Dark" : "Light"})`
                  : `${mode === "dark" ? "Dark" : "Light"} Mode`}
              </span>
            </p>
          </div>
        </div>

        <div className="theme-grid top-gap" role="radiogroup" aria-label="Colour theme palette">
          {THEME_OPTIONS.map(option => {
            const selected = option.id === theme;
            const canvasPreview =
              resolvedAppearance === "dark" ? option.swatches.canvasDark : option.swatches.canvasLight;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`theme-choice-card ${selected ? "theme-choice-active" : ""}`}
                onClick={() => setTheme(option.id)}
              >
                <div className="theme-swatch-strip" aria-hidden="true">
                  <span
                    className="swatch-chip swatch-canvas"
                    style={{ background: canvasPreview }}
                    title="Background canvas"
                  />
                  <span
                    className="swatch-chip"
                    style={{ background: option.swatches.primary }}
                    title="Primary accent"
                  />
                  <span
                    className="swatch-chip"
                    style={{ background: option.swatches.secondary }}
                    title="Secondary highlight"
                  />
                  <span
                    className="swatch-chip"
                    style={{ background: option.swatches.glow }}
                    title="Atmospheric glow"
                  />
                </div>

                <div className="theme-choice-meta">
                  <div className="theme-choice-title-row">
                    <strong>{option.name}</strong>
                    {selected && (
                      <span className="theme-selected-mark">
                        <CheckIcon width={14} height={14} />
                        Selected
                      </span>
                    )}
                  </div>
                  <span className="muted-text">{option.subtitle}</span>
                </div>
              </button>
            );
          })}
        </div>

        <hr className="hairline-divider" />

        <div>
          <h2>Display Mode</h2>
          <p className="muted-text">
            Light mode preserves the layered cinematic identity with bright translucent surfaces; Dark mode tunes atmospheric obsidian surfaces for extended focus.
          </p>

          <div className="mode-grid top-gap" role="radiogroup" aria-label="Display mode">
            {DISPLAY_MODE_OPTIONS.map(option => {
              const selected = option.id === mode;
              const Icon =
                option.id === "light" ? SunIcon : option.id === "dark" ? MoonIcon : MonitorIcon;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`mode-choice-card ${selected ? "mode-choice-active" : ""}`}
                  onClick={() => setMode(option.id)}
                >
                  <div className="mode-choice-head">
                    <span className="mode-choice-icon">
                      <Icon width={18} height={18} />
                    </span>
                    <strong>{option.label} Mode</strong>
                    {selected && <span className="status-label status-active">Active</span>}
                  </div>
                  <p className="muted-text">{option.description}</p>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      <div className="two-col-layout">
        <section className="panel-card">
          <h2>Live Component Preview</h2>
          <p className="muted-text">
            Verify surface readability, focus borders, buttons, and status styling immediately after changing your theme or mode.
          </p>

          <div className="form-stack top-gap">
            <div className="field-group">
              <label htmlFor="preview-sample-input">Sample focus input</label>
              <input
                id="preview-sample-input"
                type="text"
                readOnly
                value={`${activeThemeDefinition.name} · ${resolvedAppearance === "dark" ? "Dark" : "Light"} Surface Tokens`}
              />
            </div>

            <div className="action-row">
              <button type="button" className="btn-primary-blue" onClick={() => onNavigate("ai-assistant")}>
                Open AI Assistant View
              </button>
              <button type="button" className="btn-primary-gold" onClick={() => onNavigate("job-agent")}>
                Inspect Job Agent
              </button>
              <button type="button" className="btn-ghost-light" onClick={() => onNavigate("workspaces")}>
                Workspaces
              </button>
            </div>
          </div>
        </section>

        <section className="panel-card">
          <h2>Persistence &amp; Privacy Boundaries</h2>
          <ul className="plain-list">
            <li>
              <strong>Local device persistence:</strong> Only your non-sensitive colour palette and display mode IDs are saved in browser storage (`futurechange.appearance.v1`).
            </li>
            <li>
              <strong>Zero sensitive data stored:</strong> Passwords, Security PINs, recovery codes, session cookies, and private career documents are never written to browser storage.
            </li>
            <li>
              <strong>Session-independent:</strong> Your visual preferences stay intact across refreshes, sign-outs, subsequent sign-ins, and open browser tabs.
            </li>
          </ul>
          {showDiscreetOwnerAccess && (
            <>
              <hr className="hairline-divider" />
              <details>
                <summary className="muted-text">Administrator sign-in &amp; recovery</summary>
                <div className="action-row top-gap">
                  <button
                    type="button"
                    className="inline-link"
                    onClick={() => onNavigate("owner-admin")}
                  >
                    Open private Master Owner sign-in
                  </button>
                </div>
              </details>
            </>
          )}
        </section>
      </div>

      {isOwner && (
        <section className="panel-card" aria-label="Master Owner Console">
          <div className="section-title-row">
            <div>
              <h3>Master Owner Console</h3>
              <p className="muted-text">
                Signed in as Master Owner. Manage your Security PIN, verified recovery contacts, sessions, and governance scopes.
              </p>
            </div>
            <button
              type="button"
              className="btn-primary-gold"
              onClick={() => onNavigate("owner-admin")}
            >
              Open Owner Console
            </button>
          </div>
        </section>
      )}

      {showPreEnrollmentCard && (
        <section className="panel-card" aria-label="Initial Master Owner Setup">
          <div className="section-title-row">
            <div>
              <h3>One-Time Master Owner Enrollment</h3>
              <p className="muted-text">
                No Master Owner account is enrolled yet. Complete private one-time enrollment independently of ordinary customer registration. This setup option locks and hides automatically once finished.
              </p>
            </div>
            <button
              type="button"
              className="btn-primary-gold"
              onClick={() => onNavigate("owner-admin")}
            >
              Begin One-Time Enrollment
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
