import { invoke, router } from '@forge/bridge';
import type {
  AuditTimelineResponse,
  ConflictBoardResponse,
  IntakeResponse,
  InvalidatedQueueResponse,
  MutationResponse,
  PlantRegistryResponse,
  ProjectConfig,
  SaveIntakePayload,
  ScanSopsResponse,
  SignOffRole,
  SopPage,
} from '../types';

function formatError(err: unknown, action: string): Error {
  if (err instanceof Error && err.message) {
    return new Error(err.message);
  }
  if (typeof err === 'string' && err.trim()) {
    return new Error(err);
  }
  return new Error(`Request failed while running ${action}.`);
}

async function safeInvoke<T>(fnKey: string, payload?: Record<string, unknown>): Promise<T> {
  try {
    return (await invoke(fnKey, payload)) as T;
  } catch (err) {
    throw formatError(err, fnKey);
  }
}

export const api = {
  getIntake: (issueKey: string) => safeInvoke<IntakeResponse>('getIntake', { issueKey }),

  saveIntake: (payload: SaveIntakePayload) =>
    safeInvoke<MutationResponse>('saveIntake', payload as unknown as Record<string, unknown>),

  scanSops: (payload: {
    issueKey: string;
    equipmentTag?: string;
    spaceKey?: string;
    autoPin?: boolean;
  }) => safeInvoke<ScanSopsResponse>('scanSops', payload),

  pinSops: (issueKey: string, sops: SopPage[]) =>
    safeInvoke<MutationResponse>('pinSops', { issueKey, sops }),

  toggleChecklistItem: (issueKey: string, itemId: string, completed: boolean) =>
    safeInvoke<MutationResponse>('toggleChecklistItem', { issueKey, itemId, completed }),

  acknowledgeConflict: (issueKey: string, note?: string) =>
    safeInvoke<MutationResponse>('acknowledgeConflict', { issueKey, note }),

  signOffRole: (issueKey: string, role: SignOffRole, note?: string) =>
    safeInvoke<MutationResponse>('signOffRole', { issueKey, role, note }),

  getPlantRegistry: (projectKey: string) =>
    safeInvoke<PlantRegistryResponse>('getPlantRegistry', { projectKey }),

  getConflictBoard: (projectKey: string) =>
    safeInvoke<ConflictBoardResponse>('getConflictBoard', { projectKey }),

  getInvalidatedQueue: (projectKey: string) =>
    safeInvoke<InvalidatedQueueResponse>('getInvalidatedQueue', { projectKey }),

  getProjectSettings: (projectKey: string) =>
    safeInvoke<ProjectConfig>('getProjectSettings', { projectKey }),

  saveProjectSettings: (payload: {
    projectKey: string;
    tagToUnitMap: Record<string, string>;
    roles: { process: string[]; ops: string[]; ehs: string[] };
    confluenceSpaceKey: string;
  }) => safeInvoke<ProjectConfig>('saveProjectSettings', payload),

  getAuditTimeline: (issueKey: string, limit = 100) =>
    safeInvoke<AuditTimelineResponse>('getAuditTimeline', { issueKey, limit }),
};

export async function openExternalUrl(url: string): Promise<void> {
  if (!url) return;
  try {
    await router.open(url);
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export function buildIssueUrl(siteUrl: string | undefined, issueKey: string): string {
  const cleanSite = (siteUrl ?? '').replace(/\/+$/, '');
  return cleanSite ? `${cleanSite}/browse/${issueKey}` : `#${issueKey}`;
}

export function formatDateTime(iso?: string | null): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  return new Date(ts).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function toDateTimeLocalValue(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
