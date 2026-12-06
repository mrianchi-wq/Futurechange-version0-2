import { useCallback, useEffect, useState } from "react";
import ApplicantAutomation from "./ApplicantAutomation";
import AgencyDashboardView from "./components/AgencyDashboardView";
import AiCareerAssistantView from "./components/AiCareerAssistantView";
import AuthOnboardingView from "./components/AuthOnboardingView";
import BusinessDashboardView from "./components/BusinessDashboardView";
import SubscriptionBillingView from "./components/SubscriptionBillingView";
import CinematicBackground from "./components/CinematicBackground";
import {
  BellActivityIcon,
  BotControlIcon,
  BuildingAgencyIcon,
  CloseIcon,
  CompassAiIcon,
  FileTextIcon,
  HomeIcon,
  LayersBusinessIcon,
  MenuIcon,
  SearchBriefcaseIcon,
  SettingsSlidersIcon,
  ShieldKeyIcon,
  UserCheckIcon,
  UsersTeamIcon
} from "./components/Icons";
import IndividualDashboardView from "./components/IndividualDashboardView";
import JobDiscoveryView from "./components/JobDiscoveryView";
import LandingPage from "./components/LandingPage";
import MasterOwnerAdminView from "./components/MasterOwnerAdminView";
import NotificationsActivityView from "./components/NotificationsActivityView";
import PersistentAiAssistant from "./components/PersistentAiAssistant";
import ResumeBuilderView from "./components/ResumeBuilderView";
import SettingsAppearanceView from "./components/SettingsAppearanceView";
import WorkspaceAccessView from "./components/WorkspaceAccessView";
import { AiChatProvider } from "./lib/AiChatContext";
import { apiRequest, type ApiSessionUser, type AppView } from "./lib/api";
import { useTheme } from "./theme/ThemeProvider";

import type { ComponentType } from "react";

type NavGroup = {
  label: string;
  items: Array<{
    id: AppView;
    label: string;
    icon: ComponentType<{ className?: string }>;
    ownerOnly?: boolean;
  }>;
};

const NAV_GROUPS: NavGroup[] = [
  {
    label: "Platform",
    items: [
      { id: "landing", label: "Public Overview", icon: HomeIcon },
      { id: "auth", label: "Account & Onboarding", icon: UserCheckIcon },
      { id: "billing", label: "Plans & Billing", icon: LayersBusinessIcon }
    ]
  },
  {
    label: "Individual Career",
    items: [
      { id: "individual", label: "Career Dashboard", icon: HomeIcon },
      { id: "resume-builder", label: "AI Resume Builder", icon: FileTextIcon },
      { id: "job-discovery", label: "Job Discovery", icon: SearchBriefcaseIcon },
      { id: "ai-assistant", label: "AI Career Assistant", icon: CompassAiIcon },
      { id: "job-agent", label: "Job Application Agent", icon: BotControlIcon }
    ]
  },
  {
    label: "Organizations",
    items: [
      { id: "agency", label: "Agency Dashboard", icon: BuildingAgencyIcon },
      { id: "business", label: "Business Dashboard", icon: LayersBusinessIcon },
      { id: "workspaces", label: "Workspaces & Access", icon: UsersTeamIcon }
    ]
  },
  {
    label: "Activity & Settings",
    items: [
      { id: "activity", label: "Activity & Notifications", icon: BellActivityIcon },
      { id: "settings", label: "Settings & Appearance", icon: SettingsSlidersIcon },
      { id: "owner-admin", label: "Master Owner Console", icon: ShieldKeyIcon, ownerOnly: true }
    ]
  }
];

const VIEW_TITLES: Record<AppView, string> = {
  landing: "Public Overview",
  auth: "Sign In & Account Onboarding",
  individual: "Individual Career Dashboard",
  "resume-builder": "AI Resume Builder & Career Profile",
  "job-discovery": "Job Discovery & Application Tracking",
  "ai-assistant": "AI Career Assistant",
  "job-agent": "Applicant Job Application Agent",
  agency: "Agency Dashboard",
  business: "Business & Vacancy Dashboard",
  workspaces: "Workspaces, Team & Data Permissions",
  activity: "Notifications & Activity History",
  settings: "Settings & Appearance",
  "owner-admin": "Master Owner Administration",
  billing: "Plans & Subscription Billing"
};

let initialCheckPromise: Promise<{ online: boolean; user: ApiSessionUser | null }> | null = null;

async function fetchInitialHealthAndSession(): Promise<{ online: boolean; user: ApiSessionUser | null }> {
  const healthRes = await apiRequest<{ status?: string }>("/health");
  const online = healthRes.ok && healthRes.data?.status === "ok";
  if (!online) {
    return { online: false, user: null };
  }
  const meRes = await apiRequest<{ user: ApiSessionUser }>("/auth/me");
  return {
    online: true,
    user: meRes.ok && meRes.data?.user ? meRes.data.user : null
  };
}

export default function App() {
  const [view, setView] = useState<AppView>("landing");
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [user, setUser] = useState<ApiSessionUser | null>(null);
  const [apiOnline, setApiOnline] = useState<boolean | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const { activeThemeDefinition, resolvedAppearance } = useTheme();

  const checkSessionAndHealth = useCallback(async () => {
    if (!initialCheckPromise) {
      initialCheckPromise = fetchInitialHealthAndSession().finally(() => {
        initialCheckPromise = null;
      });
    }
    const result = await initialCheckPromise;
    setApiOnline(result.online);
    setUser(result.user);
  }, []);

  useEffect(() => {
    checkSessionAndHealth();
  }, [checkSessionAndHealth]);

  function navigateTo(nextView: AppView, nextAuthMode?: "login" | "register") {
    if (nextAuthMode) setAuthMode(nextAuthMode);
    setView(nextView);
    setMobileNavOpen(false);
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  async function handleAuthenticated(authenticatedUser: ApiSessionUser) {
    setUser(authenticatedUser);
    setApiOnline(true);
    if (authenticatedUser.role === "master_owner") {
      navigateTo("owner-admin");
    } else if (view === "auth" || view === "landing") {
      navigateTo("individual");
    }
  }

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await apiRequest("/auth/logout", { body: {} });
    } finally {
      setUser(null);
      setSigningOut(false);
      navigateTo("auth", "login");
    }
  }

  async function handleSignOutToOwnerPortal() {
    setSigningOut(true);
    try {
      await apiRequest("/auth/logout", { body: {} });
    } finally {
      setUser(null);
      setSigningOut(false);
      navigateTo("owner-admin");
    }
  }

  return (
    <div className="fc-viewport-root">
      <CinematicBackground />

      {view === "landing" ? (
        <LandingPage
          user={user}
          apiOnline={apiOnline}
          onNavigate={navigateTo}
        />
      ) : (
        <div className={`app-shell ${user ? "has-assistant-dock" : ""}`}>
          {mobileNavOpen && (
            <div
              className="mobile-drawer-backdrop"
              onClick={() => setMobileNavOpen(false)}
              aria-hidden="true"
            />
          )}

          <aside
            className={`app-sidebar ${mobileNavOpen ? "app-sidebar-open" : ""}`}
            aria-label="FutureChange workspace navigation"
          >
            <div className="sidebar-brand-row">
              <button
                type="button"
                className="sidebar-brand-btn"
                onClick={() => navigateTo("landing")}
              >
                <span className="brand-mark">F</span>
                <span>FutureChange</span>
              </button>
              <button
                type="button"
                className="mobile-close-btn"
                onClick={() => setMobileNavOpen(false)}
                aria-label="Close navigation menu"
              >
                <CloseIcon width={18} height={18} />
              </button>
            </div>

            <nav className="sidebar-nav">
              {NAV_GROUPS.map(group => {
                const visibleItems = group.items.filter(
                  item => !item.ownerOnly || user?.role === "master_owner"
                );
                if (visibleItems.length === 0) return null;
                return (
                  <div className="nav-group" key={group.label}>
                    <p className="nav-group-label">{group.label}</p>
                    {visibleItems.map(item => {
                      const Icon = item.icon;
                      const active = view === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={`nav-item ${active ? "nav-item-active" : ""}`}
                          onClick={() => navigateTo(item.id)}
                        >
                          <Icon className="nav-icon" />
                          <span>{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </nav>

            <div className="sidebar-footer">
              <div className="sidebar-status-line">
                <span className="muted-text">API Status</span>
                <span className="mono-num">
                  {apiOnline === true ? "Connected" : apiOnline === false ? "Offline Preview" : "Checking"}
                </span>
              </div>
              {user ? (
                <div className="sidebar-user-box">
                  <strong>{user.displayName || user.email}</strong>
                  <span className="muted-text">{user.role === "master_owner" ? "Master Owner" : user.email}</span>
                  <button
                    type="button"
                    className="btn-secondary-sm full-width-btn"
                    disabled={signingOut}
                    onClick={handleSignOut}
                  >
                    {signingOut ? "Signing out..." : "Sign Out"}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn-primary-blue full-width-btn"
                  onClick={() => navigateTo("auth", "login")}
                >
                  Sign In
                </button>
              )}
            </div>
          </aside>

          <div className="app-workspace-column">
            <header className="app-topbar">
              <div className="topbar-left">
                <button
                  type="button"
                  className="mobile-menu-btn"
                  onClick={() => setMobileNavOpen(true)}
                  aria-label="Open navigation menu"
                >
                  <MenuIcon width={20} height={20} />
                </button>
                <div className="topbar-heading-group">
                  <span className="topbar-kicker">FutureChange SaaS</span>
                  <div className="topbar-title">{VIEW_TITLES[view]}</div>
                </div>
              </div>

              <div className="topbar-right">
                <button
                  type="button"
                  className="topbar-theme-trigger"
                  onClick={() => navigateTo("settings")}
                  aria-label={`Open appearance settings (${activeThemeDefinition.name}, ${resolvedAppearance} mode)`}
                >
                  <span
                    className="topbar-theme-dot"
                    style={{ background: activeThemeDefinition.swatches.primary }}
                    aria-hidden="true"
                  />
                  <span className="topbar-theme-label">{activeThemeDefinition.name}</span>
                </button>

                {user ? (
                  <>
                    <span className="topbar-account-meta">
                      {user.displayName || user.email}
                      {user.role === "master_owner" ? " · Master Owner" : ""}
                    </span>
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() => navigateTo("workspaces")}
                    >
                      Workspaces
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() => navigateTo("auth", "login")}
                    >
                      Sign In
                    </button>
                    <button
                      type="button"
                      className="btn-primary-gold"
                      onClick={() => navigateTo("auth", "register")}
                    >
                      Create Account
                    </button>
                  </>
                )}
              </div>
            </header>

            {user ? (
              <AiChatProvider
                key={user.id}
                user={user}
                apiOnline={apiOnline}
                onSessionExpired={() => {
                  setUser(null);
                  navigateTo("auth", "login");
                }}
              >
                <main className="app-main-canvas">
                  <div className="view-transition-frame" key={view}>
                    {view === "auth" && (
                      <AuthOnboardingView
                        user={user}
                        initialMode={authMode}
                        apiOnline={apiOnline}
                        onAuthenticated={handleAuthenticated}
                        onNavigate={navigateTo}
                      />
                    )}
                    {view === "individual" && (
                      <IndividualDashboardView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                    )}
                    {view === "resume-builder" && (
                      <ResumeBuilderView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                    )}
                    {view === "job-discovery" && (
                      <JobDiscoveryView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                    )}
                    {view === "ai-assistant" && (
                      <AiCareerAssistantView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                    )}
                    {view === "job-agent" && (
                      <ApplicantAutomation user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                    )}
                    {view === "agency" && (
                      <AgencyDashboardView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                    )}
                    {view === "business" && (
                      <BusinessDashboardView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                    )}
                    {view === "workspaces" && (
                      <WorkspaceAccessView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                    )}
                    {view === "activity" && (
                      <NotificationsActivityView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                    )}
                    {view === "settings" && (
                      <SettingsAppearanceView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                    )}
                    {view === "billing" && <SubscriptionBillingView user={user} onNavigate={navigateTo} />}
                    {view === "owner-admin" && (
                      <MasterOwnerAdminView
                        user={user}
                        apiOnline={apiOnline}
                        onAuthenticated={handleAuthenticated}
                        onSwitchToOwnerPortal={handleSignOutToOwnerPortal}
                        onNavigate={navigateTo}
                      />
                    )}
                  </div>
                </main>

                <PersistentAiAssistant
                  apiOnline={apiOnline}
                  currentView={view}
                  onNavigate={navigateTo}
                />
              </AiChatProvider>
            ) : (
              <main className="app-main-canvas">
                <div className="view-transition-frame" key={view}>
                  {view === "auth" && (
                    <AuthOnboardingView
                      user={user}
                      initialMode={authMode}
                      apiOnline={apiOnline}
                      onAuthenticated={handleAuthenticated}
                      onNavigate={navigateTo}
                    />
                  )}
                  {view === "individual" && (
                    <IndividualDashboardView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                  )}
                  {view === "resume-builder" && (
                    <ResumeBuilderView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                  )}
                  {view === "job-discovery" && (
                    <JobDiscoveryView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                  )}
                  {view === "ai-assistant" && (
                    <AiCareerAssistantView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                  )}
                  {view === "job-agent" && (
                    <ApplicantAutomation user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                  )}
                  {view === "agency" && (
                    <AgencyDashboardView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                  )}
                  {view === "business" && (
                    <BusinessDashboardView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                  )}
                  {view === "workspaces" && (
                    <WorkspaceAccessView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                  )}
                  {view === "activity" && (
                    <NotificationsActivityView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                  )}
                  {view === "settings" && (
                    <SettingsAppearanceView user={user} apiOnline={apiOnline} onNavigate={navigateTo} />
                  )}
                  {view === "billing" && <SubscriptionBillingView user={user} onNavigate={navigateTo} />}
                  {view === "owner-admin" && (
                    <MasterOwnerAdminView
                      user={user}
                      apiOnline={apiOnline}
                      onAuthenticated={handleAuthenticated}
                      onSwitchToOwnerPortal={handleSignOutToOwnerPortal}
                      onNavigate={navigateTo}
                    />
                  )}
                </div>
              </main>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
