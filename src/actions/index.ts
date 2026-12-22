// Reusable action handlers wired to both `rovo:agent` and `rovo:mcp` in manifest.yml.
// Zero Forge LLM calls: every handler executes deterministic lookups over KVS, Jira, and Confluence.

import { normalizeEquipmentTag, searchEquipmentSops } from '../lib/confluence';
import {
  buildUnitConflictBoard,
  detectSimopsConflicts,
  fetchIssueMetadata,
  resolveParentUnit,
} from '../lib/conflicts';
import { evaluateReadiness, isTemporaryWindowExpired } from '../lib/riskEngine';
import {
  extractProjectKey,
  getMocRecord,
  getProjectConfig,
  listMocRecords,
} from '../lib/storage';
import { ApiAuthMode, DEFAULT_PROJECT_KEY } from '../lib/types';

function chooseAuthMode(context: Record<string, unknown> | undefined): ApiAuthMode {
  return typeof context?.accountId === 'string' && context.accountId.trim() ? 'asUser' : 'asApp';
}

/**
 * Action: get-moc-readiness
 * Returns deterministic tier, readiness score, required roles, SOP drift status, and blockers[].
 */
export async function getMocReadiness(
  payload: { issueKey?: string },
  context?: Record<string, unknown>
) {
  const issueKey = (payload?.issueKey ?? '').trim().toUpperCase();
  if (!issueKey) {
    return { error: 'issueKey is required.' };
  }

  const mode = chooseAuthMode(context);
  const projectKey = extractProjectKey(issueKey);
  const [record, projectConfig] = await Promise.all([
    getMocRecord(issueKey),
    getProjectConfig(projectKey),
  ]);

  if (!record) {
    return {
      issueKey,
      hasIntake: false,
      readyForExecution: false,
      readinessScore: 0,
      blockers: [`No MOC safety intake record exists for ${issueKey}.`],
    };
  }

  let reporterAccountId = record.reporterAccountId;
  try {
    const meta = await fetchIssueMetadata(issueKey, mode);
    reporterAccountId = meta.reporterAccountId ?? reporterAccountId;
  } catch {
    // Keep stored reporter if Jira metadata lookup fails transiently.
  }

  const conflicts = await detectSimopsConflicts({
    projectConfig,
    equipmentTag: record.equipmentTag,
    parentUnit: record.parentUnit,
    excludeIssueKey: issueKey,
    mode,
  });

  const evaluation = evaluateReadiness({
    equipmentTag: record.equipmentTag,
    parentUnit: record.parentUnit,
    changeType: record.changeType,
    durationType: record.durationType,
    expiresAt: record.expiresAt,
    hazardTriggers: record.hazardTriggers,
    pinnedSops: record.pinnedSops,
    checklist: record.checklist,
    signOffs: record.signOffs,
    conflictAck: record.conflictAck,
    conflicts,
    reporterAccountId,
    invalidated: record.invalidated,
    invalidationReasons: record.invalidationReasons,
  });

  return {
    issueKey,
    hasIntake: true,
    equipmentTag: record.equipmentTag,
    parentUnit: record.parentUnit,
    changeType: record.changeType,
    durationType: record.durationType,
    expiresAt: record.expiresAt,
    tier: evaluation.tier,
    tierReasons: evaluation.tierReasons,
    requiredRoles: evaluation.requiredRoles,
    readinessScore: evaluation.readinessScore,
    readyForExecution: evaluation.blockers.length === 0,
    blockers: evaluation.blockers,
    isExpired: evaluation.isExpired,
    hasSopDrift: evaluation.hasSopDrift,
    activeConflicts: conflicts.map((c) => ({
      issueKey: c.issueKey,
      overlapType: c.overlapType,
      equipmentTag: c.equipmentTag,
      parentUnit: c.parentUnit,
      status: c.status,
    })),
    pinnedSopCount: record.pinnedSops.length,
    invalidated: record.invalidated,
  };
}

/**
 * Action: find-equipment-sops
 * Normalizes an equipment tag and searches the configured Confluence space for matching SOP pages.
 */
export async function findEquipmentSops(
  payload: { equipmentTag?: string; spaceKey?: string; projectKey?: string },
  context?: Record<string, unknown>
) {
  const rawTag = payload?.equipmentTag ?? '';
  const normalizedTag = normalizeEquipmentTag(rawTag);
  if (!normalizedTag) {
    return { error: 'equipmentTag is required.' };
  }

  const projectKey = (payload?.projectKey || DEFAULT_PROJECT_KEY).trim().toUpperCase();
  const projectConfig = await getProjectConfig(projectKey);
  const spaceKey = (payload?.spaceKey || projectConfig.confluenceSpaceKey).trim().toUpperCase();

  const result = await searchEquipmentSops(normalizedTag, spaceKey, chooseAuthMode(context));
  return {
    normalizedTag: result.normalizedTag,
    spaceKey: result.spaceKey,
    matchCount: result.pages.length,
    pages: result.pages,
  };
}

/**
 * Action: check-unit-conflicts
 * Checks SIMOPS conflicts for a specific equipmentTag/parentUnit/issueKey, or returns the full
 * unit-grouped conflict board when no specific target is supplied.
 */
export async function checkUnitConflicts(
  payload: {
    projectKey?: string;
    equipmentTag?: string;
    parentUnit?: string;
    issueKey?: string;
  },
  context?: Record<string, unknown>
) {
  const mode = chooseAuthMode(context);
  const derivedProjectKey = payload?.issueKey
    ? extractProjectKey(payload.issueKey)
    : payload?.projectKey || DEFAULT_PROJECT_KEY;
  const projectConfig = await getProjectConfig(derivedProjectKey);

  let targetTag = normalizeEquipmentTag(payload?.equipmentTag ?? '');
  let targetUnit = (payload?.parentUnit ?? '').trim();

  if (payload?.issueKey && !targetTag && !targetUnit) {
    const rec = await getMocRecord(payload.issueKey);
    if (rec) {
      targetTag = normalizeEquipmentTag(rec.equipmentTag);
      targetUnit = rec.parentUnit;
    }
  }

  if (targetTag || targetUnit) {
    const resolvedUnit = resolveParentUnit(targetTag, projectConfig.tagToUnitMap, targetUnit);
    const conflicts = await detectSimopsConflicts({
      projectConfig,
      equipmentTag: targetTag,
      parentUnit: resolvedUnit,
      excludeIssueKey: payload?.issueKey,
      mode,
    });

    return {
      projectKey: projectConfig.projectKey,
      equipmentTag: targetTag,
      parentUnit: resolvedUnit,
      hasConflicts: conflicts.length > 0,
      conflictCount: conflicts.length,
      conflicts,
    };
  }

  return buildUnitConflictBoard(projectConfig, mode);
}

/**
 * Action: list-invalidated-mocs
 * Lists MOC records with invalidated approvals, drifted SOPs, or expired temporary windows.
 */
export async function listInvalidatedMocs(payload: { projectKey?: string }) {
  const projectKey = (payload?.projectKey || DEFAULT_PROJECT_KEY).trim().toUpperCase();
  const records = await listMocRecords(projectKey);
  const nowMs = Date.now();

  const items = records
    .map((rec) => {
      const reasons = [...rec.invalidationReasons];
      const expired = isTemporaryWindowExpired(
        rec.changeType,
        rec.durationType,
        rec.expiresAt,
        nowMs
      );
      if (expired) {
        reasons.push(`Temporary window expired on ${rec.expiresAt}.`);
      }

      const driftedSops = rec.pinnedSops.filter((s) => s.drifted);
      if (driftedSops.length > 0) {
        reasons.push(
          `SOP drift detected: ${driftedSops.map((s) => `${s.title} (v${s.version} -> v${s.latestVersion ?? '?'})`).join(', ')}.`
        );
      }

      const hasInvalidatedSignOff = Object.values(rec.signOffs).some(
        (s) => s?.status === 'INVALIDATED' || s?.invalidated
      );
      if (!rec.invalidated && !expired && driftedSops.length === 0 && !hasInvalidatedSignOff) {
        return null;
      }

      return {
        issueKey: rec.issueKey,
        summary: rec.summary ?? '',
        equipmentTag: rec.equipmentTag,
        parentUnit: rec.parentUnit,
        tier: rec.tier,
        expiresAt: rec.expiresAt,
        invalidated: rec.invalidated,
        isExpired: expired,
        driftedSops: driftedSops.map((s) => ({
          pageId: s.pageId,
          title: s.title,
          pinnedVersion: s.version,
          latestVersion: s.latestVersion,
        })),
        reasons: Array.from(new Set(reasons)),
        updatedAt: rec.updatedAt,
      };
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return {
    projectKey,
    count: items.length,
    items,
  };
}
