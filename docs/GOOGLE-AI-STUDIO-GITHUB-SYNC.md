# Google AI Studio ↔ GitHub synchronization

## Purpose

Keep the existing FutureChange Google AI Studio work and the GitHub source repository aligned without losing either environment's changes.

**Repository:** `mrianchi-wq/FutureChange`  
**Development branch:** `stage-2-security-foundation`  
**Current documented baseline (2026-11-30):** `2e85c0040e1d0a080bc6978b7e27f54462e06f15`

This guide is a safety procedure, not proof that an AI Studio connection already exists. The GitHub repository is not currently verified as linked to the user's AI Studio workspace.

## Important rules

1. Never assume a GitHub push has updated AI Studio. Sync must be initiated and verified in AI Studio.
2. Do not overwrite, reset, force-push, rename, delete, or recreate the existing repository to work around a connection problem.
3. Before linking or importing, preserve the current AI Studio project using its available download/export or version-history facility. Keep the backup outside the project workspace.
4. Inspect the AI Studio project's files and any unsynced edits before choosing a sync direction.
5. Do not push AI Studio files over GitHub until a file-by-file change review confirms what will be replaced.
6. Never commit `.env`, API keys, passwords, tokens, private certificates, production data, or other secrets. Use `.env.example` for placeholders only.
7. Do not alter protected Master Owner authentication, password/PIN handling, session controls, authorization middleware, or database security as part of synchronization setup.
8. Do not deploy or provision cloud resources as part of this procedure.

## Safe connection procedure

### A. Inspect and preserve the current AI Studio workspace

- Open the existing FutureChange project in Google AI Studio Build mode.
- Review its Code/files view and Version History.
- Use the available Download App/export option, if offered, and retain that archive as a rollback copy.
- Record any files or edits that exist in AI Studio but are not present in GitHub.
- Do not proceed to a push operation if this comparison has not been completed.

### B. Confirm GitHub access and target

- Confirm the Google AI Studio GitHub integration is authorized for the exact repository `mrianchi-wq/FutureChange`.
- Confirm repository access is granted to the Google AI Studio GitHub app/account.
- Target the existing repository and the development branch `stage-2-security-foundation`.
- Do not select `main` as the development target; it is intentionally preserved.

### C. Link or import cautiously

Google's current Build-mode documentation describes both importing an existing repository (Add files `+` → **Import from GitHub**) and two-way synchronization through Settings → GitHub.

- If the existing workspace offers a way to link the exact existing repository and branch, inspect the proposed file/commit changes before confirming.
- If the existing workspace only offers creation of a new repository, stop. Do not create a duplicate.
- Importing from GitHub may create a separate AI Studio workspace rather than reconnecting the original workspace. If considering that route, first preserve the original workspace and verify that a separate imported workspace is acceptable. Do not discard the original.
- If the UI warns that GitHub commits or AI Studio files will be overwritten, cancel until the differences are understood and backed up.

### D. First synchronization

- Prefer a pull from the GitHub development branch into a clean/verified AI Studio workspace when the comparison shows that GitHub is the intended baseline.
- Review the sync preview and conflict diff before applying it.
- If AI Studio contains unique work, preserve it separately and reconcile it deliberately; do not choose "keep GitHub" or "keep AI Studio" blindly.
- After syncing, verify the branch and latest commit shown in AI Studio match the intended GitHub revision.
- Run the available project checks. A successful sync is not the same as a successful build or a production deployment.

### E. Ongoing workflow

1. Make and review code changes on `stage-2-security-foundation`.
2. Commit and push to GitHub.
3. In AI Studio, use its GitHub panel to pull/sync the intended branch.
4. Review changed files and conflicts before accepting.
5. If editing in AI Studio, review its outgoing diff before pushing back to the same development branch.
6. Keep `main` protected from unreviewed development changes.

## Current repository safeguards and limitations

- The repository README states that the project is not production-ready.
- PostgreSQL RLS and a restricted runtime database role are not yet configured.
- No production database, hosting, cloud resource, or deployment is configured.
- A successful GitHub ↔ AI Studio sync does not remove these release blockers.
- The GitHub development branch was observed as unprotected at the documented baseline. Branch protection is a separate repository-administration change and is not enabled by this document.

## Official reference

- Google AI Studio Build mode: https://ai.google.dev/gemini-api/docs/aistudio-build-mode

Google's documentation describes GitHub import, linking an existing repository, two-way sync, and conflict review in the AI Studio GitHub panel. Exact controls may vary by workspace/account, so follow the UI's current preview and warnings rather than assuming a button is safe.
