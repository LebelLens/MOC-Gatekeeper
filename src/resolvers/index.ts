// Forge backend resolver endpoints for the MOC Gatekeeper Custom UI.
// User-initiated Jira/Confluence API calls execute via api.asUser() inside the helpers,
// and separation of duties is strictly enforced server-side using the authenticated
// caller accountId from the Forge resolver context.

import api, { route } from '@forge/api';
import Resolver from '@forge/resolver';
import {
  checkPinnedSopDrift,
  normalizeEquipmentTag,
  searchEquipmentSops,
} from '../lib/confluence';
import {
  buildUnitConflictBoard,
  detectSimopsConflicts,
  fetchIssueMetadata,
  fetchIssueSnapshot,
  findOverlapsFromSnapshot,
  resolveParentUnit,
} from '../lib/conflicts';
import {
  getMocRecordProperty,
  getProjectConfigProperty,
  listMocRecordProperties,
  MOC_RECORD_PROPERTY_KEY,
  PROJECT_CONFIG_PROPERTY_KEY,
  setMocRecordProperty,
  setProjectConfigProperty,
} from '../lib/entityProperties';
import {
  evaluateReadiness,
  isTemporaryChange,
  isTemporaryWindowExpired,
} from '../lib/riskEngine';
import {
  appendAuditEvent,
  buildDefaultProjectConfig,
  extractProjectKey,
  getAuditTimeline,
  getMocRecord,
  getStoredProjectConfig,
  listMocRecords,
  saveMocRecord,
  saveProjectConfig,
} from '../lib/storage';
import {
  ChangeType,
  DEFAULT_PROJECT_KEY,
  DurationType,
  MocRecord,
  PinnedSop,
  ProjectConfig,
  ROLE_LABELS,
  SignOffRole,
  SimopsConflict,
  SopPage,
} from '../lib/types';

const resolver = new Resolver();

const VALID_CHANGE_TYPES = new Set<ChangeType>([
  'like_for_like',
  'temporary_bypass',
  'permanent_mod',
  'software_logic',
  'process_condition',
  'procedure_update',
]);

const VALID_DURATION_TYPES = new Set<DurationType>(['permanent', 'temporary']);
const VALID_ROLES = new Set<SignOffRole>(['process', 'ops', 'ehs']);

/**
 * Writes a MocRecord to both @forge/kvs (audit/cache compatibility) and its Jira issue
 * property (`moc-gatekeeper-record`) so cross-product actions/triggers stay in sync.
 */
async function persistMocRecord(record: MocRecord): Promise<MocRecord> {
  const saved = await saveMocRecord(record);
  try {
    await setMocRecordProperty(saved, 'asUser');
  } catch (err) {
    console.error(
      `[moc-resolver] Failed mirroring ${saved.issueKey}/${MOC_RECORD_PROPERTY_KEY} to Jira issue property:`,
      err
    );
    throw err;
  }
  return saved;
}

/**
 * Reads a MocRecord from Jira issue property first; if absent and present in Jira KVS,
 * backfills it into the Jira issue property once.
 */
async function loadMocRecordWithBackfill(issueKey: string): Promise<MocRecord | null> {
  let fromProp: MocRecord | null = null;
  try {
    fromProp = await getMocRecordProperty(issueKey, 'asUser');
  } catch (err) {
    console.error(
      `[moc-resolver] Failed reading ${issueKey}/${MOC_RECORD_PROPERTY_KEY}; checking KVS:`,
      err
    );
  }
  if (fromProp) {
    return fromProp;
  }

  const fromKvs = await getMocRecord(issueKey);
  if (!fromKvs) {
    return null;
  }

  try {
    await setMocRecordProperty(fromKvs, 'asUser');
    console.info(`[moc-backfill] Backfilled ${issueKey}/${MOC_RECORD_PROPERTY_KEY} from Jira KVS.`);
  } catch (err) {
    console.error(
      `[moc-backfill] Failed backfilling ${issueKey}/${MOC_RECORD_PROPERTY_KEY} from Jira KVS:`,
      err
    );
  }
  return fromKvs;
}

/**
 * Reads ProjectConfig from Jira project property first; if absent and present in Jira KVS,
 * backfills it once (best-effort if the caller is not a project admin).
 */
async function loadProjectConfigWithBackfill(projectKey: string): Promise<ProjectConfig> {
  let fromProp: ProjectConfig | null = null;
  try {
    fromProp = await getProjectConfigProperty(projectKey, 'asUser');
  } catch (err) {
    console.error(
      `[moc-resolver] Failed reading ${projectKey}/${PROJECT_CONFIG_PROPERTY_KEY}; checking KVS:`,
      err
    );
  }
  if (fromProp) {
    return fromProp;
  }

  const fromKvs = await getStoredProjectConfig(projectKey);
  if (!fromKvs) {
    console.info(
      `[moc-resolver] No project config in Jira property or KVS for ${projectKey}; returning defaults.`
    );
    return buildDefaultProjectConfig(projectKey);
  }

  try {
    await setProjectConfigProperty(fromKvs, 'asUser');
    console.info(
      `[moc-backfill] Backfilled ${projectKey}/${PROJECT_CONFIG_PROPERTY_KEY} from Jira KVS.`
    );
  } catch (err) {
    console.warn(
      `[moc-backfill] Could not backfill ${projectKey}/${PROJECT_CONFIG_PROPERTY_KEY} (caller may lack ADMINISTER_PROJECTS):`,
      err
    );
  }
  return fromKvs;
}

/**
 * Discovers project MOC records via Jira entity properties merged with Jira KVS,
 * backfilling any KVS-only records into Jira issue properties once.
 */
async function loadProjectRecordsWithBackfill(projectKey: string) {
  const [discovered, kvsRecords] = await Promise.all([
    listMocRecordProperties({ projectKey, openOnly: false, mode: 'asUser' }),
    listMocRecords(projectKey),
  ]);

  const mergedByKey = new Map<string, MocRecord>(discovered.recordsByKey);
  const toBackfill: MocRecord[] = [];

  for (const kvsRec of kvsRecords) {
    const key = kvsRec.issueKey.toUpperCase();
    const existing = mergedByKey.get(key);
    if (!existing) {
      mergedByKey.set(key, kvsRec);
      toBackfill.push(kvsRec);
    } else if ((kvsRec.updatedAt || '') > (existing.updatedAt || '')) {
      mergedByKey.set(key, kvsRec);
      toBackfill.push(kvsRec);
    }
  }

  if (toBackfill.length > 0) {
    await Promise.all(
      toBackfill.map(async (rec) => {
        try {
          await setMocRecordProperty(rec, 'asUser');
          console.info(
            `[moc-backfill] Backfilled ${rec.issueKey}/${MOC_RECORD_PROPERTY_KEY} from Jira KVS.`
          );
        } catch (err) {
          console.error(
            `[moc-backfill] Failed backfilling ${rec.issueKey}/${MOC_RECORD_PROPERTY_KEY} from Jira KVS:`,
            err
          );
        }
      })
    );
  }

  return {
    issues: discovered.issues,
    openIssues: discovered.issues.filter((i) => i.statusCategory !== 'done'),
    recordsByKey: mergedByKey,
    records: Array.from(mergedByKey.values()),
  };
}

function getCallerAccountId(context: Record<string, unknown> | undefined): string {
  const accountId = typeof context?.accountId === 'string' ? context.accountId.trim() : '';
  if (!accountId) {
    throw new Error('Authenticated caller accountId is missing from Forge context.');
  }
  return accountId;
}

function getIssueKeyFromRequest(
  payload: { issueKey?: string } | undefined,
  context: Record<string, unknown> | undefined
): string {
  const fromPayload = typeof payload?.issueKey === 'string' ? payload.issueKey.trim() : '';
  const extension = context?.extension as { issue?: { key?: string } } | undefined;
  const fromContext = typeof extension?.issue?.key === 'string' ? extension.issue.key.trim() : '';
  const issueKey = (fromPayload || fromContext).toUpperCase();
  if (!issueKey) {
    throw new Error('issueKey is required.');
  }
  return issueKey;
}

function getProjectKeyFromRequest(
  payload: { projectKey?: string } | undefined,
  context: Record<string, unknown> | undefined
): string {
  const fromPayload = typeof payload?.projectKey === 'string' ? payload.projectKey.trim() : '';
  const extension = context?.extension as { project?: { key?: string } } | undefined;
  const fromContext =
    typeof extension?.project?.key === 'string' ? extension.project.key.trim() : '';
  return (fromPayload || fromContext || DEFAULT_PROJECT_KEY).toUpperCase();
}

function createEmptyMocRecord(
  issueKey: string,
  projectKey: string,
  actorAccountId: string,
  reporterAccountId?: string,
  summary?: string
): MocRecord {
  const now = new Date().toISOString();
  return {
    issueKey,
    projectKey,
    reporterAccountId,
    summary,
    equipmentTag: '',
    parentUnit: '',
    changeType: 'like_for_like',
    durationType: 'permanent',
    expiresAt: null,
    hazardTriggers: [],
    pinnedSops: [],
    checklist: [],
    signOffs: {},
    conflictAck: null,
    tier: 1,
    tierReasons: ['Awaiting initial intake submission.'],
    readinessScore: 0,
    blockers: ['MOC intake has not been saved yet.'],
    invalidated: false,
    invalidationReasons: [],
    createdAt: now,
    updatedAt: now,
    updatedBy: actorAccountId,
  };
}

/**
 * Checks whether the current user has ADMINISTER_PROJECTS permission before modifying
 * project-level role/unit/space settings.
 */
async function assertProjectAdmin(projectKey: string): Promise<void> {
  const res = await api
    .asUser()
    .requestJira(
      route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=ADMINISTER_PROJECTS`,
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
      }
    );

  if (!res.ok) {
    throw new Error(`Unable to verify project admin permissions (HTTP ${res.status}).`);
  }

  const data = (await res.json()) as {
    permissions?: { ADMINISTER_PROJECTS?: { havePermission?: boolean } };
  };

  if (!data.permissions?.ADMINISTER_PROJECTS?.havePermission) {
    throw new Error(
      `Permission denied: ADMINISTER_PROJECTS is required to update settings for project ${projectKey}.`
    );
  }
}

async function hydrateEvaluation(record: MocRecord, projectConfig: ProjectConfig) {
  let conflicts: SimopsConflict[] = [];
  let conflictLookupError: string | null = null;

  if (record.equipmentTag || record.parentUnit) {
    try {
      conflicts = await detectSimopsConflicts({
        projectConfig,
        equipmentTag: record.equipmentTag,
        parentUnit: record.parentUnit,
        excludeIssueKey: record.issueKey,
        mode: 'asUser',
      });
    } catch (err) {
      conflictLookupError = err instanceof Error ? err.message : String(err);
      console.error(`[moc-resolver] SIMOPS conflict lookup failed for ${record.issueKey}:`, err);
    }
  }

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
    reporterAccountId: record.reporterAccountId,
    invalidated: record.invalidated,
    invalidationReasons: record.invalidationReasons,
  });

  if (conflictLookupError) {
    evaluation.blockers.push(`SIMOPS conflict lookup failed (fail-closed): ${conflictLookupError}`);
    evaluation.readinessScore = Math.min(99, evaluation.readinessScore);
  }

  return { conflicts, evaluation, conflictLookupError };
}

function areArraysEqual(a: string[], b: string[]): boolean {
  const sortedA = Array.from(new Set(a)).sort();
  const sortedB = Array.from(new Set(b)).sort();
  if (sortedA.length !== sortedB.length) return false;
  return sortedA.every((val, idx) => val === sortedB[idx]);
}

function invalidateAllSignOffs(record: MocRecord, reason: string, nowIso: string): void {
  const nextSignOffs: MocRecord['signOffs'] = {};
  for (const [roleKey, signOff] of Object.entries(record.signOffs)) {
    if (!signOff) continue;
    nextSignOffs[roleKey as SignOffRole] = {
      ...signOff,
      status: 'INVALIDATED',
      invalidated: true,
      invalidatedAt: nowIso,
      invalidatedReason: reason,
    };
  }
  record.signOffs = nextSignOffs;
  record.invalidated = true;
  if (!record.invalidationReasons.includes(reason)) {
    record.invalidationReasons = [...record.invalidationReasons, reason];
  }
}

// ---------------------------------------------------------------------------
// 1. Intake endpoints: getIntake / saveIntake
// ---------------------------------------------------------------------------

resolver.define('getIntake', async ({ payload, context }) => {
  const callerAccountId = getCallerAccountId(context as Record<string, unknown>);
  const issueKey = getIssueKeyFromRequest(
    payload as { issueKey?: string },
    context as Record<string, unknown>
  );
  const projectKey = extractProjectKey(issueKey);
  const projectConfig = await loadProjectConfigWithBackfill(projectKey);

  let issueMeta: { summary?: string; status?: string; reporterAccountId?: string } = {};
  try {
    issueMeta = await fetchIssueMetadata(issueKey, 'asUser');
  } catch (err) {
    console.warn(`Could not fetch Jira metadata for ${issueKey}:`, err);
  }

  const stored = await loadMocRecordWithBackfill(issueKey);
  const record =
    stored ??
    createEmptyMocRecord(
      issueKey,
      projectKey,
      callerAccountId,
      issueMeta.reporterAccountId,
      issueMeta.summary
    );

  if (issueMeta.reporterAccountId && !record.reporterAccountId) {
    record.reporterAccountId = issueMeta.reporterAccountId;
  }
  if (issueMeta.summary) {
    record.summary = issueMeta.summary;
  }

  const { conflicts, evaluation, conflictLookupError } = await hydrateEvaluation(
    record,
    projectConfig
  );

  const hydratedRecord: MocRecord = {
    ...record,
    tier: evaluation.tier,
    tierReasons: evaluation.tierReasons,
    checklist: evaluation.checklist,
    readinessScore: evaluation.readinessScore,
    blockers: evaluation.blockers,
  };

  return {
    record: hydratedRecord,
    isNew: !stored,
    issueStatus: issueMeta.status ?? 'Unknown',
    requiredRoles: evaluation.requiredRoles,
    conflicts,
    conflictLookupError,
    isExpired: evaluation.isExpired,
    hasSopDrift: evaluation.hasSopDrift,
    hasUnackedConflicts: evaluation.hasUnackedConflicts,
    projectConfig,
    callerAccountId,
  };
});

interface SaveIntakePayload {
  issueKey?: string;
  equipmentTag: string;
  parentUnit?: string;
  changeType: ChangeType;
  durationType: DurationType;
  expiresAt?: string | null;
  hazardTriggers?: string[];
}

resolver.define<SaveIntakePayload>('saveIntake', async ({ payload, context }) => {
  const callerAccountId = getCallerAccountId(context as Record<string, unknown>);
  const issueKey = getIssueKeyFromRequest(payload, context as Record<string, unknown>);
  const projectKey = extractProjectKey(issueKey);
  const projectConfig = await loadProjectConfigWithBackfill(projectKey);

  const equipmentTag = normalizeEquipmentTag(payload?.equipmentTag ?? '');
  if (!equipmentTag) {
    throw new Error('A valid equipmentTag is required.');
  }

  const changeType = payload?.changeType;
  if (!changeType || !VALID_CHANGE_TYPES.has(changeType)) {
    throw new Error(`Invalid changeType: ${String(changeType)}`);
  }

  const durationType = payload?.durationType;
  if (!durationType || !VALID_DURATION_TYPES.has(durationType)) {
    throw new Error(`Invalid durationType: ${String(durationType)}`);
  }

  const parentUnit = resolveParentUnit(equipmentTag, projectConfig.tagToUnitMap, payload?.parentUnit);
  if (!parentUnit) {
    throw new Error(
      `No parentUnit mapped for equipment tag "${equipmentTag}". Select a unit or configure tagToUnitMap in Project Settings.`
    );
  }

  const expiresAt =
    isTemporaryChange(changeType, durationType) && payload?.expiresAt
      ? payload.expiresAt.trim()
      : null;

  if (expiresAt && Number.isNaN(Date.parse(expiresAt))) {
    throw new Error(`Invalid expiresAt timestamp: "${expiresAt}".`);
  }

  const hazardTriggers = Array.from(
    new Set((payload?.hazardTriggers ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean))
  );

  const issueMeta = await fetchIssueSnapshot(issueKey, 'asUser');
  const existing = await loadMocRecordWithBackfill(issueKey);
  const now = new Date().toISOString();

  const record: MocRecord = existing
    ? { ...existing }
    : createEmptyMocRecord(
        issueKey,
        projectKey,
        callerAccountId,
        issueMeta.reporterAccountId,
        issueMeta.summary
      );

  const previousTier = record.tier;
  const scopeChanged = Boolean(
    existing &&
      (existing.equipmentTag !== equipmentTag ||
        existing.parentUnit !== parentUnit ||
        existing.changeType !== changeType ||
        existing.durationType !== durationType ||
        (existing.expiresAt ?? null) !== expiresAt ||
        !areArraysEqual(existing.hazardTriggers, hazardTriggers))
  );

  record.reporterAccountId = issueMeta.reporterAccountId ?? record.reporterAccountId;
  record.summary = issueMeta.summary || record.summary;
  record.summaryHash = issueMeta.summaryHash;
  record.descriptionHash = issueMeta.descriptionHash;
  record.linkedIssueKeys = issueMeta.linkedIssueKeys;
  record.equipmentTag = equipmentTag;
  record.parentUnit = parentUnit;
  record.changeType = changeType;
  record.durationType = durationType;
  record.expiresAt = expiresAt;
  record.hazardTriggers = hazardTriggers;
  record.updatedAt = now;
  record.updatedBy = callerAccountId;

  const hasExistingSignOffs = Object.values(record.signOffs).some(
    (s) => s && s.status !== 'INVALIDATED' && !s.invalidated
  );
  if (scopeChanged && hasExistingSignOffs) {
    invalidateAllSignOffs(record, 'MOC intake scope was modified after sign-off.', now);
  }

  const { conflicts, evaluation } = await hydrateEvaluation(record, projectConfig);
  record.tier = evaluation.tier;
  record.tierReasons = evaluation.tierReasons;
  record.checklist = evaluation.checklist;
  record.readinessScore = evaluation.readinessScore;
  record.blockers = evaluation.blockers;

  await persistMocRecord(record);

  await appendAuditEvent({
    issueKey,
    eventType: existing ? 'INTAKE_UPDATED' : 'INTAKE_CREATED',
    actorAccountId: callerAccountId,
    summary: existing
      ? `Updated MOC intake for ${equipmentTag} (${parentUnit}) — Tier ${record.tier}, readiness ${record.readinessScore}%.`
      : `Created MOC intake for ${equipmentTag} (${parentUnit}) — Tier ${record.tier}, readiness ${record.readinessScore}%.`,
    metadata: {
      equipmentTag,
      parentUnit,
      changeType,
      durationType,
      expiresAt,
      hazardTriggers,
      tier: record.tier,
      scopeChanged,
      conflictCount: conflicts.length,
    },
  });

  if (existing && record.tier > previousTier) {
    await appendAuditEvent({
      issueKey,
      eventType: 'TIER_ESCALATED',
      actorAccountId: callerAccountId,
      summary: `Risk tier escalated from Tier ${previousTier} to Tier ${record.tier}.`,
      metadata: { previousTier, nextTier: record.tier, tierReasons: record.tierReasons },
    });
  }

  return {
    record,
    requiredRoles: evaluation.requiredRoles,
    conflicts,
    isExpired: evaluation.isExpired,
    hasSopDrift: evaluation.hasSopDrift,
    hasUnackedConflicts: evaluation.hasUnackedConflicts,
  };
});

// ---------------------------------------------------------------------------
// 2. Confluence SOP scan & pin endpoints
// ---------------------------------------------------------------------------

interface ScanSopsPayload {
  issueKey?: string;
  equipmentTag?: string;
  spaceKey?: string;
  autoPin?: boolean;
}

resolver.define<ScanSopsPayload>('scanSops', async ({ payload, context }) => {
  const callerAccountId = getCallerAccountId(context as Record<string, unknown>);
  const issueKey = getIssueKeyFromRequest(payload, context as Record<string, unknown>);
  const projectKey = extractProjectKey(issueKey);
  const projectConfig = await loadProjectConfigWithBackfill(projectKey);
  const record = await loadMocRecordWithBackfill(issueKey);

  const rawTag = payload?.equipmentTag || record?.equipmentTag || '';
  const targetSpaceKey = (payload?.spaceKey || projectConfig.confluenceSpaceKey).trim().toUpperCase();

  const searchResult = await searchEquipmentSops(rawTag, targetSpaceKey, 'asUser');

  // If the record already has pinned SOPs, check them for live version drift too.
  let driftInfo: Array<{
    pageId: string;
    title: string;
    pinnedVersion: number;
    latestVersion: number;
  }> = [];

  if (record) {
    const now = new Date().toISOString();
    let nextPinned = record.pinnedSops;

    if (payload?.autoPin && searchResult.pages.length > 0) {
      nextPinned = searchResult.pages.map((p) => ({
        ...p,
        pinnedAt: now,
        drifted: false,
        latestVersion: p.version,
      }));
      record.invalidationReasons = record.invalidationReasons.filter(
        (r) => !r.toLowerCase().includes('sop')
      );
      if (
        record.invalidationReasons.length === 0 &&
        !Object.values(record.signOffs).some((s) => s?.status === 'INVALIDATED' || s?.invalidated)
      ) {
        record.invalidated = false;
      }
    } else if (record.pinnedSops.length > 0) {
      const driftCheck = await checkPinnedSopDrift(record.pinnedSops, 'asUser');
      nextPinned = driftCheck.updatedSops;
      driftInfo = driftCheck.driftedSops;
      if (driftInfo.length > 0) {
        invalidateAllSignOffs(
          record,
          driftInfo
            .map((d) => `SOP ${d.title} updated (v${d.pinnedVersion} -> v${d.latestVersion})`)
            .join('; '),
          now
        );
      }
    }

    record.pinnedSops = nextPinned;
    record.updatedAt = now;
    record.updatedBy = callerAccountId;

    const { evaluation } = await hydrateEvaluation(record, projectConfig);
    record.tier = evaluation.tier;
    record.tierReasons = evaluation.tierReasons;
    record.checklist = evaluation.checklist;
    record.readinessScore = evaluation.readinessScore;
    record.blockers = evaluation.blockers;

    await persistMocRecord(record);

    await appendAuditEvent({
      issueKey,
      eventType: payload?.autoPin ? 'SOP_PINNED' : 'SOP_SCANNED',
      actorAccountId: callerAccountId,
      summary: `Scanned Confluence space ${searchResult.spaceKey} for ${searchResult.normalizedTag}: found ${searchResult.pages.length} SOP page(s)${driftInfo.length > 0 ? `, ${driftInfo.length} drifted` : ''}.`,
      metadata: {
        normalizedTag: searchResult.normalizedTag,
        spaceKey: searchResult.spaceKey,
        matchCount: searchResult.pages.length,
        autoPinned: Boolean(payload?.autoPin),
        driftedSops: driftInfo,
      },
    });
  }

  return {
    ...searchResult,
    driftedSops: driftInfo,
    record,
  };
});

interface PinSopsPayload {
  issueKey?: string;
  sops: SopPage[];
}

resolver.define<PinSopsPayload>('pinSops', async ({ payload, context }) => {
  const callerAccountId = getCallerAccountId(context as Record<string, unknown>);
  const issueKey = getIssueKeyFromRequest(payload, context as Record<string, unknown>);
  const projectKey = extractProjectKey(issueKey);
  const projectConfig = await loadProjectConfigWithBackfill(projectKey);
  const record = await loadMocRecordWithBackfill(issueKey);

  if (!record) {
    throw new Error(`No MOC intake record exists yet for ${issueKey}. Save intake first.`);
  }

  const now = new Date().toISOString();
  const pinnedSops: PinnedSop[] = (payload?.sops ?? []).map((sop) => ({
    pageId: String(sop.pageId),
    title: sop.title,
    version: Number(sop.version),
    spaceKey: sop.spaceKey,
    webUrl: sop.webUrl,
    lastUpdated: sop.lastUpdated,
    pinnedAt: now,
    drifted: false,
    latestVersion: Number(sop.version),
  }));

  record.pinnedSops = pinnedSops;
  record.updatedAt = now;
  record.updatedBy = callerAccountId;

  // Clear SOP-drift invalidation notes once user explicitly re-pins current SOP versions.
  // Sign-offs remain invalidated so reviewers re-confirm the updated SOPs.
  record.invalidationReasons = record.invalidationReasons.filter(
    (r) => !r.toLowerCase().includes('sop')
  );
  if (
    record.invalidationReasons.length === 0 &&
    !Object.values(record.signOffs).some((s) => s?.status === 'INVALIDATED' || s?.invalidated)
  ) {
    record.invalidated = false;
  }

  const { conflicts, evaluation } = await hydrateEvaluation(record, projectConfig);
  record.tier = evaluation.tier;
  record.tierReasons = evaluation.tierReasons;
  record.checklist = evaluation.checklist;
  record.readinessScore = evaluation.readinessScore;
  record.blockers = evaluation.blockers;

  await persistMocRecord(record);

  await appendAuditEvent({
    issueKey,
    eventType: 'SOP_PINNED',
    actorAccountId: callerAccountId,
    summary: `Pinned ${pinnedSops.length} Confluence SOP(s): ${pinnedSops.map((s) => `${s.title} v${s.version}`).join(', ') || 'none'}.`,
    metadata: {
      pinned: pinnedSops.map((s) => ({ pageId: s.pageId, title: s.title, version: s.version })),
    },
  });

  return { record, conflicts, requiredRoles: evaluation.requiredRoles };
});

// ---------------------------------------------------------------------------
// 3. Checklist toggle endpoint
// ---------------------------------------------------------------------------

interface ToggleChecklistPayload {
  issueKey?: string;
  itemId: string;
  completed: boolean;
}

resolver.define<ToggleChecklistPayload>('toggleChecklistItem', async ({ payload, context }) => {
  const callerAccountId = getCallerAccountId(context as Record<string, unknown>);
  const issueKey = getIssueKeyFromRequest(payload, context as Record<string, unknown>);
  const projectKey = extractProjectKey(issueKey);
  const projectConfig = await loadProjectConfigWithBackfill(projectKey);
  const record = await loadMocRecordWithBackfill(issueKey);

  if (!record) {
    throw new Error(`No MOC intake record exists yet for ${issueKey}.`);
  }

  const targetId = payload?.itemId?.trim();
  if (!targetId) {
    throw new Error('itemId is required.');
  }

  const { conflicts, evaluation: preEval } = await hydrateEvaluation(record, projectConfig);
  const item = preEval.checklist.find((c) => c.id === targetId);
  if (!item) {
    throw new Error(`Checklist item "${targetId}" does not apply to ${issueKey}.`);
  }

  const now = new Date().toISOString();
  const nextCompleted = Boolean(payload.completed);
  item.completed = nextCompleted;
  item.completedBy = nextCompleted ? callerAccountId : undefined;
  item.completedAt = nextCompleted ? now : undefined;

  record.checklist = preEval.checklist;
  record.updatedAt = now;
  record.updatedBy = callerAccountId;

  const finalEval = evaluateReadiness({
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
    reporterAccountId: record.reporterAccountId,
    invalidated: record.invalidated,
    invalidationReasons: record.invalidationReasons,
  });

  record.tier = finalEval.tier;
  record.tierReasons = finalEval.tierReasons;
  record.checklist = finalEval.checklist;
  record.readinessScore = finalEval.readinessScore;
  record.blockers = finalEval.blockers;

  await persistMocRecord(record);

  await appendAuditEvent({
    issueKey,
    eventType: 'CHECKLIST_TOGGLED',
    actorAccountId: callerAccountId,
    summary: `Marked checklist item "${item.label}" as ${nextCompleted ? 'complete' : 'incomplete'}.`,
    metadata: { itemId: item.id, completed: nextCompleted },
  });

  return { record, conflicts, requiredRoles: finalEval.requiredRoles };
});

// ---------------------------------------------------------------------------
// 4. SIMOPS conflict acknowledgement endpoint
// ---------------------------------------------------------------------------

interface AcknowledgeConflictPayload {
  issueKey?: string;
  note?: string;
}

resolver.define<AcknowledgeConflictPayload>('acknowledgeConflict', async ({ payload, context }) => {
  const callerAccountId = getCallerAccountId(context as Record<string, unknown>);
  const issueKey = getIssueKeyFromRequest(payload, context as Record<string, unknown>);
  const projectKey = extractProjectKey(issueKey);
  const projectConfig = await loadProjectConfigWithBackfill(projectKey);
  const record = await loadMocRecordWithBackfill(issueKey);

  if (!record) {
    throw new Error(`No MOC intake record exists yet for ${issueKey}.`);
  }

  const conflicts = await detectSimopsConflicts({
    projectConfig,
    equipmentTag: record.equipmentTag,
    parentUnit: record.parentUnit,
    excludeIssueKey: record.issueKey,
    mode: 'asUser',
  });

  const conflictKeys = conflicts.map((c) => c.issueKey).sort();
  const now = new Date().toISOString();

  record.conflictAck = {
    acknowledged: true,
    acknowledgedBy: callerAccountId,
    acknowledgedAt: now,
    note: payload?.note?.trim() || undefined,
    conflictKeys,
  };
  record.updatedAt = now;
  record.updatedBy = callerAccountId;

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
    reporterAccountId: record.reporterAccountId,
    invalidated: record.invalidated,
    invalidationReasons: record.invalidationReasons,
  });

  record.tier = evaluation.tier;
  record.tierReasons = evaluation.tierReasons;
  record.checklist = evaluation.checklist;
  record.readinessScore = evaluation.readinessScore;
  record.blockers = evaluation.blockers;

  await persistMocRecord(record);

  await appendAuditEvent({
    issueKey,
    eventType: 'CONFLICT_ACKNOWLEDGED',
    actorAccountId: callerAccountId,
    summary: `Acknowledged ${conflictKeys.length} active SIMOPS conflict(s): ${conflictKeys.join(', ') || 'none'}.`,
    metadata: { conflictKeys, note: payload?.note?.trim() || '' },
  });

  return { record, conflicts, requiredRoles: evaluation.requiredRoles };
});

// ---------------------------------------------------------------------------
// 5. Role sign-off endpoint with strict server-side separation of duties
// ---------------------------------------------------------------------------

interface SignOffRolePayload {
  issueKey?: string;
  role: SignOffRole;
  note?: string;
}

resolver.define<SignOffRolePayload>('signOffRole', async ({ payload, context }) => {
  const callerAccountId = getCallerAccountId(context as Record<string, unknown>);
  const issueKey = getIssueKeyFromRequest(payload, context as Record<string, unknown>);
  const projectKey = extractProjectKey(issueKey);
  const projectConfig = await loadProjectConfigWithBackfill(projectKey);
  const record = await loadMocRecordWithBackfill(issueKey);

  if (!record) {
    throw new Error(`No MOC intake record exists yet for ${issueKey}.`);
  }

  const role = payload?.role;
  if (!role || !VALID_ROLES.has(role)) {
    throw new Error(`Invalid sign-off role: ${String(role)}`);
  }

  // Fetch authoritative reporter + material fingerprint from Jira so callers cannot spoof SoD
  // and post-approval edits can be detected accurately by the Jira update trigger.
  const issueMeta = await fetchIssueSnapshot(issueKey, 'asUser');
  const reporterAccountId = issueMeta.reporterAccountId ?? record.reporterAccountId;
  record.reporterAccountId = reporterAccountId;
  record.summary = issueMeta.summary || record.summary;
  record.summaryHash = issueMeta.summaryHash;
  record.descriptionHash = issueMeta.descriptionHash;
  record.linkedIssueKeys = issueMeta.linkedIssueKeys;

  // Enforce configured role membership when the project admin has mapped eligible accountIds.
  const allowedAccountIds = projectConfig.roles[role];
  if (allowedAccountIds.length > 0 && !allowedAccountIds.includes(callerAccountId)) {
    throw new Error(
      `Authorization failed: your account is not assigned to the ${ROLE_LABELS[role]} (${role}) role in project ${projectKey} settings.`
    );
  }

  // Separation of duties #1: issue reporter CANNOT sign off as EHS.
  if (role === 'ehs' && reporterAccountId && callerAccountId === reporterAccountId) {
    throw new Error(
      'Separation of duties violation: the issue reporter cannot sign off as EHS Safety Officer.'
    );
  }

  // Re-evaluate live conflicts & tier before enforcing Tier 3 dual-role rule.
  const { conflicts, evaluation: currentEval } = await hydrateEvaluation(record, projectConfig);

  if (currentEval.isExpired) {
    throw new Error(
      `Cannot sign off: temporary change window expired on ${record.expiresAt}. Extend the window and re-review.`
    );
  }

  if (currentEval.hasSopDrift) {
    throw new Error(
      'Cannot sign off: one or more pinned Confluence SOPs have version drift. Re-pin current SOP versions first.'
    );
  }

  // Separation of duties #2: on Tier 3, one accountId CANNOT fill two required roles.
  if (currentEval.tier === 3) {
    for (const otherRole of currentEval.requiredRoles) {
      if (otherRole === role) continue;
      const otherSignOff = record.signOffs[otherRole];
      if (
        otherSignOff &&
        otherSignOff.status !== 'INVALIDATED' &&
        !otherSignOff.invalidated &&
        otherSignOff.accountId === callerAccountId
      ) {
        throw new Error(
          `Separation of duties violation: on Tier 3 changes, one accountId cannot fill both ${ROLE_LABELS[otherRole]} (${otherRole}) and ${ROLE_LABELS[role]} (${role}).`
        );
      }
    }
  }

  const now = new Date().toISOString();
  record.signOffs = {
    ...record.signOffs,
    [role]: {
      role,
      accountId: callerAccountId,
      signedAt: now,
      status: 'APPROVED',
      note: payload?.note?.trim() || undefined,
      invalidated: false,
    },
  };
  record.updatedAt = now;
  record.updatedBy = callerAccountId;

  // Clear record-level invalidation once all required roles have fresh valid sign-offs
  // and no SOP drift remains.
  const allRequiredFresh = currentEval.requiredRoles.every((r) => {
    const s = record.signOffs[r];
    return Boolean(s && s.accountId && s.status !== 'INVALIDATED' && !s.invalidated);
  });
  if (allRequiredFresh && !currentEval.hasSopDrift) {
    record.invalidated = false;
    record.invalidationReasons = [];
  }

  const finalEval = evaluateReadiness({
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
    reporterAccountId: record.reporterAccountId,
    invalidated: record.invalidated,
    invalidationReasons: record.invalidationReasons,
  });

  record.tier = finalEval.tier;
  record.tierReasons = finalEval.tierReasons;
  record.checklist = finalEval.checklist;
  record.readinessScore = finalEval.readinessScore;
  record.blockers = finalEval.blockers;

  await persistMocRecord(record);

  await appendAuditEvent({
    issueKey,
    eventType: 'ROLE_SIGNED_OFF',
    actorAccountId: callerAccountId,
    summary: `Signed off as ${ROLE_LABELS[role]} (${role}) for Tier ${record.tier} MOC.`,
    metadata: {
      role,
      tier: record.tier,
      readinessScore: record.readinessScore,
      note: payload?.note?.trim() || '',
    },
  });

  return { record, conflicts, requiredRoles: finalEval.requiredRoles };
});

// ---------------------------------------------------------------------------
// 6. Project-level registry, conflict board, and invalidated queue endpoints
// ---------------------------------------------------------------------------

resolver.define('getPlantRegistry', async ({ payload, context }) => {
  const projectKey = getProjectKeyFromRequest(
    payload as { projectKey?: string },
    context as Record<string, unknown>
  );
  const projectConfig = await loadProjectConfigWithBackfill(projectKey);
  const { openIssues, recordsByKey } = await loadProjectRecordsWithBackfill(projectKey);

  const nowMs = Date.now();
  const rows = openIssues.map((issue) => {
    const rec = recordsByKey.get(issue.issueKey);
    if (!rec) {
      return {
        issueKey: issue.issueKey,
        summary: issue.summary,
        status: issue.status,
        hasIntake: false,
        equipmentTag: '',
        parentUnit: '',
        tier: 1,
        durationType: 'permanent',
        expiresAt: null,
        readinessScore: 0,
        blockerCount: 1,
        blockers: ['MOC intake has not been completed yet.'],
        conflictCount: 0,
        invalidated: false,
        isExpired: false,
        hasSopDrift: false,
      };
    }

    const conflicts = findOverlapsFromSnapshot({
      equipmentTag: rec.equipmentTag,
      parentUnit: rec.parentUnit,
      excludeIssueKey: rec.issueKey,
      openIssues,
      recordsByKey,
      tagToUnitMap: projectConfig.tagToUnitMap,
    });

    const evalResult = evaluateReadiness({
      equipmentTag: rec.equipmentTag,
      parentUnit: rec.parentUnit,
      changeType: rec.changeType,
      durationType: rec.durationType,
      expiresAt: rec.expiresAt,
      hazardTriggers: rec.hazardTriggers,
      pinnedSops: rec.pinnedSops,
      checklist: rec.checklist,
      signOffs: rec.signOffs,
      conflictAck: rec.conflictAck,
      conflicts,
      reporterAccountId: rec.reporterAccountId ?? issue.reporterAccountId,
      invalidated: rec.invalidated,
      invalidationReasons: rec.invalidationReasons,
    });

    return {
      issueKey: issue.issueKey,
      summary: issue.summary || rec.summary || '',
      status: issue.status,
      hasIntake: true,
      equipmentTag: rec.equipmentTag,
      parentUnit: resolveParentUnit(rec.equipmentTag, projectConfig.tagToUnitMap, rec.parentUnit),
      tier: evalResult.tier,
      durationType: rec.durationType,
      expiresAt: rec.expiresAt,
      readinessScore: evalResult.readinessScore,
      blockerCount: evalResult.blockers.length,
      blockers: evalResult.blockers,
      conflictCount: conflicts.length,
      invalidated: rec.invalidated,
      isExpired: isTemporaryWindowExpired(rec.changeType, rec.durationType, rec.expiresAt, nowMs),
      hasSopDrift: evalResult.hasSopDrift,
    };
  });

  return {
    projectKey,
    totalActive: rows.length,
    tier3Count: rows.filter((r) => r.tier === 3).length,
    conflictingCount: rows.filter((r) => r.conflictCount > 0).length,
    invalidatedCount: rows.filter((r) => r.invalidated || r.isExpired || r.hasSopDrift).length,
    rows,
  };
});

resolver.define('getConflictBoard', async ({ payload, context }) => {
  const projectKey = getProjectKeyFromRequest(
    payload as { projectKey?: string },
    context as Record<string, unknown>
  );
  const projectConfig = await loadProjectConfigWithBackfill(projectKey);
  await loadProjectRecordsWithBackfill(projectKey);
  return buildUnitConflictBoard(projectConfig, 'asUser');
});

resolver.define('getInvalidatedQueue', async ({ payload, context }) => {
  const projectKey = getProjectKeyFromRequest(
    payload as { projectKey?: string },
    context as Record<string, unknown>
  );
  const { records } = await loadProjectRecordsWithBackfill(projectKey);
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
      const drifted = rec.pinnedSops.filter((s) => s.drifted);
      if (drifted.length > 0) {
        reasons.push(
          `Drifted SOP(s): ${drifted.map((s) => `${s.title} (v${s.version} -> v${s.latestVersion ?? '?'})`).join(', ')}.`
        );
      }
      const invalidatedRoles = Object.values(rec.signOffs)
        .filter((s) => s?.status === 'INVALIDATED' || s?.invalidated)
        .map((s) => s!.role);

      const flagged = rec.invalidated || expired || drifted.length > 0 || invalidatedRoles.length > 0;
      if (!flagged) {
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
        driftedSops: drifted,
        invalidatedRoles,
        reasons: Array.from(new Set(reasons)),
        updatedAt: rec.updatedAt,
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return {
    projectKey,
    count: items.length,
    items,
  };
});

// ---------------------------------------------------------------------------
// 7. Project settings endpoints
// ---------------------------------------------------------------------------

resolver.define('getProjectSettings', async ({ payload, context }) => {
  const projectKey = getProjectKeyFromRequest(
    payload as { projectKey?: string },
    context as Record<string, unknown>
  );
  return loadProjectConfigWithBackfill(projectKey);
});

interface SaveProjectSettingsPayload {
  projectKey?: string;
  tagToUnitMap?: Record<string, string>;
  roles?: {
    process?: string[];
    ops?: string[];
    ehs?: string[];
  };
  confluenceSpaceKey?: string;
}

resolver.define<SaveProjectSettingsPayload>(
  'saveProjectSettings',
  async ({ payload, context }) => {
    const callerAccountId = getCallerAccountId(context as Record<string, unknown>);
    const projectKey = getProjectKeyFromRequest(payload, context as Record<string, unknown>);

    await assertProjectAdmin(projectKey);

    const saved = await saveProjectConfig(
      {
        projectKey,
        tagToUnitMap: payload?.tagToUnitMap,
        roles: payload?.roles
          ? {
              process: payload.roles.process ?? [],
              ops: payload.roles.ops ?? [],
              ehs: payload.roles.ehs ?? [],
            }
          : undefined,
        confluenceSpaceKey: payload?.confluenceSpaceKey,
      },
      callerAccountId
    );

    try {
      await setProjectConfigProperty(saved, 'asUser');
    } catch (err) {
      console.error(
        `[moc-resolver] Failed mirroring ${projectKey}/${PROJECT_CONFIG_PROPERTY_KEY} to Jira project property:`,
        err
      );
      throw err;
    }

    await appendAuditEvent({
      issueKey: `${projectKey}-SETTINGS`,
      eventType: 'SETTINGS_UPDATED',
      actorAccountId: callerAccountId,
      summary: `Updated project settings for ${projectKey} (space ${saved.confluenceSpaceKey}, ${Object.keys(saved.tagToUnitMap).length} tag mappings).`,
      metadata: {
        confluenceSpaceKey: saved.confluenceSpaceKey,
        tagCount: Object.keys(saved.tagToUnitMap).length,
        roleCounts: {
          process: saved.roles.process.length,
          ops: saved.roles.ops.length,
          ehs: saved.roles.ehs.length,
        },
      },
    });

    return saved;
  }
);

// ---------------------------------------------------------------------------
// 8. Append-only audit timeline endpoint
// ---------------------------------------------------------------------------

resolver.define('getAuditTimeline', async ({ payload, context }) => {
  const issueKey = getIssueKeyFromRequest(
    payload as { issueKey?: string },
    context as Record<string, unknown>
  );
  const limit =
    typeof (payload as { limit?: number })?.limit === 'number'
      ? Math.min(200, Math.max(1, (payload as { limit: number }).limit))
      : 100;
  const events = await getAuditTimeline(issueKey, limit);
  return { issueKey, count: events.length, events };
});

export const handler = resolver.getDefinitions();
