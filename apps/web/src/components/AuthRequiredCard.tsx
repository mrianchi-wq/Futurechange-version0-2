import type { AppView } from "../lib/api";
import { ShieldKeyIcon } from "./Icons";

type AuthRequiredCardProps = {
  areaTitle: string;
  description: string;
  apiOnline: boolean | null;
  onNavigate: (view: AppView, authMode?: "login" | "register") => void;
};

export default function AuthRequiredCard({
  areaTitle,
  description,
  apiOnline,
  onNavigate
}: AuthRequiredCardProps) {
  return (
    <section className="panel-card auth-gate-card">
      <div className="gate-header">
        <ShieldKeyIcon width={22} height={22} />
        <div>
          <h2>Authentication Required for {areaTitle}</h2>
          <p className="muted-text">{description}</p>
        </div>
      </div>

      {apiOnline === false && (
        <div className="dev-status-banner">
          <strong>Backend Offline in Preview:</strong> The Fastify API and PostgreSQL database are not
          currently running (`GET /health` unreachable). Once PostgreSQL and the API server are
          started, sign in or register to load real workspace records.
        </div>
      )}

      <div className="action-row">
        <button type="button" className="btn-primary-blue" onClick={() => onNavigate("auth", "login")}>
          Sign In
        </button>
        <button type="button" className="btn-primary-gold" onClick={() => onNavigate("auth", "register")}>
          Create Account
        </button>
      </div>
    </section>
  );
}
