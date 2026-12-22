import { requestJira } from '@forge/bridge';

export interface JiraUserSummary {
  accountId: string;
  displayName: string;
  avatarUrl?: string;
}

const userCache = new Map<string, string>();
const inFlight = new Map<string, Promise<string>>();

export function shortAccountId(accountId: string): string {
  if (!accountId) return 'Unknown';
  if (accountId.startsWith('system:')) return accountId;
  return accountId.length > 14 ? `${accountId.slice(0, 6)}…${accountId.slice(-4)}` : accountId;
}

export async function resolveUserDisplayName(accountId: string): Promise<string> {
  const id = (accountId ?? '').trim();
  if (!id) return 'Unknown';
  if (id.startsWith('system:')) return id.replace('system:', 'System · ');

  const cached = userCache.get(id);
  if (cached) return cached;

  const existingPromise = inFlight.get(id);
  if (existingPromise) return existingPromise;

  const lookup = (async () => {
    try {
      const res = await requestJira(`/rest/api/3/user?accountId=${encodeURIComponent(id)}`, {
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        const fallback = shortAccountId(id);
        userCache.set(id, fallback);
        return fallback;
      }
      const data = (await res.json()) as { displayName?: string };
      const name = data.displayName?.trim() || shortAccountId(id);
      userCache.set(id, name);
      return name;
    } catch {
      const fallback = shortAccountId(id);
      userCache.set(id, fallback);
      return fallback;
    } finally {
      inFlight.delete(id);
    }
  })();

  inFlight.set(id, lookup);
  return lookup;
}

export async function searchJiraUsers(query: string): Promise<JiraUserSummary[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  try {
    const res = await requestJira(
      `/rest/api/3/user/search?query=${encodeURIComponent(trimmed)}&maxResults=8`,
      { headers: { Accept: 'application/json' } }
    );
    if (!res.ok) return [];
    const data = (await res.json()) as Array<{
      accountId?: string;
      displayName?: string;
      accountType?: string;
      avatarUrls?: Record<string, string>;
    }>;
    return data
      .filter((u) => u.accountId && u.accountType !== 'app')
      .map((u) => {
        const accountId = u.accountId as string;
        const displayName = u.displayName || shortAccountId(accountId);
        userCache.set(accountId, displayName);
        return {
          accountId,
          displayName,
          avatarUrl: u.avatarUrls?.['24x24'],
        };
      });
  } catch {
    return [];
  }
}
