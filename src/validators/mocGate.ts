// Jira workflow validator (`jira:workflowValidator`) for MOC Gatekeeper.
// STRICTLY FAIL-CLOSED: any missing intake record, lookup error, expired temporary window,
// SOP version drift, unacknowledged SIMOPS conflict, incomplete checklist, or separation-of-duties
// violation returns { result: false, errorMessage }. Returns { result: true } ONLY when every gate passes.

import { checkPinnedSopDrift } from '../lib/confluence';
import { detectSimopsConflicts, fetchIssueMetadata } from '../lib/conflicts';
import {
  getMocRecordProperty,
  getProjectConfigProperty,
  MOC_RECORD_PROPERTY_KEY,
  PROJECT_CONFIG_PROPERTY_KEY,
} from '../lib/entityProperties';
import { evaluateReadiness } from '../lib/riskEngine';
import {
  appendAuditEvent,
  buildDefaultProjectConfig,
  extractProjectKey,
  getMocRecord,
  getStoredProjectConfig,
} from '../lib/storage';
import { MocRecord, ProjectConfig, ValidationResult } from '../lib/types';

interface WorkflowValidatorPayload {
  issue?: {
    key?: string;
    id?: string;
    fields?: {
      project?: { key?: string };
      reporter?: { accountId?: string };
    };
  };
  transition?: {
    from?: { id?: string; name?: string };
    to?: { id?: string; name?: string };
  };
}

export async function validateMocGate(
  payload: WorkflowValidatorPayload
): Promise<ValidationResult> {
  const issueKey = payload?.issue?.key?.trim().toUpperCase();

  try {
    if (!issueKey) {
      return {
        result: false,
        errorMessage: 'MOC Gate blocked (fail-closed): issue key missing from workflow validator payload.',
      };
    }

    const projectKey =
      payload?.issue?.fields?.project?.key?.trim().toUpperCase() || extractProjectKey(issueKey);

    // 1. Load MOC record & project config from Jira entity properties first, with KVS fallback.
    let record: MocRecord | null = null;
    try {
      record = await getMocRecordProperty(issueKey, 'asApp');
    } catch (propErr) {
      console.error(
        `[moc-validator] Failed reading issue property ${issueKey}/${MOC_RECORD_PROPERTY_KEY}; falling back to KVS:`,
        propErr
      );
    }
    if (!record) {
      record = await getMocRecord(issueKey);
      if (record) {
        console.info(`[moc-validator] Loaded ${issueKey} from KVS fallback (entity property missing).`);
      }
    }

    let projectConfig: ProjectConfig | null = null;
    try {
      projectConfig = await getProjectConfigProperty(projectKey, 'asApp');
    } catch (propErr) {
      console.error(
        `[moc-validator] Failed reading project property ${projectKey}/${PROJECT_CONFIG_PROPERTY_KEY}; falling back to KVS:`,
        propErr
      );
    }
    if (!projectConfig) {
      projectConfig = (await getStoredProjectConfig(projectKey)) ?? buildDefaultProjectConfig(projectKey);
    }

    if (!record) {
      const errorMessage = `MOC Gate blocked (${issueKey}): no safety intake record found. Open the MOC Gatekeeper issue panel to complete intake, SOP pinning, checklist, and sign-offs.`;
      await appendAuditEvent({
        issueKey,
        eventType: 'GATE_BLOCKED',
        actorAccountId: 'system:workflow-validator',
        summary: errorMessage,
      }).catch(() => undefined);
      return { result: false, errorMessage };
    }

    // 2. Fetch authoritative issue reporter from Jira via asApp() for separation-of-duties check.
    const issueMeta = await fetchIssueMetadata(issueKey, 'asApp');
    const reporterAccountId = issueMeta.reporterAccountId ?? record.reporterAccountId;

    // 3. Re-query active SIMOPS conflicts via bounded JQL (/rest/api/3/search/jql).
    const conflicts = await detectSimopsConflicts({
      projectConfig,
      equipmentTag: record.equipmentTag,
      parentUnit: record.parentUnit,
      excludeIssueKey: issueKey,
      mode: 'asApp',
    });

    // 4. Re-check live Confluence SOP page versions (fail-closed if any lookup errors).
    let checkedSops = record.pinnedSops;
    if (record.pinnedSops.length > 0) {
      const driftResult = await checkPinnedSopDrift(record.pinnedSops, 'asApp');
      checkedSops = driftResult.updatedSops;
    }

    // 5. Run full deterministic readiness evaluation (includes expiry, drift, SIMOPS, checklist, SoD).
    const evaluation = evaluateReadiness({
      equipmentTag: record.equipmentTag,
      parentUnit: record.parentUnit,
      changeType: record.changeType,
      durationType: record.durationType,
      expiresAt: record.expiresAt,
      hazardTriggers: record.hazardTriggers,
      pinnedSops: checkedSops,
      checklist: record.checklist,
      signOffs: record.signOffs,
      conflictAck: record.conflictAck,
      conflicts,
      reporterAccountId,
      invalidated: record.invalidated,
      invalidationReasons: record.invalidationReasons,
    });

    if (evaluation.blockers.length > 0) {
      const transitionName = payload?.transition?.to?.name ?? 'target status';
      const errorMessage = `MOC Gate blocked transition of ${issueKey} to "${transitionName}" (Tier ${evaluation.tier}, Readiness ${evaluation.readinessScore}%): ${evaluation.blockers.join(' | ')}`;

      await appendAuditEvent({
        issueKey,
        eventType: 'GATE_BLOCKED',
        actorAccountId: 'system:workflow-validator',
        summary: errorMessage,
        metadata: {
          tier: evaluation.tier,
          readinessScore: evaluation.readinessScore,
          blockers: evaluation.blockers,
          transitionTo: transitionName,
        },
      }).catch(() => undefined);

      return { result: false, errorMessage };
    }

    await appendAuditEvent({
      issueKey,
      eventType: 'GATE_PASSED',
      actorAccountId: 'system:workflow-validator',
      summary: `MOC Gate PASSED for ${issueKey} (Tier ${evaluation.tier}, Readiness 100%).`,
      metadata: {
        tier: evaluation.tier,
        transitionTo: payload?.transition?.to?.name ?? 'target status',
      },
    }).catch(() => undefined);

    return { result: true };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const errorMessage = `MOC Gate blocked (${issueKey || 'unknown'}) — fail-closed due to verification error: ${detail}`;

    if (issueKey) {
      await appendAuditEvent({
        issueKey,
        eventType: 'GATE_BLOCKED',
        actorAccountId: 'system:workflow-validator',
        summary: errorMessage,
      }).catch(() => undefined);
    }

    return { result: false, errorMessage };
  }
}
