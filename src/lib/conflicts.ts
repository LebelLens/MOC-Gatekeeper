// Bounded Jira JQL queries via /rest/api/3/search/jql and SIMOPS conflict detection.
// Cross-references project tagToUnitMap to catch concurrent open MOC tickets affecting
// either the exact same equipment tag or the same parent plant unit.

import api, { route } from '@forge/api';
import { createHash } from 'node:crypto';
import { normalizeEquipmentTag } from './confluence';
import { listMocRecords } from './storage';
import {
  ApiAuthMode,
  DEFAULT_PROJECT_KEY,
  MocRecord,
  ProjectConfig,
  SimopsConflict,
} from './types';

const MAX_JQL_PAGES = 5;
const JQL_PAGE_SIZE = 100;

export interface OpenJiraIssueSummary {
  issueKey: string;
  summary: string;
  status: string;
  statusCategory: string;
  reporterAccountId?: string;
}

export interface IssueMaterialSnapshot extends OpenJiraIssueSummary {
  summaryHash: string;
  descriptionHash: string;
  linkedIssueKeys: string[];
}

/**
 * Computes a deterministic SHA-256 hex digest for material Jira fields (summary or ADF description).
 */
export function computeMaterialHash(value: unknown): string {
  const normalized =
    value === null || value === undefined
      ? ''
      : typeof value === 'string'
        ? value.trim()
        : JSON.stringify(value);
  return createHash('sha256').update(normalized).digest('hex');
}

/**
 * Extracts a sorted, deduplicated list of linked Jira issue keys from issuelinks.
 */
export function extractLinkedIssueKeys(issuelinks: unknown): string[] {
  if (!Array.isArray(issuelinks)) {
    return [];
  }
  const keys = new Set<string>();
  for (const link of issuelinks) {
    if (!link || typeof link !== 'object') continue;
    const typed = link as {
      inwardIssue?: { key?: string };
      outwardIssue?: { key?: string };
    };
    const inward = typed.inwardIssue?.key?.trim().toUpperCase();
    const outward = typed.outwardIssue?.key?.trim().toUpperCase();
    if (inward) keys.add(inward);
    if (outward) keys.add(outward);
  }
  return Array.from(keys).sort();
}

/**
 * Fetches authoritative metadata plus material change fingerprint (summary/description hashes
 * and linked issue keys) so post-approval edits can be detected reliably.
 */
export async function fetchIssueSnapshot(
  issueKey: string,
  mode: ApiAuthMode = 'asUser'
): Promise<IssueMaterialSnapshot> {
  const cleanKey = issueKey.trim().toUpperCase();
  const client = getJiraClient(mode);
  const response = await client.requestJira(
    route`/rest/api/3/issue/${cleanKey}?fields=summary,description,issuelinks,status,reporter`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }
  );

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(
      `Jira issue lookup failed for ${cleanKey} (HTTP ${response.status})${text ? `: ${text.slice(0, 200)}` : ''}`
    );
  }

  const data = (await response.json()) as {
    key?: string;
    fields?: {
      summary?: string;
      description?: unknown;
      issuelinks?: unknown;
      status?: { name?: string; statusCategory?: { key?: string } };
      reporter?: { accountId?: string };
    };
  };

  const summary = data.fields?.summary ?? '';
  return {
    issueKey: (data.key ?? cleanKey).toUpperCase(),
    summary,
    summaryHash: computeMaterialHash(summary),
    descriptionHash: computeMaterialHash(data.fields?.description),
    linkedIssueKeys: extractLinkedIssueKeys(data.fields?.issuelinks),
    status: data.fields?.status?.name ?? 'Unknown',
    statusCategory: data.fields?.status?.statusCategory?.key ?? 'unknown',
    reporterAccountId: data.fields?.reporter?.accountId,
  };
}

interface SearchJqlResponse {
  issues?: Array<{
    key?: string;
    fields?: {
      summary?: string;
      status?: {
        name?: string;
        statusCategory?: { key?: string; name?: string };
      };
      reporter?: { accountId?: string };
    };
  }>;
  nextPageToken?: string;
  isLast?: boolean;
}

function getJiraClient(mode: ApiAuthMode) {
  return mode === 'asApp' ? api.asApp() : api.asUser();
}

function escapeJqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Fetches open/active issues in the given Jira project using bounded JQL and
 * token-based pagination via POST /rest/api/3/search/jql.
 */
export async function fetchOpenMocIssues(
  projectKey = DEFAULT_PROJECT_KEY,
  mode: ApiAuthMode = 'asUser'
): Promise<OpenJiraIssueSummary[]> {
  const cleanProjectKey = (projectKey || DEFAULT_PROJECT_KEY).trim().toUpperCase();
  const boundedJql = `project = "${escapeJqlString(cleanProjectKey)}" AND statusCategory != Done ORDER BY updated DESC`;

  const client = getJiraClient(mode);
  const collected: OpenJiraIssueSummary[] = [];
  let nextPageToken: string | undefined;

  for (let page = 0; page < MAX_JQL_PAGES; page += 1) {
    const bodyPayload: Record<string, unknown> = {
      jql: boundedJql,
      fields: ['summary', 'status', 'reporter'],
      maxResults: JQL_PAGE_SIZE,
    };
    if (nextPageToken) {
      bodyPayload.nextPageToken = nextPageToken;
    }

    const response = await client.requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(bodyPayload),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `Jira JQL search failed for project ${cleanProjectKey} (HTTP ${response.status})${text ? `: ${text.slice(0, 200)}` : ''}`
      );
    }

    const data = (await response.json()) as SearchJqlResponse;
    for (const issue of data.issues ?? []) {
      if (!issue.key) {
        continue;
      }
      collected.push({
        issueKey: issue.key.toUpperCase(),
        summary: issue.fields?.summary ?? '',
        status: issue.fields?.status?.name ?? 'Unknown',
        statusCategory: issue.fields?.status?.statusCategory?.key ?? 'unknown',
        reporterAccountId: issue.fields?.reporter?.accountId,
      });
    }

    if (data.isLast || !data.nextPageToken) {
      break;
    }
    nextPageToken = data.nextPageToken;
  }

  return collected;
}

/**
 * Fetches minimal authoritative metadata for a single Jira issue (reporter, summary, status).
 */
export async function fetchIssueMetadata(
  issueKey: string,
  mode: ApiAuthMode = 'asUser'
): Promise<OpenJiraIssueSummary> {
  const cleanKey = issueKey.trim().toUpperCase();
  const client = getJiraClient(mode);
  const response = await client.requestJira(
    route`/rest/api/3/issue/${cleanKey}?fields=summary,status,reporter`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }
  );

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(
      `Jira issue lookup failed for ${cleanKey} (HTTP ${response.status})${text ? `: ${text.slice(0, 200)}` : ''}`
    );
  }

  const data = (await response.json()) as {
    key?: string;
    fields?: {
      summary?: string;
      status?: { name?: string; statusCategory?: { key?: string } };
      reporter?: { accountId?: string };
    };
  };

  return {
    issueKey: (data.key ?? cleanKey).toUpperCase(),
    summary: data.fields?.summary ?? '',
    status: data.fields?.status?.name ?? 'Unknown',
    statusCategory: data.fields?.status?.statusCategory?.key ?? 'unknown',
    reporterAccountId: data.fields?.reporter?.accountId,
  };
}

/**
 * Resolves a tag's parent plant unit using the project tagToUnitMap, falling back to
 * an explicitly provided parentUnit if the tag isn't mapped yet.
 */
export function resolveParentUnit(
  rawTag: string,
  tagToUnitMap: Record<string, string>,
  fallbackUnit?: string
): string {
  const normalizedTag = normalizeEquipmentTag(rawTag);
  if (normalizedTag) {
    for (const [mapTag, unit] of Object.entries(tagToUnitMap)) {
      if (normalizeEquipmentTag(mapTag) === normalizedTag && unit.trim()) {
        return unit.trim();
      }
    }
  }
  return (fallbackUnit ?? '').trim();
}

/**
 * Pure conflict matcher comparing a target equipmentTag/parentUnit against open Jira issues
 * joined with stored MOC records.
 */
export function findOverlapsFromSnapshot(params: {
  equipmentTag: string;
  parentUnit: string;
  excludeIssueKey?: string;
  openIssues: OpenJiraIssueSummary[];
  recordsByKey: Map<string, MocRecord>;
  tagToUnitMap: Record<string, string>;
}): SimopsConflict[] {
  const targetTag = normalizeEquipmentTag(params.equipmentTag);
  const targetUnit = resolveParentUnit(targetTag, params.tagToUnitMap, params.parentUnit);
  const excludeKey = params.excludeIssueKey?.trim().toUpperCase();

  if (!targetTag && !targetUnit) {
    return [];
  }

  const conflicts: SimopsConflict[] = [];

  for (const issue of params.openIssues) {
    if (excludeKey && issue.issueKey === excludeKey) {
      continue;
    }

    const record = params.recordsByKey.get(issue.issueKey);
    if (!record) {
      continue;
    }

    const candidateTag = normalizeEquipmentTag(record.equipmentTag);
    const candidateUnit = resolveParentUnit(candidateTag, params.tagToUnitMap, record.parentUnit);

    const sameTag = Boolean(targetTag && candidateTag && targetTag === candidateTag);
    const sameUnit = Boolean(
      targetUnit &&
        candidateUnit &&
        targetUnit.toLowerCase() === candidateUnit.toLowerCase()
    );

    if (sameTag || sameUnit) {
      conflicts.push({
        issueKey: issue.issueKey,
        summary: issue.summary || record.summary || '',
        status: issue.status,
        equipmentTag: candidateTag,
        parentUnit: candidateUnit,
        overlapType: sameTag ? 'same_tag' : 'same_unit',
        tier: record.tier,
        durationType: record.durationType,
        expiresAt: record.expiresAt,
      });
    }
  }

  return conflicts.sort((a, b) => {
    if (a.overlapType !== b.overlapType) {
      return a.overlapType === 'same_tag' ? -1 : 1;
    }
    return a.issueKey.localeCompare(b.issueKey);
  });
}

/**
 * Queries live open MOC issues in Jira, loads KVS records for the project, and returns
 * all active SIMOPS conflicts overlapping the target equipmentTag or parentUnit.
 */
export async function detectSimopsConflicts(params: {
  projectConfig: ProjectConfig;
  equipmentTag: string;
  parentUnit: string;
  excludeIssueKey?: string;
  mode?: ApiAuthMode;
}): Promise<SimopsConflict[]> {
  const mode = params.mode ?? 'asUser';
  const [openIssues, records] = await Promise.all([
    fetchOpenMocIssues(params.projectConfig.projectKey, mode),
    listMocRecords(params.projectConfig.projectKey),
  ]);

  const recordsByKey = new Map<string, MocRecord>();
  for (const rec of records) {
    recordsByKey.set(rec.issueKey.toUpperCase(), rec);
  }

  return findOverlapsFromSnapshot({
    equipmentTag: params.equipmentTag,
    parentUnit: params.parentUnit,
    excludeIssueKey: params.excludeIssueKey,
    openIssues,
    recordsByKey,
    tagToUnitMap: params.projectConfig.tagToUnitMap,
  });
}

export interface UnitConflictGroup {
  parentUnit: string;
  issueCount: number;
  hasConflict: boolean;
  sameTagCollisions: string[];
  tickets: Array<{
    issueKey: string;
    summary: string;
    status: string;
    equipmentTag: string;
    tier: number;
    durationType: string;
    expiresAt: string | null;
    invalidated: boolean;
    readinessScore: number;
  }>;
}

/**
 * Builds the unit-grouped SIMOPS conflict board across all active MOC tickets in a project.
 */
export async function buildUnitConflictBoard(
  projectConfig: ProjectConfig,
  mode: ApiAuthMode = 'asUser'
): Promise<{
  projectKey: string;
  totalActiveTickets: number;
  conflictingUnits: number;
  groups: UnitConflictGroup[];
}> {
  const [openIssues, records] = await Promise.all([
    fetchOpenMocIssues(projectConfig.projectKey, mode),
    listMocRecords(projectConfig.projectKey),
  ]);

  const recordsByKey = new Map<string, MocRecord>();
  for (const rec of records) {
    recordsByKey.set(rec.issueKey.toUpperCase(), rec);
  }

  const byUnit = new Map<string, UnitConflictGroup>();

  for (const issue of openIssues) {
    const rec = recordsByKey.get(issue.issueKey);
    if (!rec) {
      continue;
    }

    const tag = normalizeEquipmentTag(rec.equipmentTag);
    const unit = resolveParentUnit(tag, projectConfig.tagToUnitMap, rec.parentUnit) || 'Unassigned Unit';
    let group = byUnit.get(unit);
    if (!group) {
      group = {
        parentUnit: unit,
        issueCount: 0,
        hasConflict: false,
        sameTagCollisions: [],
        tickets: [],
      };
      byUnit.set(unit, group);
    }

    group.tickets.push({
      issueKey: issue.issueKey,
      summary: issue.summary || rec.summary || '',
      status: issue.status,
      equipmentTag: tag,
      tier: rec.tier,
      durationType: rec.durationType,
      expiresAt: rec.expiresAt,
      invalidated: rec.invalidated,
      readinessScore: rec.readinessScore,
    });
    group.issueCount = group.tickets.length;
  }

  let totalActiveTickets = 0;
  let conflictingUnits = 0;

  for (const group of byUnit.values()) {
    totalActiveTickets += group.issueCount;
    const tagCounts = new Map<string, number>();
    for (const t of group.tickets) {
      if (t.equipmentTag) {
        tagCounts.set(t.equipmentTag, (tagCounts.get(t.equipmentTag) ?? 0) + 1);
      }
    }
    group.sameTagCollisions = Array.from(tagCounts.entries())
      .filter(([, count]) => count > 1)
      .map(([tag]) => tag);
    group.hasConflict = group.issueCount > 1;
    if (group.hasConflict) {
      conflictingUnits += 1;
    }
  }

  const groups = Array.from(byUnit.values()).sort((a, b) => {
    if (a.hasConflict !== b.hasConflict) {
      return a.hasConflict ? -1 : 1;
    }
    return b.issueCount - a.issueCount;
  });

  return {
    projectKey: projectConfig.projectKey,
    totalActiveTickets,
    conflictingUnits,
    groups,
  };
}
