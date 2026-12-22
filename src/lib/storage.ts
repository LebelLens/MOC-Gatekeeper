// Key-Value Store (@forge/kvs) persistence layer.
// - MOC records:           moc:<ISSUE_KEY>
// - Append-only audit log: audit:<ISSUE_KEY>:<timestampMs>-<rand>
// - Project config:        config:<PROJECT_KEY>
// Only Atlassian accountIds are stored (never display names or emails).

import { kvs, WhereConditions } from '@forge/kvs';
import { randomBytes } from 'node:crypto';
import { normalizeEquipmentTag } from './confluence';
import {
  AuditEvent,
  AuditEventType,
  DEFAULT_CONFLUENCE_SPACE_KEY,
  DEFAULT_PROJECT_KEY,
  DEFAULT_TAG_TO_UNIT_MAP,
  MocRecord,
  ProjectConfig,
} from './types';

const MOC_PREFIX = 'moc:';
const AUDIT_PREFIX = 'audit:';
const CONFIG_PREFIX = 'config:';
const KVS_PAGE_LIMIT = 20;
const MAX_SCAN_PAGES = 50; // Caps total queried items at 1,000 per scan for safety.

function normalizeIssueKey(issueKey: string): string {
  return (issueKey ?? '').trim().toUpperCase();
}

function normalizeProjectKey(projectKey: string): string {
  return (projectKey ?? '').trim().toUpperCase();
}

export function extractProjectKey(issueKey: string): string {
  const normalized = normalizeIssueKey(issueKey);
  const dashIdx = normalized.indexOf('-');
  return dashIdx > 0 ? normalized.slice(0, dashIdx) : DEFAULT_PROJECT_KEY;
}

export function mocKey(issueKey: string): string {
  return `${MOC_PREFIX}${normalizeIssueKey(issueKey)}`;
}

export function configKey(projectKey: string): string {
  return `${CONFIG_PREFIX}${normalizeProjectKey(projectKey)}`;
}

export function auditPrefix(issueKey: string): string {
  return `${AUDIT_PREFIX}${normalizeIssueKey(issueKey)}:`;
}

/**
 * Paginates a KVS prefix query up to maxPages pages and returns all key/value entries.
 */
async function scanByPrefix<T>(
  prefix: string,
  maxPages = MAX_SCAN_PAGES
): Promise<Array<{ key: string; value: T }>> {
  const collected: Array<{ key: string; value: T }> = [];
  let cursor: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    let builder = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(KVS_PAGE_LIMIT);
    if (cursor) {
      builder = builder.cursor(cursor);
    }

    const res = await builder.getMany<T>();
    for (const entry of res.results ?? []) {
      collected.push({ key: entry.key, value: entry.value });
    }

    if (!res.nextCursor) {
      break;
    }
    cursor = res.nextCursor;
  }

  return collected;
}

export async function getMocRecord(issueKey: string): Promise<MocRecord | null> {
  const key = mocKey(issueKey);
  const value = await kvs.get<MocRecord>(key);
  return value ?? null;
}

export async function saveMocRecord(record: MocRecord): Promise<MocRecord> {
  const normalized: MocRecord = {
    ...record,
    issueKey: normalizeIssueKey(record.issueKey),
    projectKey: normalizeProjectKey(record.projectKey || extractProjectKey(record.issueKey)),
    equipmentTag: normalizeEquipmentTag(record.equipmentTag),
    updatedAt: record.updatedAt || new Date().toISOString(),
  };

  await kvs.set(mocKey(normalized.issueKey), normalized);
  return normalized;
}

/**
 * Lists stored MOC records, optionally scoped to a single Jira project key.
 */
export async function listMocRecords(projectKey?: string): Promise<MocRecord[]> {
  const prefix = projectKey
    ? `${MOC_PREFIX}${normalizeProjectKey(projectKey)}-`
    : MOC_PREFIX;
  const entries = await scanByPrefix<MocRecord>(prefix);
  return entries.map((e) => e.value).filter(Boolean);
}

/**
 * Appends a single immutable audit event under its own unique key:
 * audit:<ISSUE_KEY>:<timestampMs>-<rand>
 */
export async function appendAuditEvent(params: {
  issueKey: string;
  eventType: AuditEventType;
  actorAccountId: string;
  summary: string;
  metadata?: Record<string, unknown>;
}): Promise<AuditEvent> {
  const normalizedIssueKey = normalizeIssueKey(params.issueKey);
  const timestampMs = String(Date.now()).padStart(13, '0');
  const rand = randomBytes(4).toString('hex');
  const id = `${timestampMs}-${rand}`;
  const key = `${AUDIT_PREFIX}${normalizedIssueKey}:${id}`;

  const event: AuditEvent = {
    id,
    key,
    issueKey: normalizedIssueKey,
    eventType: params.eventType,
    actorAccountId: params.actorAccountId || 'system',
    timestamp: new Date().toISOString(),
    summary: params.summary,
    ...(params.metadata ? { metadata: params.metadata } : {}),
  };

  await kvs.set(key, event);
  return event;
}

/**
 * Retrieves append-only audit events for an issue sorted newest-first.
 */
export async function getAuditTimeline(issueKey: string, limit = 100): Promise<AuditEvent[]> {
  const prefix = auditPrefix(issueKey);
  const entries = await scanByPrefix<AuditEvent>(prefix);
  const events = entries
    .map((entry) => entry.value)
    .filter(Boolean)
    .sort((a, b) => b.key.localeCompare(a.key));

  return limit > 0 ? events.slice(0, limit) : events;
}

/**
 * Returns default project configuration with seeded MOC tags and SAFETY Confluence space.
 */
export function buildDefaultProjectConfig(projectKey: string): ProjectConfig {
  const normalizedKey = normalizeProjectKey(projectKey || DEFAULT_PROJECT_KEY);
  return {
    projectKey: normalizedKey,
    tagToUnitMap: { ...DEFAULT_TAG_TO_UNIT_MAP },
    roles: {
      process: [],
      ops: [],
      ehs: [],
    },
    confluenceSpaceKey: DEFAULT_CONFLUENCE_SPACE_KEY,
  };
}

/**
 * Returns the raw stored ProjectConfig from KVS, or null if none has been saved yet.
 */
export async function getStoredProjectConfig(projectKey: string): Promise<ProjectConfig | null> {
  const normalizedKey = normalizeProjectKey(projectKey || DEFAULT_PROJECT_KEY);
  const stored = await kvs.get<ProjectConfig>(configKey(normalizedKey));
  if (!stored) {
    return null;
  }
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

export async function getProjectConfig(projectKey: string): Promise<ProjectConfig> {
  const normalizedKey = normalizeProjectKey(projectKey || DEFAULT_PROJECT_KEY);
  const stored = await getStoredProjectConfig(normalizedKey);

  if (!stored) {
    console.info(
      `[moc-storage] No KVS config found at ${configKey(normalizedKey)}; returning defaults.`
    );
    return buildDefaultProjectConfig(normalizedKey);
  }

  return stored;
}

function dedupeAccountIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) {
    return [];
  }
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id === 'string' && id.trim()) {
      seen.add(id.trim());
    }
  }
  return Array.from(seen);
}

export async function saveProjectConfig(
  input: Partial<ProjectConfig> & { projectKey: string },
  actorAccountId: string
): Promise<ProjectConfig> {
  const normalizedProjectKey = normalizeProjectKey(input.projectKey);
  const existing = await getProjectConfig(normalizedProjectKey);

  const normalizedTagMap: Record<string, string> = {};
  const sourceMap = input.tagToUnitMap ?? existing.tagToUnitMap;
  for (const [rawTag, unit] of Object.entries(sourceMap)) {
    const cleanTag = normalizeEquipmentTag(rawTag);
    const cleanUnit = typeof unit === 'string' ? unit.trim() : '';
    if (cleanTag && cleanUnit) {
      normalizedTagMap[cleanTag] = cleanUnit;
    }
  }

  const nextConfig: ProjectConfig = {
    projectKey: normalizedProjectKey,
    tagToUnitMap: normalizedTagMap,
    roles: {
      process: dedupeAccountIds(input.roles?.process ?? existing.roles.process),
      ops: dedupeAccountIds(input.roles?.ops ?? existing.roles.ops),
      ehs: dedupeAccountIds(input.roles?.ehs ?? existing.roles.ehs),
    },
    confluenceSpaceKey: (
      input.confluenceSpaceKey ??
      existing.confluenceSpaceKey ??
      DEFAULT_CONFLUENCE_SPACE_KEY
    )
      .trim()
      .toUpperCase(),
    updatedAt: new Date().toISOString(),
    updatedBy: actorAccountId,
  };

  await kvs.set(configKey(normalizedProjectKey), nextConfig);
  return nextConfig;
}
