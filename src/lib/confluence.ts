// Confluence SOP discovery and version-drift checking helpers.
// Normalizes industrial equipment tags (e.g. "R101", "r 101", "R-101" -> "R-101"),
// searches the configured Confluence space via CQL, and fetches live page versions via v2 API.

import api, { route } from '@forge/api';
import { ApiAuthMode, DEFAULT_CONFLUENCE_SPACE_KEY, PinnedSop, SopPage } from './types';

/**
 * Normalizes equipment tag strings into canonical uppercase PREFIX-NUMBER[SUFFIX] format.
 * Examples:
 *   "R101"   -> "R-101"
 *   "r 101"  -> "R-101"
 *   "R-101"  -> "R-101"
 *   "pt_302" -> "PT-302"
 *   "p104a"  -> "P-104A"
 *   "b 04"   -> "B-04"
 */
export function normalizeEquipmentTag(rawTag: string): string {
  const cleaned = (rawTag ?? '').trim().toUpperCase().replace(/[_\s]+/g, '-').replace(/-+/g, '-');
  if (!cleaned) {
    return '';
  }

  // Match letter prefix (1-4 chars), optional separator, digits (1-5), optional trailing suffix.
  const match = cleaned.match(/^([A-Z]{1,4})-?(\d{1,5})([A-Z0-9-]*)$/);
  if (!match) {
    return cleaned;
  }

  const [, prefix, digits, suffixRaw] = match;
  const suffix = suffixRaw ? suffixRaw.replace(/^-+/, '') : '';
  return suffix ? `${prefix}-${digits}${suffix}` : `${prefix}-${digits}`;
}

/**
 * Builds common formatting variants of a normalized equipment tag so CQL text matching
 * catches pages authored with or without hyphens/spaces.
 */
export function generateTagSearchVariants(normalizedTag: string): string[] {
  const canonical = normalizeEquipmentTag(normalizedTag);
  if (!canonical) {
    return [];
  }

  const variants = new Set<string>([canonical]);
  const match = canonical.match(/^([A-Z]{1,4})-(\d{1,5})([A-Z0-9]*)$/);
  if (match) {
    const [, prefix, digits, suffix] = match;
    variants.add(`${prefix} ${digits}${suffix}`);
    variants.add(`${prefix}${digits}${suffix}`);
  }

  return Array.from(variants);
}

/**
 * Escapes backslashes and double quotes for safe embedding inside CQL string literals.
 */
export function escapeCqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function getConfluenceClient(mode: ApiAuthMode) {
  return mode === 'asApp' ? api.asApp() : api.asUser();
}

function buildWebUrl(baseUrl: string | undefined, webui: string | undefined): string {
  if (!webui) {
    return '';
  }
  if (/^https?:\/\//i.test(webui)) {
    return webui;
  }
  const cleanBase = (baseUrl ?? '').replace(/\/+$/, '');
  const cleanPath = webui.startsWith('/') ? webui : `/${webui}`;
  // Confluence v1 search _links.webui is relative to /wiki.
  if (cleanBase && !cleanBase.endsWith('/wiki') && !cleanPath.startsWith('/wiki/')) {
    return `${cleanBase}/wiki${cleanPath}`;
  }
  return `${cleanBase}${cleanPath}`;
}

interface ConfluenceSearchResult {
  content?: {
    id?: string;
    title?: string;
    space?: { key?: string };
    version?: { number?: number; when?: string };
    _links?: { webui?: string };
  };
  title?: string;
  url?: string;
  lastModified?: string;
  excerpt?: string;
}

interface ConfluenceSearchResponse {
  results?: ConfluenceSearchResult[];
  _links?: { base?: string };
}

interface ConfluenceV2PageResponse {
  id?: string;
  title?: string;
  spaceId?: string;
  version?: { number?: number; createdAt?: string };
  _links?: { base?: string; webui?: string };
}

/**
 * Fetches live Confluence page metadata (version number & last updated timestamp) via v2 API.
 * Throws on HTTP/network failure so fail-closed validators can surface exact lookup errors.
 */
export async function getPageVersion(
  pageId: string,
  spaceKeyFallback = DEFAULT_CONFLUENCE_SPACE_KEY,
  mode: ApiAuthMode = 'asApp'
): Promise<SopPage> {
  const client = getConfluenceClient(mode);
  const response = await client.requestConfluence(route`/wiki/api/v2/pages/${pageId}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `Confluence v2 page lookup failed for page ${pageId} (HTTP ${response.status})${body ? `: ${body.slice(0, 200)}` : ''}`
    );
  }

  const data = (await response.json()) as ConfluenceV2PageResponse;
  return {
    pageId: String(data.id ?? pageId),
    title: data.title ?? `Page ${pageId}`,
    version: Number(data.version?.number ?? 1),
    spaceKey: spaceKeyFallback,
    webUrl: buildWebUrl(data._links?.base, data._links?.webui),
    lastUpdated: data.version?.createdAt ?? new Date().toISOString(),
  };
}

/**
 * Searches Confluence pages within the target space matching any normalized variant
 * of the equipment tag. Uses Confluence REST API v1 CQL search (since v2 has no CQL endpoint)
 * and enriches version metadata from v2 if search results omit version numbers.
 */
export async function searchEquipmentSops(
  rawTag: string,
  spaceKey = DEFAULT_CONFLUENCE_SPACE_KEY,
  mode: ApiAuthMode = 'asUser'
): Promise<{ normalizedTag: string; spaceKey: string; pages: SopPage[] }> {
  const normalizedTag = normalizeEquipmentTag(rawTag);
  const resolvedSpaceKey = (spaceKey || DEFAULT_CONFLUENCE_SPACE_KEY).trim().toUpperCase();

  if (!normalizedTag) {
    throw new Error('equipmentTag is required to search Confluence SOPs.');
  }

  const variants = generateTagSearchVariants(normalizedTag);
  const textClauses = variants.map((v) => `text ~ "${escapeCqlString(v)}"`).join(' OR ');
  const cql = `space = "${escapeCqlString(resolvedSpaceKey)}" AND type = page AND (${textClauses})`;

  const client = getConfluenceClient(mode);
  const response = await client.requestConfluence(
    route`/wiki/rest/api/search?cql=${cql}&limit=25&expand=content.version,content.space`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }
  );

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `Confluence SOP search failed (HTTP ${response.status})${body ? `: ${body.slice(0, 200)}` : ''}`
    );
  }

  const payload = (await response.json()) as ConfluenceSearchResponse;
  const baseUrl = payload._links?.base;
  const deduped = new Map<string, SopPage>();

  for (const item of payload.results ?? []) {
    const content = item.content;
    const pageId = content?.id ? String(content.id) : '';
    if (!pageId || deduped.has(pageId)) {
      continue;
    }

    const title = content?.title ?? item.title ?? `Page ${pageId}`;
    const resultSpaceKey = content?.space?.key ?? resolvedSpaceKey;
    const webUrl = buildWebUrl(baseUrl, content?._links?.webui ?? item.url);
    const versionNum = content?.version?.number;
    const lastUpdated =
      content?.version?.when ?? item.lastModified ?? new Date().toISOString();

    if (typeof versionNum === 'number' && versionNum > 0) {
      deduped.set(pageId, {
        pageId,
        title,
        version: versionNum,
        spaceKey: resultSpaceKey,
        webUrl,
        lastUpdated,
      });
    } else {
      // Enrich missing version via Confluence v2 API so pinned SOPs always record a real version.
      const v2Page = await getPageVersion(pageId, resultSpaceKey, mode);
      deduped.set(pageId, {
        ...v2Page,
        title: v2Page.title || title,
        webUrl: v2Page.webUrl || webUrl,
        lastUpdated: v2Page.lastUpdated || lastUpdated,
      });
    }
  }

  // Prioritize pages whose titles contain the normalized equipment tag.
  const pages = Array.from(deduped.values()).sort((a, b) => {
    const aTitleMatch = a.title.toUpperCase().includes(normalizedTag) ? 1 : 0;
    const bTitleMatch = b.title.toUpperCase().includes(normalizedTag) ? 1 : 0;
    if (aTitleMatch !== bTitleMatch) {
      return bTitleMatch - aTitleMatch;
    }
    return a.title.localeCompare(b.title);
  });

  return { normalizedTag, spaceKey: resolvedSpaceKey, pages };
}

/**
 * Checks every pinned SOP against its live Confluence page version.
 * Throws if any lookup fails (fail-closed behavior for workflow validation).
 */
export async function checkPinnedSopDrift(
  pinnedSops: PinnedSop[],
  mode: ApiAuthMode = 'asApp'
): Promise<{
  updatedSops: PinnedSop[];
  driftedSops: Array<{ pageId: string; title: string; pinnedVersion: number; latestVersion: number }>;
}> {
  const updatedSops: PinnedSop[] = [];
  const driftedSops: Array<{
    pageId: string;
    title: string;
    pinnedVersion: number;
    latestVersion: number;
  }> = [];

  for (const sop of pinnedSops) {
    const live = await getPageVersion(sop.pageId, sop.spaceKey, mode);
    if (live.version > sop.version) {
      driftedSops.push({
        pageId: sop.pageId,
        title: live.title || sop.title,
        pinnedVersion: sop.version,
        latestVersion: live.version,
      });
      updatedSops.push({
        ...sop,
        title: live.title || sop.title,
        webUrl: live.webUrl || sop.webUrl,
        lastUpdated: live.lastUpdated || sop.lastUpdated,
        drifted: true,
        latestVersion: live.version,
        driftDetectedAt: sop.driftDetectedAt ?? new Date().toISOString(),
      });
    } else {
      updatedSops.push({
        ...sop,
        title: live.title || sop.title,
        webUrl: live.webUrl || sop.webUrl,
        lastUpdated: live.lastUpdated || sop.lastUpdated,
        drifted: false,
        latestVersion: live.version,
      });
    }
  }

  return { updatedSops, driftedSops };
}
