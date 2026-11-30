import { useState } from "react";
import heroCareerImage from "../assets/images/hero_career_architecture_1796012637134.jpg";
import platformCollabImage from "../assets/images/platform_talent_collaboration_1796012637408.jpg";
import type { ApiSessionUser, AppView } from "../lib/api";
import { ArrowRightIcon, ShieldKeyIcon } from "./Icons";

type LandingPageProps = {
  user: ApiSessionUser | null;
  apiOnline: boolean | null;
  onNavigate: (view: AppView, authMode?: "login" | "register") => void;
};

export default function LandingPage({ user, apiOnline, onNavigate }: LandingPageProps) {
  const [heroLoaded, setHeroLoaded] = useState(true);
  const [collabLoaded, setCollabLoaded] = useState(true);

  return (
    <div className="landing-root">
      <header className="landing-topbar">
        <a
          href="#top"
          className="brand-wordmark"
          onClick={event => {
            event.preventDefault();
            onNavigate("landing");
          }}
        >
          FutureChange
        </a>

        <nav className="landing-nav" aria-label="Primary sections">
          <a href="#capabilities">Capabilities</a>
          <a href="#individuals">Individuals</a>
          <a href="#organizations">Organizations</a>
          <a href="#security">Security</a>
          <a
            href="#appearance"
            onClick={event => {
              event.preventDefault();
              onNavigate("settings");
            }}
          >
            Appearance
          </a>
        </nav>

        <div className="landing-header-cta">
          <button
            type="button"
            className="btn-primary-gold"
            onClick={() => onNavigate(user ? "individual" : "auth", user ? undefined : "register")}
          >
            {user ? "Open Workspace" : "Get Started"}
          </button>
        </div>
      </header>

      <main id="top" className="landing-main">
        <section className="landing-hero-grid">
          <div className="landing-hero-copy">
            <p className="kicker-gold">AI Career &amp; Recruitment Architecture</p>
            <h1 className="landing-headline">
              Career ownership meets accountable hiring teams.
            </h1>
            <p className="landing-lead">
              FutureChange separates personal career records from agency and employer workspaces.
              Job seekers hold their own resumes and grant scoped, revocable access per vacancy,
              while recruitment teams operate inside strict tenant isolation.
            </p>
            <div className="landing-hero-actions">
              <button
                type="button"
                className="btn-primary-blue"
                onClick={() => onNavigate(user ? "individual" : "auth", user ? undefined : "register")}
              >
                {user ? "Go to Dashboard" : "Create Account"}
                <ArrowRightIcon />
              </button>
              <button
                type="button"
                className="btn-ghost-light"
                onClick={() => onNavigate(user ? "workspaces" : "auth", user ? undefined : "login")}
              >
                {user ? "Manage Workspaces" : "Sign In"}
              </button>
            </div>
            <div className="landing-meta-line">
              <span>Individuals retain document ownership</span>
              <span aria-hidden="true">·</span>
              <span>Consent-gated job automation</span>
              <span aria-hidden="true">·</span>
              <span>PostgreSQL row-level isolation</span>
            </div>
          </div>

          <div className="landing-hero-media">
            {heroLoaded ? (
              <img
                src={heroCareerImage}
                alt="FutureChange architectural executive career workspace"
                referrerPolicy="no-referrer"
                onError={() => setHeroLoaded(false)}
              />
            ) : (
              <div className="media-fallback">
                <ShieldKeyIcon width={36} height={36} />
                <span>FutureChange Career &amp; Recruitment Workspace</span>
              </div>
            )}
          </div>
        </section>

        <section id="capabilities" className="landing-section">
          <div className="section-header-row">
            <div>
              <p className="kicker-blue">Platform Architecture</p>
              <h2>Four workspaces connected by explicit consent.</h2>
            </div>
            <p className="section-subcopy">
              Every record belongs unambiguously to either an individual or an organization workspace,
              verified server-side per transaction.
            </p>
          </div>

          <div className="capability-bento">
            <article className="bento-card bento-wide">
              <span className="editorial-num">01.</span>
              <h3>Individual Career Vault &amp; AI Resume Workspace</h3>
              <p>
                Store career profiles, resumes, and cover letters in your personal vault. Linking with a
                recruitment agency or business never transfers ownership of your personal originals.
              </p>
              <button type="button" className="link-action" onClick={() => onNavigate("resume-builder")}>
                Explore Resume Builder
              </button>
            </article>

            <article id="individuals" className="bento-card">
              <span className="editorial-num">02.</span>
              <h3>Advance-Permission Job Agent</h3>
              <p>
                Configure approved job sources, salary thresholds, excluded employers, and daily or
                weekly caps with one-click pause and revocation.
              </p>
              <button type="button" className="link-action" onClick={() => onNavigate("job-agent")}>
                Review Safety Controls
              </button>
            </article>

            <article id="organizations" className="bento-card">
              <span className="editorial-num">03.</span>
              <h3>Agency &amp; Business Isolation</h3>
              <p>
                Create agency or employer workspaces, invite teammates by hashed email-bound tokens,
                and review shared candidate documents only under active purpose-bound grants.
              </p>
              <button type="button" className="link-action" onClick={() => onNavigate("agency")}>
                Open Organization Views
              </button>
            </article>

            <article id="security" className="bento-card bento-wide">
              <span className="editorial-num">04.</span>
              <h3>Accountable Security &amp; Audit Governance</h3>
              <p>
                Authentication uses Argon2id credential hashing, HttpOnly SameSite=Strict session
                cookies, single-use scoped authorizations, active session revocation, and append-only audit logs.
              </p>
              <button type="button" className="link-action" onClick={() => onNavigate("auth", "login")}>
                Sign In to Workspace
              </button>
            </article>
          </div>
        </section>

        <section className="landing-section landing-split-proof">
          <div className="proof-media-box">
            {collabLoaded ? (
              <img
                src={platformCollabImage}
                alt="Executive advisory desk representing verified recruitment workflows"
                referrerPolicy="no-referrer"
                onError={() => setCollabLoaded(false)}
              />
            ) : (
              <div className="media-fallback">
                <ShieldKeyIcon width={32} height={32} />
                <span>Verified Multi-Tenant Governance</span>
              </div>
            )}
          </div>

          <div className="proof-content">
            <p className="kicker-gold">Honest Engineering Status</p>
            <h2>Built on verified security controls, never mock transactions.</h2>
            <p className="proof-copy">
              Stage 2 security architecture, workspace memberships, individual private-resource grants,
              and advance job-agent preferences connect to live Fastify and PostgreSQL endpoints.
              Unfinished services such as AI generation, submission workers, and billing display clear
              development status until backend integration is completed.
            </p>
            <div className="proof-facts-grid">
              <div>
                <strong className="mono-num">Argon2id</strong>
                <span>Password &amp; Owner PIN hashing</span>
              </div>
              <div>
                <strong className="mono-num">RLS + Role</strong>
                <span>Transaction-local tenant isolation</span>
              </div>
              <div>
                <strong className="mono-num">5 min</strong>
                <span>Single-use scoped Owner PIN grants</span>
              </div>
              <div>
                <strong className="mono-num">{apiOnline === true ? "Connected" : apiOnline === false ? "Preview Mode" : "Checking"}</strong>
                <span>API backend connectivity</span>
              </div>
            </div>
          </div>
        </section>

        <section className="landing-cta-band">
          <div>
            <h2>Enter the FutureChange Workspace</h2>
            <p>
              Sign in, register an individual or organization account, or inspect the modular workspace navigation.
            </p>
          </div>
          <div className="landing-cta-buttons">
            <button type="button" className="btn-primary-gold" onClick={() => onNavigate("auth", "register")}>
              Create Account
            </button>
            <button type="button" className="btn-ghost-light" onClick={() => onNavigate("individual")}>
              Browse App Shell
            </button>
          </div>
        </section>
      </main>

      <footer className="landing-footer">
        <span>FutureChange</span>
        <span aria-hidden="true">·</span>
        <span>Build Your Career. Shape Your Future.</span>
        <span aria-hidden="true">·</span>
        <button type="button" className="inline-link" onClick={() => onNavigate("settings")}>
          Theme &amp; Display Settings
        </button>
      </footer>
    </div>
  );
}
