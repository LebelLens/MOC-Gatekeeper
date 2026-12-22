import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  ExternalLink,
  Factory,
  Filter,
  Layers,
  RefreshCw,
  ShieldAlert,
  ShieldX,
} from 'lucide-react';
import { api, buildIssueUrl, formatDateTime, openExternalUrl } from '../lib/api';
import type {
  ConflictBoardResponse,
  InvalidatedQueueResponse,
  PlantRegistryResponse,
} from '../types';
import {
  EmptyStateCard,
  ErrorBanner,
  LoadingState,
  ReadinessBar,
  StatusPill,
  TierBadge,
} from '../components/ui';

interface ProjectPageViewProps {
  projectKey: string;
  siteUrl?: string;
}

type BoardTab = 'registry' | 'conflicts' | 'invalidated';

export function ProjectPageView({ projectKey, siteUrl }: ProjectPageViewProps) {
  const [tab, setTab] = useState<BoardTab>('registry');
  const [registry, setRegistry] = useState<PlantRegistryResponse | null>(null);
  const [conflicts, setConflicts] = useState<ConflictBoardResponse | null>(null);
  const [invalidated, setInvalidated] = useState<InvalidatedQueueResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Registry filters
  const [search, setSearch] = useState('');
  const [tierFilter, setTierFilter] = useState<'all' | '1' | '2' | '3'>('all');
  const [flagFilter, setFlagFilter] = useState<'all' | 'conflicts' | 'invalidated' | 'uninitialized'>(
    'all'
  );

  const loadBoard = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [regRes, confRes, invRes] = await Promise.all([
        api.getPlantRegistry(projectKey),
        api.getConflictBoard(projectKey),
        api.getInvalidatedQueue(projectKey),
      ]);
      setRegistry(regRes);
      setConflicts(confRes);
      setInvalidated(invRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Plant Risk Control Board.');
    } finally {
      setLoading(false);
    }
  }, [projectKey]);

  useEffect(() => {
    loadBoard();
  }, [loadBoard]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (registry?.rows ?? []).filter((row) => {
      if (tierFilter !== 'all' && String(row.tier) !== tierFilter) return false;
      if (flagFilter === 'conflicts' && row.conflictCount === 0) return false;
      if (flagFilter === 'invalidated' && !row.invalidated && !row.isExpired && !row.hasSopDrift)
        return false;
      if (flagFilter === 'uninitialized' && row.hasIntake) return false;
      if (!q) return true;
      return (
        row.issueKey.toLowerCase().includes(q) ||
        row.summary.toLowerCase().includes(q) ||
        row.equipmentTag.toLowerCase().includes(q) ||
        row.parentUnit.toLowerCase().includes(q) ||
        row.status.toLowerCase().includes(q)
      );
    });
  }, [registry, search, tierFilter, flagFilter]);

  if (loading) {
    return <LoadingState label={`Loading Plant Risk Control Board for ${projectKey}...`} />;
  }

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-4 text-slate-900">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Factory className="h-5 w-5 text-blue-700" />
            <h1 className="text-lg font-bold text-slate-900">
              Plant Risk Control Board
            </h1>
            <StatusPill tone="slate">{projectKey}</StatusPill>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            Active MOC changes, real-time unit SIMOPS conflict detection, and invalidated approval queue.
          </p>
        </div>
        <button
          type="button"
          onClick={loadBoard}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh Board
        </button>
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      {/* Summary Metric Cards */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard
          label="Open MOCs"
          value={registry?.totalActive ?? 0}
          icon={<Layers className="h-4 w-4 text-blue-600" />}
          accent="border-blue-200 bg-white"
        />
        <MetricCard
          label="Critical Tier 3"
          value={registry?.tier3Count ?? 0}
          icon={<AlertOctagon className="h-4 w-4 text-red-600" />}
          accent={
            (registry?.tier3Count ?? 0) > 0
              ? 'border-red-300 bg-red-50/40'
              : 'border-slate-200 bg-white'
          }
        />
        <MetricCard
          label="Active Conflicts"
          value={registry?.conflictingCount ?? 0}
          icon={<AlertTriangle className="h-4 w-4 text-amber-600" />}
          accent={
            (registry?.conflictingCount ?? 0) > 0
              ? 'border-amber-300 bg-amber-50/40'
              : 'border-slate-200 bg-white'
          }
        />
        <MetricCard
          label="Invalidated Approvals"
          value={invalidated?.count ?? 0}
          icon={<ShieldX className="h-4 w-4 text-rose-600" />}
          accent={
            (invalidated?.count ?? 0) > 0
              ? 'border-rose-300 bg-rose-50/40'
              : 'border-slate-200 bg-white'
          }
        />
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-1 border-b border-slate-200">
        {(
          [
            { id: 'registry', label: `Active Changes Registry (${registry?.totalActive ?? 0})` },
            {
              id: 'conflicts',
              label: `Unit SIMOPS Conflict Board (${conflicts?.conflictingUnits ?? 0} conflicting)`,
            },
            { id: 'invalidated', label: `Invalidated Approvals Queue (${invalidated?.count ?? 0})` },
          ] as Array<{ id: BoardTab; label: string }>
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={`border-b-2 px-3.5 py-2 text-xs font-semibold transition ${
              tab === item.id
                ? 'border-blue-600 text-blue-700'
                : 'border-transparent text-slate-600 hover:border-slate-300 hover:text-slate-900'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Tab 1: Active Changes Registry */}
      {tab === 'registry' && (
        <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[220px] flex-1">
              <Filter className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search key, tag (R-201, C-101, B-04), unit, status..."
                className="w-full rounded-lg border border-slate-300 py-1.5 pl-8 pr-3 text-xs focus:border-blue-600 focus:outline-none"
              />
            </div>
            <select
              value={tierFilter}
              onChange={(e) => setTierFilter(e.target.value as typeof tierFilter)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs focus:border-blue-600 focus:outline-none"
            >
              <option value="all">All Tiers</option>
              <option value="3">Tier 3 Only</option>
              <option value="2">Tier 2 Only</option>
              <option value="1">Tier 1 Only</option>
            </select>
            <select
              value={flagFilter}
              onChange={(e) => setFlagFilter(e.target.value as typeof flagFilter)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs focus:border-blue-600 focus:outline-none"
            >
              <option value="all">All States</option>
              <option value="conflicts">With SIMOPS Conflicts</option>
              <option value="invalidated">Invalidated / Expired / Drift</option>
              <option value="uninitialized">Missing Intake</option>
            </select>
          </div>

          {filteredRows.length === 0 ? (
            <EmptyStateCard
              title="No Matching MOC Tickets"
              description="Adjust your search or filter criteria, or create an MOC issue in Jira."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    <th className="px-3 py-2">Issue</th>
                    <th className="px-3 py-2">Tag / Unit</th>
                    <th className="px-3 py-2">Tier</th>
                    <th className="px-3 py-2">Readiness</th>
                    <th className="px-3 py-2">Flags</th>
                    <th className="px-3 py-2">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredRows.map((row) => (
                    <tr key={row.issueKey} className="hover:bg-slate-50/70">
                      <td className="px-3 py-2.5 align-top">
                        <button
                          type="button"
                          onClick={() => openExternalUrl(buildIssueUrl(siteUrl, row.issueKey))}
                          className="inline-flex items-center gap-1 font-mono font-bold text-blue-700 hover:underline"
                        >
                          {row.issueKey}
                          <ExternalLink className="h-3 w-3" />
                        </button>
                        <div className="max-w-[260px] truncate text-slate-600">{row.summary}</div>
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        {row.equipmentTag ? (
                          <>
                            <div className="font-mono font-semibold text-slate-900">
                              {row.equipmentTag}
                            </div>
                            <div className="text-[11px] text-slate-500">{row.parentUnit}</div>
                          </>
                        ) : (
                          <StatusPill tone="slate">Intake Pending</StatusPill>
                        )}
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <TierBadge tier={row.tier} size="sm" />
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <ReadinessBar score={row.readinessScore} compact />
                        <div className="mt-0.5 text-[10px] text-slate-500">
                          {row.blockerCount} blocker{row.blockerCount === 1 ? '' : 's'}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <div className="flex flex-wrap gap-1">
                          {row.conflictCount > 0 && (
                            <StatusPill tone="amber">{row.conflictCount} SIMOPS</StatusPill>
                          )}
                          {row.invalidated && <StatusPill tone="red">Invalidated</StatusPill>}
                          {row.hasSopDrift && <StatusPill tone="red">SOP Drift</StatusPill>}
                          {row.isExpired && <StatusPill tone="red">Expired</StatusPill>}
                          {row.conflictCount === 0 &&
                            !row.invalidated &&
                            !row.hasSopDrift &&
                            !row.isExpired &&
                            row.blockerCount === 0 && <StatusPill tone="green">Ready</StatusPill>}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top text-slate-700">{row.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Tab 2: Unit SIMOPS Conflict Board */}
      {tab === 'conflicts' && (
        <div>
          {(conflicts?.groups ?? []).length === 0 ? (
            <EmptyStateCard
              title="No Active MOCs With Equipment Units"
              description="Save safety intake records on open MOC tickets to populate the unit SIMOPS conflict board."
            />
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {conflicts!.groups.map((group) => (
                <div
                  key={group.parentUnit}
                  className={`rounded-xl border p-4 shadow-xs ${
                    group.hasConflict
                      ? 'border-amber-400 bg-amber-50/40'
                      : 'border-slate-200 bg-white'
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-slate-900">{group.parentUnit}</h3>
                      <p className="text-[11px] text-slate-600">
                        {group.issueCount} active MOC ticket{group.issueCount === 1 ? '' : 's'}
                      </p>
                    </div>
                    {group.hasConflict ? (
                      <StatusPill tone="amber">
                        <AlertTriangle className="h-3 w-3" />
                        SIMOPS Conflict
                      </StatusPill>
                    ) : (
                      <StatusPill tone="green">Clear</StatusPill>
                    )}
                  </div>

                  {group.sameTagCollisions.length > 0 && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] font-semibold text-red-800">
                        Same-tag collision:
                      </span>
                      {group.sameTagCollisions.map((tag) => (
                        <StatusPill key={tag} tone="red">
                          {tag}
                        </StatusPill>
                      ))}
                    </div>
                  )}

                  <div className="mt-3 space-y-2">
                    {group.tickets.map((t) => (
                      <div
                        key={t.issueKey}
                        className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openExternalUrl(buildIssueUrl(siteUrl, t.issueKey))}
                              className="inline-flex items-center gap-1 font-mono font-bold text-blue-700 hover:underline"
                            >
                              {t.issueKey}
                              <ExternalLink className="h-3 w-3" />
                            </button>
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-800">
                              {t.equipmentTag}
                            </span>
                            <TierBadge tier={t.tier} size="sm" />
                          </div>
                          <div className="mt-0.5 truncate text-slate-600">{t.summary || '—'}</div>
                        </div>
                        <div className="shrink-0 text-right">
                          <div className="font-bold tabular-nums text-slate-800">
                            {t.readinessScore}%
                          </div>
                          <div className="text-[10px] text-slate-500">{t.status}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Invalidated Approvals Queue */}
      {tab === 'invalidated' && (
        <div>
          {(invalidated?.items ?? []).length === 0 ? (
            <EmptyStateCard
              title="Zero Invalidated Approvals"
              description="All tracked MOC approvals are current with no detected SOP drift or expired temporary windows."
            />
          ) : (
            <div className="space-y-3">
              {invalidated!.items.map((item) => (
                <div
                  key={item.issueKey}
                  className="rounded-xl border border-red-300 bg-white p-4 shadow-xs"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <ShieldAlert className="h-4 w-4 text-red-600" />
                        <button
                          type="button"
                          onClick={() => openExternalUrl(buildIssueUrl(siteUrl, item.issueKey))}
                          className="inline-flex items-center gap-1 font-mono text-sm font-bold text-blue-700 hover:underline"
                        >
                          {item.issueKey}
                          <ExternalLink className="h-3.5 w-3.5" />
                        </button>
                        <TierBadge tier={item.tier} size="sm" />
                        <span className="font-mono text-xs text-slate-600">
                          {item.equipmentTag} · {item.parentUnit}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-700">{item.summary || '—'}</p>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {item.isExpired && <StatusPill tone="red">Expired Window</StatusPill>}
                      {item.driftedSops.length > 0 && (
                        <StatusPill tone="red">{item.driftedSops.length} Drifted SOP</StatusPill>
                      )}
                      {item.invalidatedRoles.map((role) => (
                        <StatusPill key={role} tone="amber">
                          Re-sign: {role}
                        </StatusPill>
                      ))}
                    </div>
                  </div>
                  {item.reasons.length > 0 && (
                    <ul className="mt-2 list-disc space-y-0.5 rounded-lg bg-red-50 p-2.5 pl-6 text-xs text-red-900">
                      {item.reasons.map((r, idx) => (
                        <li key={idx}>{r}</li>
                      ))}
                    </ul>
                  )}
                  <div className="mt-2 text-[11px] text-slate-500">
                    Last updated {formatDateTime(item.updatedAt)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function MetricCard({
  label,
  value,
  icon,
  accent,
}: {
  label: string;
  value: number;
  icon: React.ReactNode;
  accent: string;
}) {
  return (
    <div className={`rounded-xl border p-4 shadow-xs ${accent}`}>
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-slate-600">{label}</span>
        {icon}
      </div>
      <div className="mt-2 text-2xl font-bold tabular-nums text-slate-900">{value}</div>
    </div>
  );
}
