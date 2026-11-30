export type WorkspaceType = "personal" | "agency" | "business" | "enterprise";
export type MembershipRole = "owner" | "admin" | "member" | "viewer";
export type MembershipStatus = "invited" | "active" | "suspended" | "revoked";
export type PrivateResourceType = "career_profile" | "resume" | "cover_letter" | "private_document";

export interface HealthResponse {
  status: "ok";
  service: string;
  version: string;
}

export interface SessionUser {
  id: string;
  email: string;
  displayName: string | null;
  role: string | null;
}

export interface WorkspaceSummary {
  id: string;
  workspace_type: WorkspaceType;
  name: string;
  organization_id: string | null;
  organization_name: string | null;
  membership_role: MembershipRole | null;
}

export interface PrivateResourceSummary {
  id: string;
  resource_type: PrivateResourceType;
  title: string;
  content_summary: string;
  created_at: string;
  updated_at?: string;
}

export interface DataAccessGrantSummary {
  id: string;
  organization_id: string;
  resource_type: PrivateResourceType;
  resource_id: string;
  purpose: string;
  granted_at: string;
  expires_at: string | null;
  revoked_at: string | null;
}

export interface ActivityEventSummary {
  id: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  outcome: "success" | "denied" | "failure";
  metadata: Record<string, unknown>;
  created_at: string;
}
