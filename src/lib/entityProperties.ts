// Cross-product persistence helpers using Jira Entity Properties via REST API v3.
// Forge @forge/kvs is strictly isolated between Jira and Confluence installations on the same site.
// Mirroring compact MocRecord and ProjectConfig JSON to Jira issue/project properties lets
// Jira resolvers, Confluence triggers, workflow validators, and rovo:mcp actions read the exact
// same source of truth. Append-only audit logs remain in @forge/kvs.
//
// Size limit note: Jira entity properties are capped at 32 KB (32,768 bytes) per property value.
// We measure UTF-8 byte length before every PUT and never store audit events in issue properties.

import api, { route } from '@forge/api';
import { normalizeEquipmentTag } from './confluence';
import {
  ApiAuthMode,
  DEFAULT_CONFLUENCE_SPACE_KEY,
  DEFAULT_PROJECT_KEY,
  DEFAULT_TAG_TO_UNIT_MAP,
  MocRecord,
  ProjectConfig,
} from './types';

export const MOC_RECORD_PROPERTY_KEY = 'moc-gatekeeper-record';
export const PROJECT_CONFIG_PROPERTY_KEY = 'moc-gatekeeper-config';

// Jira Cloud entity property hard limit is 32,768 bytes (32 KB) per property value.
export const MAX_ENTITY_PROPERTY_BYTES = 32768;
const WARN_ENTITY_PROPERTY_BYTES = 24576;

const MAX_JQL_PAGES = 5;
const JQL_PAGE_SIZE = 100;
const PARALLEL_PROPERTY_FETCH_LIMIT = 10;

function getJiraClient(mode: ApiAuthMode) {
  return mode === 'asApp' ? api.asApp() : api.asUser();
}

function escapeJqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function normalizeIssueKey(issueKey: string): string {
  return (issueKey ?? '').trim().toUpperCase();
}

function normalizeProjectKey(projectKey: string): string {
  return (projectKey ?? '').trim().toUpperCase();
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Strips any oversized/non-record fields and normalizes the compact MocRecord payload
 * so it stays well within Jira's 32 KB entity property limit.
 */
function toCompactMocRecord(record: MocRecord): MocRecord {
  const cleanIssueKey = normalizeIssueKey(record.issueKey);
  const dashIdx = cleanIssueKey.indexOf('-');
  const fallbackProject = dashIdx > 0 ? cleanIssueKey.slice(0, dashIdx) : DEFAULT_PROJECT_KEY;

  return {
    issueKey: cleanIssueKey,
    projectKey: normalizeProjectKey(record.projectKey || fallbackProject),
    ...(record.reporterAccountId ? { reporterAccountId: record.reporterAccountId } : {}),
    ...(record.summary !== undefined ? { summary: record.summary } : {}),
    ...(record.summaryHash ? { summaryHash: record.summaryHash } : {}),
    ...(record.descriptionHash ? { descriptionHash: record.descriptionHash } : {}),
    ...(record.linkedIssueKeys ? { linkedIssueKeys: record.linkedIssueKeys } : {}),
    equipmentTag: normalizeEquipmentTag(record.equipmentTag),
    parentUnit: record.parentUnit,
    changeType: record.changeType,
    durationType: record.durationType,
    expiresAt: record.expiresAt,
    hazardTriggers: record.hazardTriggers,
    pinnedSops: record.pinnedSops,
    checklist: record.checklist,
    signOffs: record.signOffs,
    conflictAck: record.conflictAck,
    tier: record.tier,
    tierReasons: record.tierReasons,
    readinessScore: record.readinessScore,
    blockers: record.blockers,
    invalidated: record.invalidated,
    invalidationReasons: record.invalidationReasons,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt || new Date().toISOString(),
    updatedBy: record.updatedBy,
  };
}

/**
 * Validates that a serialized JSON property value fits within Jira's 32 KB limit.
 * Logs a warning above 24 KB and throws if it exceeds 32,768 UTF-8 bytes.
 */
function serializeAndCheckSize(value: unknown, label: string): string {
  const serialized = JSON.stringify(value);
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > MAX_ENTITY_PROPERTY_BYTES) {
    console.error(`[moc-entity-props] Payload exceeds 32 KB Jira limit for ${label}.`, {
      byteLength,
      maxBytes: MAX_ENTITY_PROPERTY_BYTES,
    });
    throw new Error(
      `Jira entity property ${label} is ${byteLength} bytes, exceeding the ${MAX_ENTITY_PROPERTY_BYTES}-byte limit.`
    );
  }
  if (byteLength > WARN_ENTITY_PROPERTY_BYTES) {
    console.warn(`[moc-entity-props] Payload approaching 32 KB Jira limit for ${label}.`, {
      byteLength,
      maxBytes: MAX_ENTITY_PROPERTY_BYTES,
    });
  }
  return serialized;
}

function hydrateProjectConfig(projectKey: string, stored: Partial<ProjectConfig>): ProjectConfig {
  const normalizedKey = normalizeProjectKey(projectKey || DEFAULT_PROJECT_KEY);
  return {
    projectKey: normalizedKey,
    tagToUnitMap: stored.tagToUnitMap ?? { ...DEFAULT_TAG_TO_UNIT_MAP },
    roles: {
      process: Array.isArray(stored.roles?.process) ? stored.roles.process : [],
      ops: Array.isArray(stored.roles?.ops) ? stored.roles.ops : [],
      ehs: Array.isArray(stored.roles?.ehs) ? stored.roles.ehs : [],
    },
    confluenceSpaceKey: (stored.confluenceSpaceKey || DEFAULT_CONFLUENCE_SPACE_KEY)
      .trim()
      .toUpperCase(),
    updatedAt: stored.updatedAt,
    updatedBy: stored.updatedBy,
  };
}

/**
 * Reads the compact MocRecord from Jira issue property `moc-gatekeeper-record`.
 * Returns null if the property does not exist (HTTP 404). Throws on other HTTP errors.
 */
export async function getMocRecordProperty(
  issueKey: string,
  mode: ApiAuthMode = 'asUser'
): Promise<MocRecord | null> {
  const cleanKey = normalizeIssueKey(issueKey);
  if (!cleanKey) {
    return null;
  }

  const client = getJiraClient(mode);
  const response = await client.requestJira(
    route`/rest/api/3/issue/${cleanKey}/properties/${MOC_RECORD_PROPERTY_KEY}`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }
  );

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const msg = `Jira issue property GET failed for ${cleanKey}/${MOC_RECORD_PROPERTY_KEY} (HTTP ${response.status})${body ? `: ${body.slice(0, 200)}` : ''}`;
    console.error(`[moc-entity-props] ${msg}`, { issueKey: cleanKey, mode });
    throw new Error(msg);
  }

  const data = (await response.json()) as { key?: string; value?: MocRecord };
  if (!data?.value || typeof data.value !== 'object') {
    return null;
  }
  return toCompactMocRecord(data.value);
}

/**
 * Writes the compact MocRecord to Jira issue property `moc-gatekeeper-record`.
 * Enforces the 32 KB Jira entity property limit before sending the PUT request.
 */
export async function setMocRecordProperty(
  record: MocRecord,
  mode: ApiAuthMode = 'asUser'
): Promise<MocRecord> {
  const compact = toCompactMocRecord(record);
  const label = `issue ${compact.issueKey}/${MOC_RECORD_PROPERTY_KEY}`;
  const body = serializeAndCheckSize(compact, label);

  const client = getJiraClient(mode);
  const response = await client.requestJira(
    route`/rest/api/3/issue/${compact.issueKey}/properties/${MOC_RECORD_PROPERTY_KEY}`,
    {
      method: 'PUT',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body,
    }
  );

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const msg = `Jira issue property PUT failed for ${label} (HTTP ${response.status})${text ? `: ${text.slice(0, 200)}` : ''}`;
    console.error(`[moc-entity-props] ${msg}`, {
      issueKey: compact.issueKey,
      mode,
      byteLength: Buffer.byteLength(body, 'utf8'),
    });
    throw new Error(msg);
  }

  return compact;
}

/**
 * Reads ProjectConfig from Jira project property `moc-gatekeeper-config`.
 * Returns null if the property does not exist (HTTP 404). Throws on other HTTP errors.
 */
export async function getProjectConfigProperty(
  projectKey: string,
  mode: ApiAuthMode = 'asUser'
): Promise<ProjectConfig | null> {
  const cleanKey = normalizeProjectKey(projectKey || DEFAULT_PROJECT_KEY);
  const client = getJiraClient(mode);
  const response = await client.requestJira(
    route`/rest/api/3/project/${cleanKey}/properties/${PROJECT_CONFIG_PROPERTY_KEY}`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }
  );

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const msg = `Jira project property GET failed for ${cleanKey}/${PROJECT_CONFIG_PROPERTY_KEY} (HTTP ${response.status})${body ? `: ${body.slice(0, 200)}` : ''}`;
    console.error(`[moc-entity-props] ${msg}`, { projectKey: cleanKey, mode });
    throw new Error(msg);
  }

  const data = (await response.json()) as { key?: string; value?: Partial<ProjectConfig> };
  if (!data?.value || typeof data.value !== 'object') {
    return null;
  }
  return hydrateProjectConfig(cleanKey, data.value);
}

/**
 * Writes ProjectConfig to Jira project property `moc-gatekeeper-config`.
 * Enforces the 32 KB Jira entity property limit before sending the PUT request.
 */
export async function setProjectConfigProperty(
  config: ProjectConfig,
  mode: ApiAuthMode = 'asUser'
): Promise<ProjectConfig> {
  const normalized = hydrateProjectConfig(config.projectKey, config);
  const label = `project ${normalized.projectKey}/${PROJECT_CONFIG_PROPERTY_KEY}`;
  const body = serializeAndCheckSize(normalized, label);

  const client = getJiraClient(mode);
  const response = await client.requestJira(
    route`/rest/api/3/project/${normalized.projectKey}/properties/${PROJECT_CONFIG_PROPERTY_KEY}`,
    {
      method: 'PUT',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body,
    }
  );

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const msg = `Jira project property PUT failed for ${label} (HTTP ${response.status})${text ? `: ${text.slice(0, 200)}` : ''}`;
    console.error(`[moc-entity-props] ${msg}`, {
      projectKey: normalized.projectKey,
      mode,
      byteLength: Buffer.byteLength(body, 'utf8'),
    });
    throw new Error(msg);
  }

  return normalized;
}

export interface DiscoveredIssueSummary {
  issueKey: string;
  summary: string;
  status: string;
  statusCategory: string;
  reporterAccountId?: string;
}

export interface DiscoveredMocRecordsResult {
  issues: DiscoveredIssueSummary[];
  records: MocRecord[];
  recordsByKey: Map<string, MocRecord>;
}

interface SearchJqlWithPropsResponse {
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
    properties?: Record<string, unknown>;
  }>;
  nextPageToken?: string;
  isLast?: boolean;
}

/**
 * Discovers Jira issues and their `moc-gatekeeper-record` entity properties via bounded JQL
 * (`POST /rest/api/3/search/jql`). If Jira omits `properties` on any returned issue, falls
 * back to bounded parallel GET requests for those issue keys.
 */
export async function listMocRecordProperties(params: {
  projectKey?: string;
  openOnly?: boolean;
  mode?: ApiAuthMode;
}): Promise<DiscoveredMocRecordsResult> {
  const mode = params.mode ?? 'asUser';
  const cleanProjectKey = params.projectKey ? normalizeProjectKey(params.projectKey) : '';
  const openOnly = Boolean(params.openOnly);

  const clauses: string[] = [];
  if (cleanProjectKey) {
    clauses.push(`project = "${escapeJqlString(cleanProjectKey)}"`);
  } else {
    // Keep cross-project scans (e.g. Confluence update trigger) strictly bounded.
    clauses.push('updated >= -365d');
  }
  if (openOnly) {
    clauses.push('statusCategory != Done');
  }
  const jql = `${clauses.join(' AND ')} ORDER BY updated DESC`;

  const client = getJiraClient(mode);
  const issues: DiscoveredIssueSummary[] = [];
  const recordsByKey = new Map<string, MocRecord>();
  const keysMissingPropsField: string[] = [];
  let nextPageToken: string | undefined;

  for (let page = 0; page < MAX_JQL_PAGES; page += 1) {
    const bodyPayload: Record<string, unknown> = {
      jql,
      fields: ['summary', 'status', 'reporter'],
      properties: [MOC_RECORD_PROPERTY_KEY],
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
      const msg = `Jira JQL property search failed (${cleanProjectKey || 'ALL'}) (HTTP ${response.status})${text ? `: ${text.slice(0, 200)}` : ''}`;
      console.error(`[moc-entity-props] ${msg}`, { jql, mode });
      throw new Error(msg);
    }

    const data = (await response.json()) as SearchJqlWithPropsResponse;
    for (const issue of data.issues ?? []) {
      if (!issue.key) continue;
      const issueKey = normalizeIssueKey(issue.key);
      issues.push({
        issueKey,
        summary: issue.fields?.summary ?? '',
        status: issue.fields?.status?.name ?? 'Unknown',
        statusCategory: issue.fields?.status?.statusCategory?.key ?? 'unknown',
        reporterAccountId: issue.fields?.reporter?.accountId,
      });

      if (issue.properties && typeof issue.properties === 'object') {
        const rawProp = issue.properties[MOC_RECORD_PROPERTY_KEY];
        if (rawProp && typeof rawProp === 'object') {
          recordsByKey.set(issueKey, toCompactMocRecord(rawProp as MocRecord));
        }
      } else {
        keysMissingPropsField.push(issueKey);
      }
    }

    if (data.isLast || !data.nextPageToken) {
      break;
    }
    nextPageToken = data.nextPageToken;
  }

  // Fallback only if Jira did not return a `properties` object for some issues.
  for (let i = 0; i < keysMissingPropsField.length; i += PARALLEL_PROPERTY_FETCH_LIMIT) {
    const chunk = keysMissingPropsField.slice(i, i + PARALLEL_PROPERTY_FETCH_LIMIT);
    await Promise.all(
      chunk.map(async (issueKey) => {
        try {
          const rec = await getMocRecordProperty(issueKey, mode);
          if (rec) {
            recordsByKey.set(issueKey, rec);
          }
        } catch (err) {
          console.error(
            `[moc-entity-props] Fallback issue property read failed for ${issueKey}: ${formatError(err)}`,
            { issueKey, mode }
          );
        }
      })
    );
  }

  return {
    issues,
    records: Array.from(recordsByKey.values()),
    recordsByKey,
  };
}
