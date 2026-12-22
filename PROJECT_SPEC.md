# Industrial MOC & Safety Gatekeeper — Build Rules

## Stack & Constraints
- Platform: Atlassian Forge (serverless, zero external backend hosting, $0 Forge LLM calls)
- OS / Shell: Windows PowerShell (do NOT chain commands with `&&`; use separate lines or `;`)
- UI: Single Vite + React + TypeScript Custom UI app inside `static/ui` (`base: './'` in `vite.config.ts`)
- Storage: `@forge/kvs` (store audit events as individual keyed records, not one unbounded array)
- Auth/Privacy: Store Atlassian `accountId` only (resolve display names at render time); use `api.asUser()` for user actions and `api.asApp()` only where event triggers/validators require it.

## Mandatory API & Safety Rules
- Before writing `manifest.yml` entries for Preview modules (`jira:workflowValidator`, `rovo:mcp`, `rovo:skill`) or Confluence/Jira scopes, verify the exact current syntax and scope names against official Atlassian Forge docs.
- Use bounded JQL with `/rest/api/3/search/jql` (unbounded JQL queries are rejected).
- Validation is FAIL-CLOSED: if storage or Confluence lookups error, or if a temporary bypass expired, return `{ result: false, errorMessage: "..." }`.
- Enforce separation of duties server-side using the authenticated caller `accountId`.

## Core Modules to Build
1. `jira:issuePanel` — Intake form, deterministic Risk Tier (1/2/3), Confluence SOP matcher, SIMOPS banner, dynamic checklist, role sign-offs, readiness score, audit timeline.
2. `jira:projectPage` — Active Changes Registry, Unit SIMOPS Conflict Board, Invalidated Approvals Queue.
3. `jira:projectSettingsPage` — Tag-to-unit hierarchy, role `accountId` mapping, Confluence space key.
4. `jira:workflowValidator` — Hard gate blocking transition into Approved for Execution.
5. Triggers: `avi:confluence:updated:page` (SOP drift invalidation) and `avi:jira:updated:issue` (scope-edit re-evaluation).
6. Shared `action` layer wired to both `rovo:agent` and `rovo:mcp` (4 tools: `get-moc-readiness`, `find-equipment-sops`, `check-unit-conflicts`, `list-invalidated-mocs`).