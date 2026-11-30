> **Current-status correction (2026-11-30):** This file began as a pre-RLS rollout plan. In v0.2, migration `009_database_security_and_rls.sql` enables and forces RLS on tenant/applicant tables; migration `010_private_resources_and_cleanup.sql` adds individual-owned private resources with grant-gated organization reads; migration `012_workspace_rls_creator_bootstrap.sql` corrects creator visibility for initial organization-workspace bootstrap; and migration `013_private_resource_grant_column_qualification.sql` corrects resource-to-grant matching. Statements below saying no RLS policies are enabled are historical. Further negative tests and deployment-role verification remain release gates. See [the current development audit](DEVELOPMENT-AUDIT-2026-11-30.md).

# FutureChange tenant-isolation rollout plan

**Status:** Design and transaction-context helper only. No RLS policies are enabled and no persistent database has been changed.

## Data model already present

The initial schema defines:
- `organizations` for agency/business/enterprise tenants;
- `workspaces` with personal or organization ownership;
- `workspace_memberships` with owner/admin/member/viewer roles and active/invited/suspended/revoked states;
- `data_access_grants` for individual-to-organization access, with purpose, expiry and revocation fields.

Individual ownership must remain separate from organization membership. A platform role must not bypass an individual's private-data permission.

## API transaction contract

Use `withUserTransaction(pool, authenticatedUserId, callback)` for every tenant-scoped database operation:
1. Obtain the user UUID from a verified server-side session.
2. Begin a transaction on one checked-out PostgreSQL client.
3. Set `app.current_user_id` with parameterized transaction-local `set_config(..., true)`.
4. Execute all tenant queries through the provided client.
5. Commit or roll back before releasing the client.

Never accept the authenticated user ID or organization authority from request input. Never mix the helper's client with `pool.query` inside the same tenant operation.

## Database-role prerequisites

Before enabling RLS:
- Create/use a dedicated application role with only required DML privileges.
- The application role must not own protected tables and must not have `BYPASSRLS`.
- Apply migrations as a separate schema-owner/migration role.
- Use `FORCE ROW LEVEL SECURITY` where appropriate.
- Keep credentials for the migration role out of the application runtime.
- Verify connection-pool behavior and ensure transaction-local settings do not survive commit or rollback.

A database owner/superuser connection must never be used by the production API.

## Policy design principles

- Personal workspace rows: only the individual owner.
- Organization workspace rows: only active members of that workspace.
- Organization records: creator during bootstrap and active authorized workspace members thereafter.
- Membership records: members can read their own membership; only a narrowly authorized invitation/management operation can add, suspend, change or revoke other members.
- Access grants: individuals create and revoke grants for their own data; an organization may verify only grants addressed to that organization.
- Grant checks must match the individual, organization, resource type, resource ID, purpose, non-revoked state and non-expired state.
- Do not give platform admins or the Master Owner an implicit bypass into individual-owned private documents.
- Deny by default. Do not add permissive placeholder policies to make development queries pass.

## Avoiding policy recursion

Membership policies must not recursively query themselves through workspace/organization policies. Prefer narrowly scoped helper functions only after their ownership, fixed search path, privileges, and RLS interaction have been reviewed. Do not introduce broad SECURITY DEFINER functions or bypass-RLS helpers without a separate security review.

Membership invitation and organization onboarding need an explicit controlled database/API flow. Do not allow a user to self-assign an arbitrary organization role by inserting their own membership row.

## Required PostgreSQL negative tests

Use at least two organizations (Agency A and Agency B), two individual users, multiple memberships, and explicit grant fixtures.

- Agency A cannot select, insert, update or delete Agency B workspace/organization records.
- An agency member cannot read another member's personal workspace.
- An agency cannot access an individual's private resource without a matching active grant.
- Wrong resource, wrong organization, wrong purpose, expired grant and revoked grant all deny access.
- A user cannot escalate their own membership role or create a membership in an unrelated organization.
- A request-supplied user ID or organization ID cannot override the session-derived database context.
- After commit and rollback, a pooled connection has no residual `app.current_user_id`.
- A restricted application role cannot bypass RLS or access tables outside its grants.

## Release gates

Do not implement or enable RLS in a persistent database until:
1. the restricted database role and migration role are agreed and configured;
2. tenant-scoped API routes consistently use the transaction helper;
3. membership and access-grant workflows are implemented;
4. the full negative test suite passes against PostgreSQL;
5. the user explicitly approves any persistent database or infrastructure operation.
