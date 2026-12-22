// Forge product event triggers for continuous compliance monitoring:
// 1. avi:confluence:updated:page -> detects SOP version drift, marks signOffs INVALIDATED
//    with reason "SOP <title> updated (vX -> vY)", logs audit entry, and re-locks readiness/blockers.
// 2. avi:jira:updated:issue      -> detects post-approval edits to material fields
//    (summary/description hashes, linked issues, and scope/material changelog items),
//    invalidates prior sign-offs with an audit log diff, and re-evaluates tier/blockers.

import { getPageVersion } from '../lib/confluence';
import {
  computeMaterialHash,
  detectSimopsConflicts,
  extractLinkedIssueKeys,
  fetchIssueSnapshot,
} from '../lib/conflicts';
import {
  getMocRecordProperty,
  getProjectConfigProperty,
  listMocRecordProperties,
  MOC_RECORD_PROPERTY_KEY,
  PROJECT_CONFIG_PROPERTY_KEY,
  setMocRecordProperty,
} from '../lib/entityProperties';
import { evaluateReadiness } from '../lib/riskEngine';
import {
  appendAuditEvent,
  buildDefaultProjectConfig,
  extractProjectKey,
  getMocRecord,
  getStoredProjectConfig,
  saveMocRecord,
} from '../lib/storage';
import { MocRecord, ProjectConfig, SignOffRole, SimopsConflict } from '../lib/types';

interface ConfluenceUpdatedEvent {
  eventType?: string;
  atlassianId?: string;
  selfGenerated?: boolean;
  content?: {
    id?: string;
    title?: string;
    version?: { number?: number };
    space?: { key?: string };
  };
}

interface JiraChangelogItem {
  field?: string;
  fieldtype?: string;
  from?: string | null;
  fromString?: string | null;
  to?: string | null;
  toString?: string | null;
}

interface JiraUpdatedEvent {
  eventType?: string;
  atlassianId?: string;
  selfGenerated?: boolean;
  issue?: {
    key?: string;
    fields?: {
      summary?: string;
      description?: unknown;
      issuelinks?: unknown;
      project?: { key?: string };
      reporter?: { accountId?: string };
    };
  };
  changelog?: {
    items?: JiraChangelogItem[];
  };
}

// Jira changelog field names treated as material post-approval changes.
const MATERIAL_FIELD_PATTERNS = [
  'summary',
  'description',
  'link',
  'issuelink',
  'issuelinks',
  'priority',
  'duedate',
  'labels',
  'components',
  'equipment',
  'unit',
  'hazard',
  'expir',
  'scope',
  'bypass',
];

function isMaterialChangelogField(fieldName: string): boolean {
  const lower = fieldName.trim().toLowerCase();
  return MATERIAL_FIELD_PATTERNS.some((pattern) => lower.includes(pattern));
}

function isSignOffActive(signOff: MocRecord['signOffs'][SignOffRole]): boolean {
  return Boolean(signOff && signOff.accountId && signOff.status !== 'INVALIDATED' && !signOff.invalidated);
}

function markSignOffsInvalidated(record: MocRecord, reason: string, nowIso: string): SignOffRole[] {
  const invalidatedRoles: SignOffRole[] = [];
  const nextSignOffs: MocRecord['signOffs'] = {};

  for (const [role, signOff] of Object.entries(record.signOffs)) {
    if (!signOff) continue;
    const typedRole = role as SignOffRole;
    if (isSignOffActive(signOff)) {
      invalidatedRoles.push(typedRole);
    }
    nextSignOffs[typedRole] = {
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

  return invalidatedRoles;
}

async function loadProjectConfigForTrigger(projectKey: string): Promise<ProjectConfig> {
  let config: ProjectConfig | null = null;
  try {
    config = await getProjectConfigProperty(projectKey, 'asApp');
  } catch (err) {
    console.error(
      `[moc-trigger] Failed reading project property ${projectKey}/${PROJECT_CONFIG_PROPERTY_KEY}:`,
      err
    );
  }
  if (config) {
    return config;
  }
  return (await getStoredProjectConfig(projectKey)) ?? buildDefaultProjectConfig(projectKey);
}

async function persistRecordFromTrigger(record: MocRecord): Promise<void> {
  try {
    await setMocRecordProperty(record, 'asApp');
  } catch (err) {
    console.error(
      `[moc-trigger] Failed mirroring ${record.issueKey}/${MOC_RECORD_PROPERTY_KEY} via asApp:`,
      err
    );
    throw err;
  }
  try {
    await saveMocRecord(record);
  } catch (err) {
    console.error(`[moc-trigger] Best-effort KVS write failed for ${record.issueKey}:`, err);
  }
}

async function recomputeRecordReadiness(record: MocRecord): Promise<SimopsConflict[]> {
  let conflicts: SimopsConflict[] = [];
  let conflictLookupError: string | null = null;

  try {
    const projectConfig = await loadProjectConfigForTrigger(record.projectKey);
    conflicts = await detectSimopsConflicts({
      projectConfig,
      equipmentTag: record.equipmentTag,
      parentUnit: record.parentUnit,
      excludeIssueKey: record.issueKey,
      mode: 'asApp',
    });
  } catch (err) {
    conflictLookupError = err instanceof Error ? err.message : String(err);
    console.error(`[moc-trigger] SIMOPS conflict lookup failed for ${record.issueKey}:`, err);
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

  record.tier = evaluation.tier;
  record.tierReasons = evaluation.tierReasons;
  record.checklist = evaluation.checklist;
  record.readinessScore = evaluation.readinessScore;
  record.blockers = evaluation.blockers;

  return conflicts;
}

export async function onConfluencePageUpdated(event: ConfluenceUpdatedEvent): Promise<void> {
  if (event.selfGenerated) {
    return;
  }

  const pageId = event.content?.id ? String(event.content.id) : '';
  if (!pageId) {
    return;
  }

  // Resolve authoritative version number from Confluence v2 API (event payload can omit version).
  let latestVersion = event.content?.version?.number;
  let latestTitle = event.content?.title ?? `Page ${pageId}`;
  let lastUpdated = new Date().toISOString();

  try {
    const livePage = await getPageVersion(pageId, event.content?.space?.key ?? 'SAFETY', 'asApp');
    latestVersion = livePage.version;
    latestTitle = livePage.title || latestTitle;
    lastUpdated = livePage.lastUpdated || lastUpdated;
  } catch (err) {
    console.warn(`Could not fetch Confluence v2 metadata for updated page ${pageId}:`, err);
    if (typeof latestVersion !== 'number') {
      return;
    }
  }

  // Discover MOC records via Jira entity properties (KVS is isolated in Confluence context).
  const { records: allRecords } = await listMocRecordProperties({
    openOnly: false,
    mode: 'asApp',
  });
  const now = new Date().toISOString();
  const actor = event.atlassianId || 'system:confluence-trigger';

  for (const record of allRecords) {
    const matchingSop = record.pinnedSops.find((s) => String(s.pageId) === pageId);
    if (!matchingSop) {
      continue;
    }

    if (latestVersion <= matchingSop.version) {
      continue;
    }

    const reason = `SOP ${latestTitle} updated (v${matchingSop.version} -> v${latestVersion})`;
    record.pinnedSops = record.pinnedSops.map((sop) =>
      String(sop.pageId) === pageId
        ? {
            ...sop,
            title: latestTitle,
            lastUpdated,
            drifted: true,
            latestVersion,
            driftDetectedAt: now,
          }
        : sop
    );

    const invalidatedRoles = markSignOffsInvalidated(record, reason, now);
    record.updatedAt = now;
    record.updatedBy = actor;

    // Recompute readiness & blockers even if conflict lookup fails so workflow gate re-locks immediately.
    await recomputeRecordReadiness(record);
    await persistRecordFromTrigger(record);

    await appendAuditEvent({
      issueKey: record.issueKey,
      eventType: 'SOP_DRIFT_DETECTED',
      actorAccountId: actor,
      summary: reason,
      metadata: {
        pageId,
        title: latestTitle,
        pinnedVersion: matchingSop.version,
        latestVersion,
        invalidatedRoles,
        readinessScore: record.readinessScore,
        blockerCount: record.blockers.length,
      },
    });
  }
}

export async function onJiraIssueUpdated(event: JiraUpdatedEvent): Promise<void> {
  if (event.selfGenerated) {
    return;
  }

  const issueKey = event.issue?.key?.trim().toUpperCase();
  if (!issueKey) {
    return;
  }

  let record: MocRecord | null = null;
  try {
    record = await getMocRecordProperty(issueKey, 'asApp');
  } catch (err) {
    console.error(
      `[moc-trigger] Failed reading issue property ${issueKey}/${MOC_RECORD_PROPERTY_KEY}; falling back to KVS:`,
      err
    );
  }
  if (!record) {
    record = await getMocRecord(issueKey);
    if (record) {
      console.info(`[moc-trigger] Loaded ${issueKey} from KVS fallback (entity property missing).`);
    }
  }
  if (!record) {
    return;
  }

  const projectKey =
    event.issue?.fields?.project?.key?.trim().toUpperCase() || extractProjectKey(issueKey);
  record.projectKey = projectKey;

  const actor = event.atlassianId || 'system:jira-trigger';
  const now = new Date().toISOString();
  const previousTier = record.tier;
  const previousScore = record.readinessScore;

  // Fetch authoritative live snapshot (summary/description SHA-256 hashes + linked issues).
  let currentSummary = event.issue?.fields?.summary ?? record.summary ?? '';
  let currentSummaryHash = computeMaterialHash(currentSummary);
  let currentDescriptionHash =
    event.issue?.fields?.description !== undefined
      ? computeMaterialHash(event.issue.fields.description)
      : undefined;
  let currentLinkedKeys =
    event.issue?.fields?.issuelinks !== undefined
      ? extractLinkedIssueKeys(event.issue.fields.issuelinks)
      : undefined;

  try {
    const snapshot = await fetchIssueSnapshot(issueKey, 'asApp');
    currentSummary = snapshot.summary;
    currentSummaryHash = snapshot.summaryHash;
    currentDescriptionHash = snapshot.descriptionHash;
    currentLinkedKeys = snapshot.linkedIssueKeys;
    if (snapshot.reporterAccountId) {
      record.reporterAccountId = snapshot.reporterAccountId;
    }
  } catch (err) {
    console.warn(`Could not fetch Jira material snapshot for ${issueKey}:`, err);
    if (event.issue?.fields?.reporter?.accountId) {
      record.reporterAccountId = event.issue.fields.reporter.accountId;
    }
  }

  // Build structured diff from both changelog items and stored material fingerprints.
  const changelogItems = event.changelog?.items ?? [];
  const changedFields = changelogItems
    .map((item) => item.field)
    .filter((f): f is string => Boolean(f));

  const changelogDiff = changelogItems
    .filter((item) => item.field && isMaterialChangelogField(item.field))
    .map((item) => ({
      field: item.field as string,
      from: (item.fromString ?? item.from ?? '').slice(0, 200),
      to: (item.toString ?? item.to ?? '').slice(0, 200),
    }));

  const summaryHashChanged = Boolean(
    record.summaryHash && record.summaryHash !== currentSummaryHash
  );
  const descriptionHashChanged = Boolean(
    record.descriptionHash &&
      currentDescriptionHash !== undefined &&
      record.descriptionHash !== currentDescriptionHash
  );

  let linkedIssuesAdded: string[] = [];
  let linkedIssuesRemoved: string[] = [];
  if (record.linkedIssueKeys && currentLinkedKeys !== undefined) {
    const prevSet = new Set(record.linkedIssueKeys);
    const nextSet = new Set(currentLinkedKeys);
    linkedIssuesAdded = currentLinkedKeys.filter((k) => !prevSet.has(k));
    linkedIssuesRemoved = record.linkedIssueKeys.filter((k) => !nextSet.has(k));
  }

  const linksChanged = linkedIssuesAdded.length > 0 || linkedIssuesRemoved.length > 0;
  const hasMaterialEdit =
    changelogDiff.length > 0 || summaryHashChanged || descriptionHashChanged || linksChanged;

  const hasActiveSignOffs = Object.values(record.signOffs).some((s) => isSignOffActive(s));
  let invalidatedRoles: SignOffRole[] = [];
  let invalidationReason: string | null = null;

  if (hasMaterialEdit && hasActiveSignOffs) {
    const parts: string[] = [];
    if (summaryHashChanged) parts.push('summary');
    if (descriptionHashChanged) parts.push('description');
    if (linksChanged) {
      parts.push(
        `issue links (${[
          ...linkedIssuesAdded.map((k) => `+${k}`),
          ...linkedIssuesRemoved.map((k) => `-${k}`),
        ].join(', ')})`
      );
    }
    for (const d of changelogDiff) {
      const lower = d.field.toLowerCase();
      if (!parts.some((p) => p.toLowerCase().includes(lower))) {
        parts.push(d.field);
      }
    }

    invalidationReason = `Post-approval material edit detected: ${parts.join(', ')}.`;
    invalidatedRoles = markSignOffsInvalidated(record, invalidationReason, now);
  }

  // Persist updated baseline hashes and linked issue keys.
  record.summary = currentSummary;
  record.summaryHash = currentSummaryHash;
  if (currentDescriptionHash !== undefined) {
    record.descriptionHash = currentDescriptionHash;
  }
  if (currentLinkedKeys !== undefined) {
    record.linkedIssueKeys = currentLinkedKeys;
  }
  record.updatedAt = now;
  record.updatedBy = actor;

  const conflicts = await recomputeRecordReadiness(record);
  await persistRecordFromTrigger(record);

  if (invalidationReason) {
    await appendAuditEvent({
      issueKey,
      eventType: 'APPROVAL_INVALIDATED',
      actorAccountId: actor,
      summary: invalidationReason,
      metadata: {
        invalidatedRoles,
        diff: {
          summaryHashChanged,
          descriptionHashChanged,
          linkedIssuesAdded,
          linkedIssuesRemoved,
          changelogDiff,
        },
        readinessScore: record.readinessScore,
        blockerCount: record.blockers.length,
      },
    });
  } else if (
    changedFields.length > 0 ||
    hasMaterialEdit ||
    previousTier !== record.tier ||
    previousScore !== record.readinessScore
  ) {
    await appendAuditEvent({
      issueKey,
      eventType: record.tier > previousTier ? 'TIER_ESCALATED' : 'ISSUE_REEVALUATED',
      actorAccountId: actor,
      summary: `Re-evaluated ${issueKey} after Jira update (${changedFields.join(', ') || 'metadata'}) — Tier ${record.tier}, Readiness ${record.readinessScore}%.`,
      metadata: {
        changedFields,
        summaryHashChanged,
        descriptionHashChanged,
        linkedIssuesAdded,
        linkedIssuesRemoved,
        previousTier,
        nextTier: record.tier,
        previousScore,
        nextScore: record.readinessScore,
        conflictCount: conflicts.length,
      },
    });
  }
}
