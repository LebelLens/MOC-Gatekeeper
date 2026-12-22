// Reusable action handlers wired to both `rovo:agent` and `rovo:mcp` in manifest.yml.
// Zero Forge LLM calls: every handler executes deterministic lookups over Jira Entity Properties,
// Jira REST APIs, and Confluence REST APIs (avoiding @forge/kvs cross-product isolation).

import { normalizeEquipmentTag, searchEquipmentSops } from '../lib/confluence';
import {
  buildUnitConflictBoard,
  detectSimopsConflicts,
  fetchIssueMetadata,
  resolveParentUnit,
} from '../lib/conflicts';
import {
  getMocRecordProperty,
  getProjectConfigProperty,
  listMocRecordProperties,
  MOC_RECORD_PROPERTY_KEY,
  PROJECT_CONFIG_PROPERTY_KEY,
} from '../lib/entityProperties';
import { evaluateReadiness, isTemporaryWindowExpired } from '../lib/riskEngine';
import { buildDefaultProjectConfig, extractProjectKey } from '../lib/storage';
import { ApiAuthMode, DEFAULT_PROJECT_KEY, ProjectConfig } from '../lib/types';

function extractAccountId(context: Record<string, unknown> | undefined): string | null {
  if (typeof context?.accountId === 'string' && context.accountId.trim()) {
    return context.accountId.trim();
  }
  const principal = context?.principal as { accountId?: unknown } | string | undefined;
  if (typeof principal === 'string' && principal.trim()) {
    return principal.trim();
  }
  if (
    principal &&
    typeof principal === 'object' &&
    typeof principal.accountId === 'string' &&
    principal.accountId.trim()
  ) {
    return principal.accountId.trim();
  }
  return null;
}

function summarizeContext(context: Record<string, unknown> | undefined) {
  const accountId = extractAccountId(context);
  const installContext =
    typeof context?.installContext === 'string' ? context.installContext : 'unknown';
  return {
    hasAccountId: Boolean(accountId),
    accountIdSource:
      typeof context?.accountId === 'string' && context.accountId.trim()
        ? 'context.accountId'
        : accountId
          ? 'context.principal'
          : 'none',
    installContext,
    isConfluenceInstall: installContext.startsWith('ari:cloud:confluence:'),
    contextKeys: Object.keys(context ?? {}),
  };
}

function chooseAuthMode(
  context: Record<string, unknown> | undefined,
  actionName: string
): ApiAuthMode {
  const summary = summarizeContext(context);
  if (summary.hasAccountId) {
    return 'asUser';
  }
  console.warn(
    `[moc-action:${actionName}] Missing accountId in context.accountId and context.principal; falling back to asApp.`,
    summary
  );
  return 'asApp';
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function loadProjectConfigFromJira(
  projectKey: string,
  mode: ApiAuthMode,
  actionName: string
): Promise<{ config: ProjectConfig; source: 'jira-property' | 'default' }> {
  const cleanKey = (projectKey || DEFAULT_PROJECT_KEY).trim().toUpperCase();
  const stored = await getProjectConfigProperty(cleanKey, mode);
  if (stored) {
    return { config: stored, source: 'jira-property' };
  }
  console.info(
    `[moc-action:${actionName}] No Jira project property ${cleanKey}/${PROJECT_CONFIG_PROPERTY_KEY}; using defaults.`
  );
  return { config: buildDefaultProjectConfig(cleanKey), source: 'default' };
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
    console.warn('[moc-action:get-moc-readiness] Missing required issueKey.');
    return { error: 'issueKey is required.' };
  }

  const ctxSummary = summarizeContext(context);
  const mode = chooseAuthMode(context, 'get-moc-readiness');
  const projectKey = extractProjectKey(issueKey);

  let record;
  let configResult;
  try {
    [record, configResult] = await Promise.all([
      getMocRecordProperty(issueKey, mode),
      loadProjectConfigFromJira(projectKey, mode, 'get-moc-readiness'),
    ]);
  } catch (err) {
    const detail = formatError(err);
    console.error('[moc-action:get-moc-readiness] Jira entity property read failed.', {
      issueKey,
      projectKey,
      propertyKey: MOC_RECORD_PROPERTY_KEY,
      configPropertyKey: PROJECT_CONFIG_PROPERTY_KEY,
      mode,
      ...ctxSummary,
      error: detail,
    });
    throw new Error(`Failed to read MOC entity properties for ${issueKey}: ${detail}`);
  }

  const projectConfig = configResult.config;

  if (!record) {
    console.warn('[moc-action:get-moc-readiness] No MOC entity property found on issue.', {
      issueKey,
      projectKey,
      propertyKey: MOC_RECORD_PROPERTY_KEY,
      configSource: configResult.source,
      mode,
      ...ctxSummary,
    });

    return {
      issueKey,
      hasIntake: false,
      readyForExecution: false,
      readinessScore: 0,
      blockers: [`No MOC safety intake record exists for ${issueKey}.`],
    };
  }

  let reporterAccountId = record.reporterAccountId;
  let metadataError: string | null = null;
  try {
    const meta = await fetchIssueMetadata(issueKey, mode);
    reporterAccountId = meta.reporterAccountId ?? reporterAccountId;
  } catch (err) {
    metadataError = formatError(err);
    console.error('[moc-action:get-moc-readiness] Jira issue metadata lookup failed.', {
      issueKey,
      mode,
      ...ctxSummary,
      error: metadataError,
    });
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

  if (metadataError) {
    console.warn(
      '[moc-action:get-moc-readiness] Proceeding with stored reporterAccountId after metadata error.',
      { issueKey, hasStoredReporter: Boolean(record.reporterAccountId), metadataError }
    );
  }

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

  const mode = chooseAuthMode(context, 'find-equipment-sops');
  const projectKey = (payload?.projectKey || DEFAULT_PROJECT_KEY).trim().toUpperCase();
  const { config: projectConfig, source: configSource } = await loadProjectConfigFromJira(
    projectKey,
    mode,
    'find-equipment-sops'
  );
  const spaceKey = (payload?.spaceKey || projectConfig.confluenceSpaceKey).trim().toUpperCase();

  console.info('[moc-action:find-equipment-sops] Searching Confluence SOPs.', {
    normalizedTag,
    projectKey,
    spaceKey,
    configSource,
    mode,
    ...summarizeContext(context),
  });

  const result = await searchEquipmentSops(normalizedTag, spaceKey, mode);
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
  const ctxSummary = summarizeContext(context);
  const mode = chooseAuthMode(context, 'check-unit-conflicts');
  const derivedProjectKey = (
    payload?.issueKey
      ? extractProjectKey(payload.issueKey)
      : payload?.projectKey || DEFAULT_PROJECT_KEY
  )
    .trim()
    .toUpperCase();

  const { config: projectConfig, source: configSource } = await loadProjectConfigFromJira(
    derivedProjectKey,
    mode,
    'check-unit-conflicts'
  );

  let targetTag = normalizeEquipmentTag(payload?.equipmentTag ?? '');
  let targetUnit = (payload?.parentUnit ?? '').trim();

  if (payload?.issueKey && !targetTag && !targetUnit) {
    const rec = await getMocRecordProperty(payload.issueKey, mode);
    if (rec) {
      targetTag = normalizeEquipmentTag(rec.equipmentTag);
      targetUnit = rec.parentUnit;
    } else {
      console.warn('[moc-action:check-unit-conflicts] Issue property not found for context lookup.', {
        issueKey: payload.issueKey.trim().toUpperCase(),
        propertyKey: MOC_RECORD_PROPERTY_KEY,
        configSource,
        mode,
        ...ctxSummary,
      });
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

    if (conflicts.length === 0) {
      console.info('[moc-action:check-unit-conflicts] Zero conflicts returned.', {
        projectKey: projectConfig.projectKey,
        equipmentTag: targetTag,
        parentUnit: resolvedUnit,
        configSource,
        mode,
        ...ctxSummary,
      });
    }

    return {
      projectKey: projectConfig.projectKey,
      equipmentTag: targetTag,
      parentUnit: resolvedUnit,
      hasConflicts: conflicts.length > 0,
      conflictCount: conflicts.length,
      conflicts,
    };
  }

  const board = await buildUnitConflictBoard(projectConfig, mode);
  if (board.totalActiveTickets === 0) {
    console.info('[moc-action:check-unit-conflicts] Conflict board returned zero active tickets.', {
      projectKey: projectConfig.projectKey,
      configSource,
      mode,
      ...ctxSummary,
    });
  }
  return board;
}

/**
 * Action: list-invalidated-mocs
 * Lists MOC records with invalidated approvals, drifted SOPs, or expired temporary windows.
 */
export async function listInvalidatedMocs(
  payload: { projectKey?: string },
  context?: Record<string, unknown>
) {
  const ctxSummary = summarizeContext(context);
  const mode = chooseAuthMode(context, 'list-invalidated-mocs');
  const projectKey = (payload?.projectKey || DEFAULT_PROJECT_KEY).trim().toUpperCase();
  const { records } = await listMocRecordProperties({
    projectKey,
    openOnly: false,
    mode,
  });

  if (records.length === 0) {
    console.info('[moc-action:list-invalidated-mocs] No MOC entity property records found for project.', {
      projectKey,
      propertyKey: MOC_RECORD_PROPERTY_KEY,
      mode,
      ...ctxSummary,
    });
  }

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
