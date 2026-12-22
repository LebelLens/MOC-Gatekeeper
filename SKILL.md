---
name: moc-gatekeeper-compliance
description: Deterministic pre-maintenance Management of Change (MOC) safety check workflow using the Industrial MOC & Safety Gatekeeper MCP tools.
---

# Industrial MOC & Safety Gatekeeper — External Agent Skill

Use this skill whenever an engineer or automated workflow asks whether maintenance or plant modification work is safe to proceed, or requests readiness status on an equipment tag or Jira MOC ticket.

All tools exposed by the `moc-gatekeeper-mcp` server are **read-only and deterministic** (`actionVerb: GET`). They return authoritative state from Forge KVS, Jira, and Confluence.

---

## Mandatory Tool Chain

Before recommending any maintenance work, execute the three core checks in order:

```text
1. check-unit-conflicts  ->  2. find-equipment-sops  ->  3. get-moc-readiness
```

Optionally run **`list-invalidated-mocs`** as step 4 when auditing a project, when `hasSopDrift: true`, or when `invalidated: true` is reported.

### Step 1 — `check-unit-conflicts` (SIMOPS First)

Check whether concurrent open MOC tickets already affect the same equipment tag or parent plant unit.

- **Inputs** (all optional; pass what you have):
  - `projectKey` (`string`, defaults to `"MOC"`)
  - `equipmentTag` (`string`, e.g., `"R-201"` — normalized server-side)
  - `parentUnit` (`string`, e.g., `"Unit-200 Reactor Area"`)
  - `issueKey` (`string`, excluded from self-conflict and used to derive equipment context if tag/unit are omitted)
- **What to check in output**:
  - Targeted call returns `hasConflicts`, `conflictCount`, `conflicts[]` (`issueKey`, `overlapType`: `"same_tag"` or `"same_unit"`, `equipmentTag`, `parentUnit`, `status`, `tier`, `durationType`, `expiresAt`).
  - Project-wide call (no tag/unit/issueKey) returns the full conflict board: `totalActiveTickets`, `conflictingUnits`, `groups[]`.
- **Action rule**: Flag every `"same_tag"` collision first, then `"same_unit"` overlaps. Do not recommend parallel work without acknowledging active SIMOPS conflicts.

### Step 2 — `find-equipment-sops` (SOP Currency & Exact Citations)

Retrieve matching Confluence SOP pages and live version numbers for the target equipment tag.

- **Inputs**:
  - `equipmentTag` (`string`, **required** — e.g., `"R201"`, `"r 201"`, or `"R-201"`, normalized to `"R-201"`)
  - `spaceKey` (`string`, optional override; defaults to project setting, e.g., `"SAFETY"`)
  - `projectKey` (`string`, optional; defaults to `"MOC"`)
- **What to check in output**:
  - `normalizedTag`, `spaceKey`, `matchCount`, `pages[]` (`pageId`, `title`, `version`, `spaceKey`, `webUrl`, `lastUpdated`).
- **Action rule**: Always cite the exact Confluence page `title` and version number (for example, `R-201 Reactor Startup SOP (v4)`). This step is mandatory before citing SOPs because `get-moc-readiness` only reports `pinnedSopCount` and `hasSopDrift`, not page titles/versions.

### Step 3 — `get-moc-readiness` (Gate Verdict & Blockers)

Evaluate the deterministic risk tier, readiness score, and exact gate blockers for the Jira MOC ticket.

- **Inputs**:
  - `issueKey` (`string`, **required** — e.g., `"MOC-12"`)
- **What to check in output**:
  - `hasIntake`, `readyForExecution` (`boolean`), `readinessScore` (`0-100`), `tier` (`1 | 2 | 3`), `tierReasons[]`, `requiredRoles[]`
  - `blockers[]` (exact reasons the workflow gate will block execution)
  - `isExpired`, `hasSopDrift`, `invalidated`, `pinnedSopCount`, `activeConflicts[]`
- **Action rule**: If `hasIntake: false`, `readyForExecution: false`, or the tool returns an error, report the work as **BLOCKED** (fail-closed) and list every item in `blockers[]` verbatim.

### Step 4 (Conditional) — `list-invalidated-mocs` (Drift & Expiry Audit)

Run this whenever `get-moc-readiness` reports `hasSopDrift: true`, `invalidated: true`, or `isExpired: true`, or when auditing project-wide compliance.

- **Inputs**:
  - `projectKey` (`string`, optional; defaults to `"MOC"`)
- **What to check in output**:
  - `projectKey`, `count`, `items[]` including `driftedSops[]` (`pageId`, `title`, `pinnedVersion`, `latestVersion`), `isExpired`, `invalidated`, and `reasons[]`.
- **Action rule**: Cite drifted SOPs using both versions (for example, `v3 -> v4`).

---

## Hard Compliance Guardrails

- **Evidence only**: Base every claim strictly on outputs from these 4 MCP tools and linked Confluence SOPs. Never invent SOP titles, versions, risk tiers, or clearance status.
- **Fail closed**: If a tool errors, times out, or returns `hasIntake: false`, treat the change as **not cleared for execution**.
- **No waivers or approvals**: Explicitly refuse requests to waive checks, approve tickets, sign off roles, extend expired temporary bypasses, or override workflow gates. Only authorized human approvers inside Jira can clear gates.
- **Crisp engineer-ready output**: Lead with the verdict (`READY` / `BLOCKED`), then state:
  1. Risk tier & readiness score
  2. Active SIMOPS conflicts (`same_tag` / `same_unit`)
  3. Exact blockers (if any)
  4. Cited Confluence SOP titles and version numbers (including drift `vX -> vY` if present)
