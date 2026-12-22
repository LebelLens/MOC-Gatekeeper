import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  CheckSquare,
  Clock,
  ExternalLink,
  History,
  Lock,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  ShieldX,
  UserCheck,
} from 'lucide-react';
import {
  api,
  buildIssueUrl,
  formatDateTime,
  openExternalUrl,
  toDateTimeLocalValue,
} from '../lib/api';
import {
  CHANGE_TYPE_OPTIONS,
  HAZARD_OPTIONS,
  ROLE_LABELS,
  type AuditEvent,
  type ChangeType,
  type DurationType,
  type IntakeResponse,
  type PinnedSop,
  type SignOffRole,
  type SopPage,
} from '../types';
import {
  EmptyStateCard,
  ErrorBanner,
  LoadingState,
  NoticeBanner,
  ReadinessBar,
  SectionCard,
  StatusPill,
  TierBadge,
  UserName,
} from '../components/ui';

interface IssuePanelViewProps {
  issueKey: string;
  siteUrl?: string;
}

const CLOSED_STATUS_NAMES = new Set(['done', 'closed', 'resolved', 'cancelled', 'canceled']);

export function IssuePanelView({ issueKey, siteUrl }: IssuePanelViewProps) {
  const [data, setData] = useState<IntakeResponse | null>(null);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Intake form state
  const [equipmentTag, setEquipmentTag] = useState('');
  const [parentUnit, setParentUnit] = useState('');
  const [changeType, setChangeType] = useState<ChangeType>('like_for_like');
  const [durationType, setDurationType] = useState<DurationType>('permanent');
  const [expiresLocal, setExpiresLocal] = useState('');
  const [hazardTriggers, setHazardTriggers] = useState<string[]>([]);

  // SOP scan results
  const [scannedSops, setScannedSops] = useState<SopPage[] | null>(null);
  const [scannedSpace, setScannedSpace] = useState<string>('');
  const [selectedPageIds, setSelectedPageIds] = useState<Set<string>>(new Set());

  // Conflict acknowledgement state
  const [ackChecked, setAckChecked] = useState(false);
  const [ackNote, setAckNote] = useState('');

  // Role sign-off note state
  const [signOffNotes, setSignOffNotes] = useState<Record<SignOffRole, string>>({
    process: '',
    ops: '',
    ehs: '',
  });

  // Expandable audit diff items
  const [expandedAuditId, setExpandedAuditId] = useState<string | null>(null);

  const hydrateFormFromRecord = useCallback((res: IntakeResponse) => {
    setEquipmentTag(res.record.equipmentTag || '');
    setParentUnit(res.record.parentUnit || '');
    setChangeType(res.record.changeType || 'like_for_like');
    setDurationType(res.record.durationType || 'permanent');
    setExpiresLocal(toDateTimeLocalValue(res.record.expiresAt));
    setHazardTriggers(res.record.hazardTriggers || []);
    setAckChecked(Boolean(res.record.conflictAck?.acknowledged && !res.hasUnackedConflicts));
    setAckNote(res.record.conflictAck?.note || '');
    setSelectedPageIds(new Set(res.record.pinnedSops.map((s) => s.pageId)));
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [intakeRes, auditRes] = await Promise.all([
        api.getIntake(issueKey),
        api.getAuditTimeline(issueKey, 100),
      ]);
      setData(intakeRes);
      hydrateFormFromRecord(intakeRes);
      setAuditEvents(auditRes.events || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load MOC Gatekeeper panel.');
    } finally {
      setLoading(false);
    }
  }, [issueKey, hydrateFormFromRecord]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const refreshAudit = useCallback(async () => {
    try {
      const auditRes = await api.getAuditTimeline(issueKey, 100);
      setAuditEvents(auditRes.events || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh audit timeline.');
    }
  }, [issueKey]);

  const knownTags = useMemo(
    () => Object.keys(data?.projectConfig.tagToUnitMap ?? {}).sort(),
    [data]
  );

  const knownUnits = useMemo(() => {
    const units = new Set<string>(Object.values(data?.projectConfig.tagToUnitMap ?? {}));
    if (parentUnit.trim()) units.add(parentUnit.trim());
    return Array.from(units).sort();
  }, [data, parentUnit]);

  const isReadOnly = useMemo(() => {
    if (!data) return false;
    return CLOSED_STATUS_NAMES.has((data.issueStatus || '').trim().toLowerCase());
  }, [data]);

  const isTemp = durationType === 'temporary' || changeType === 'temporary_bypass';

  const handleTagChange = (val: string) => {
    setEquipmentTag(val);
    const normalized = val.trim().toUpperCase().replace(/[_\s]+/g, '-');
    const compact = normalized.replace(/-/g, '');
    const map = data?.projectConfig.tagToUnitMap ?? {};
    for (const [k, unit] of Object.entries(map)) {
      if (k.toUpperCase() === normalized || k.toUpperCase().replace(/-/g, '') === compact) {
        setParentUnit(unit);
        break;
      }
    }
  };

  const toggleHazard = (hazard: string) => {
    setHazardTriggers((prev) =>
      prev.includes(hazard) ? prev.filter((h) => h !== hazard) : [...prev, hazard]
    );
  };

  const applyMutation = (mut: {
    record: IntakeResponse['record'];
    conflicts: IntakeResponse['conflicts'];
    requiredRoles: SignOffRole[];
    isExpired?: boolean;
    hasSopDrift?: boolean;
    hasUnackedConflicts?: boolean;
  }) => {
    setData((prev) => {
      if (!prev) return prev;
      const activeKeys = mut.conflicts.map((c) => c.issueKey).sort();
      const ackedSet = new Set(mut.record.conflictAck?.conflictKeys ?? []);
      const computedUnacked =
        mut.conflicts.length > 0 &&
        (!mut.record.conflictAck?.acknowledged || activeKeys.some((k) => !ackedSet.has(k)));
      return {
        ...prev,
        isNew: false,
        record: mut.record,
        conflicts: mut.conflicts,
        requiredRoles: mut.requiredRoles,
        isExpired: mut.isExpired ?? prev.isExpired,
        hasSopDrift: mut.hasSopDrift ?? mut.record.pinnedSops.some((s) => s.drifted),
        hasUnackedConflicts: mut.hasUnackedConflicts ?? computedUnacked,
      };
    });
  };

  const handleSaveIntake = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusyAction('saveIntake');
    try {
      const expiresAtIso =
        isTemp && expiresLocal ? new Date(expiresLocal).toISOString() : null;
      const res = await api.saveIntake({
        issueKey,
        equipmentTag: equipmentTag.trim(),
        parentUnit: parentUnit.trim(),
        changeType,
        durationType,
        expiresAt: expiresAtIso,
        hazardTriggers,
      });
      applyMutation(res);
      setEquipmentTag(res.record.equipmentTag);
      setParentUnit(res.record.parentUnit);
      setNotice(`Intake saved — Tier ${res.record.tier}, Readiness ${res.record.readinessScore}%.`);
      await refreshAudit();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save MOC intake.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleScanSops = async (autoPin = false) => {
    setError(null);
    setNotice(null);
    setBusyAction(autoPin ? 'autoPinSops' : 'scanSops');
    try {
      const res = await api.scanSops({
        issueKey,
        equipmentTag: equipmentTag.trim() || data?.record.equipmentTag,
        spaceKey: data?.projectConfig.confluenceSpaceKey,
        autoPin,
      });
      setScannedSops(res.pages);
      setScannedSpace(res.spaceKey);
      if (autoPin && res.record) {
        setSelectedPageIds(new Set(res.record.pinnedSops.map((s) => s.pageId)));
      } else {
        setSelectedPageIds((prev) => {
          const next = new Set(prev);
          for (const p of res.pages) {
            if (prev.size === 0) next.add(p.pageId);
          }
          return next;
        });
      }
      if (res.record && data) {
        await loadAll();
      }
      if (res.driftedSops.length > 0) {
        setNotice(
          `Found ${res.pages.length} SOP(s) in ${res.spaceKey}. Drift detected on ${res.driftedSops.length} pinned SOP(s).`
        );
      } else {
        setNotice(
          `Scanned ${res.spaceKey} for ${res.normalizedTag}: ${res.pages.length} SOP page(s) matched.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to scan Confluence SOPs.');
    } finally {
      setBusyAction(null);
    }
  };

  const handlePinSelected = async () => {
    if (!scannedSops) return;
    setError(null);
    setNotice(null);
    setBusyAction('pinSops');
    try {
      const chosen = scannedSops.filter((p) => selectedPageIds.has(p.pageId));
      const res = await api.pinSops(issueKey, chosen);
      applyMutation(res);
      setNotice(`Pinned ${chosen.length} SOP version(s).`);
      await refreshAudit();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to pin SOPs.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRepinSingle = async (staleSop: PinnedSop) => {
    if (!data) return;
    setError(null);
    setNotice(null);
    setBusyAction(`repin:${staleSop.pageId}`);
    try {
      // Re-scan to get fresh live metadata for this space/tag.
      const scan = await api.scanSops({
        issueKey,
        equipmentTag: data.record.equipmentTag,
        spaceKey: staleSop.spaceKey,
      });
      const fresh = scan.pages.find((p) => p.pageId === staleSop.pageId);
      const nextList: SopPage[] = data.record.pinnedSops.map((s) =>
        s.pageId === staleSop.pageId
          ? fresh ?? {
              pageId: s.pageId,
              title: s.title,
              version: s.latestVersion ?? s.version,
              spaceKey: s.spaceKey,
              webUrl: s.webUrl,
              lastUpdated: s.lastUpdated,
            }
          : {
              pageId: s.pageId,
              title: s.title,
              version: s.version,
              spaceKey: s.spaceKey,
              webUrl: s.webUrl,
              lastUpdated: s.lastUpdated,
            }
      );
      const res = await api.pinSops(issueKey, nextList);
      applyMutation(res);
      setNotice(`Re-pinned "${staleSop.title}" to latest version. Re-sign affected roles to clear gate.`);
      await refreshAudit();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to re-pin SOP "${staleSop.title}".`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleChecklist = async (itemId: string, nextCompleted: boolean) => {
    setError(null);
    setBusyAction(`check:${itemId}`);
    try {
      const res = await api.toggleChecklistItem(issueKey, itemId, nextCompleted);
      applyMutation(res);
      await refreshAudit();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update checklist item.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleAckConflict = async () => {
    if (!ackChecked) {
      setError('Check the acknowledgement box before submitting SIMOPS confirmation.');
      return;
    }
    setError(null);
    setNotice(null);
    setBusyAction('ackConflict');
    try {
      const res = await api.acknowledgeConflict(issueKey, ackNote);
      applyMutation(res);
      setNotice('SIMOPS conflict acknowledgement recorded.');
      await refreshAudit();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to acknowledge SIMOPS conflicts.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSignOff = async (role: SignOffRole) => {
    setError(null);
    setNotice(null);
    setBusyAction(`sign:${role}`);
    try {
      const res = await api.signOffRole(issueKey, role, signOffNotes[role]);
      applyMutation(res);
      setSignOffNotes((prev) => ({ ...prev, [role]: '' }));
      setNotice(`Signed off as ${ROLE_LABELS[role]}.`);
      await refreshAudit();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Sign-off failed for ${ROLE_LABELS[role]}.`);
    } finally {
      setBusyAction(null);
    }
  };

  if (loading) {
    return <LoadingState label={`Loading safety gates for ${issueKey}...`} />;
  }

  if (!data) {
    return (
      <div className="space-y-3 p-2">
        {error && <ErrorBanner title="Unable to Load Issue Panel" message={error} />}
        <EmptyStateCard
          title="MOC Gatekeeper Unavailable"
          description="No data was returned for this Jira ticket. Retry or check Forge logs."
          action={
            <button
              type="button"
              onClick={loadAll}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry
            </button>
          }
        />
      </div>
    );
  }

  const { record, conflicts, requiredRoles, isNew, isExpired, hasSopDrift, hasUnackedConflicts } =
    data;
  const allRoles: SignOffRole[] = Array.from(new Set([...requiredRoles, 'process', 'ops', 'ehs']));
  const isReporter = Boolean(
    record.reporterAccountId && record.reporterAccountId === data.callerAccountId
  );

  return (
    <div className="space-y-3 p-1 text-slate-900">
      {/* Header Summary Card */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs font-bold text-slate-600">{issueKey}</span>
              <TierBadge tier={record.tier} />
              {record.invalidated && (
                <StatusPill tone="red">
                  <ShieldX className="h-3 w-3" />
                  Approval Invalidated
                </StatusPill>
              )}
              {isExpired && (
                <StatusPill tone="red">
                  <Clock className="h-3 w-3" />
                  Window Expired
                </StatusPill>
              )}
              {hasSopDrift && (
                <StatusPill tone="amber">
                  <AlertTriangle className="h-3 w-3" />
                  SOP Drift
                </StatusPill>
              )}
              {!isNew && record.blockers.length === 0 && (
                <StatusPill tone="green">
                  <ShieldCheck className="h-3 w-3" />
                  Ready for Execution
                </StatusPill>
              )}
              {isReadOnly && (
                <StatusPill tone="slate">
                  <Lock className="h-3 w-3" />
                  Read-Only ({data.issueStatus})
                </StatusPill>
              )}
            </div>
            <h1 className="mt-1.5 text-sm font-bold text-slate-900">
              Industrial MOC &amp; Safety Gatekeeper
            </h1>
            {record.tierReasons.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {record.tierReasons.map((reason, idx) => (
                  <span
                    key={idx}
                    className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-700"
                  >
                    {reason}
                  </span>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={loadAll}
            disabled={busyAction !== null}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busyAction ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        <div className="mt-3">
          <ReadinessBar score={record.readinessScore} />
        </div>

        {record.blockers.length > 0 && (
          <div className="mt-3 rounded-lg border border-red-200 bg-red-50/70 p-2.5">
            <div className="text-[11px] font-bold uppercase tracking-wide text-red-900">
              Gate Blockers ({record.blockers.length})
            </div>
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-red-800">
              {record.blockers.map((b, idx) => (
                <li key={idx}>{b}</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}
      {notice && (
        <NoticeBanner tone="success">{notice}</NoticeBanner>
      )}
      {data.conflictLookupError && (
        <ErrorBanner
          title="SIMOPS Conflict Lookup Error (Fail-Closed)"
          message={data.conflictLookupError}
        />
      )}
      {isNew && (
        <NoticeBanner tone="info" title="Uninitialized MOC Ticket">
          No safety intake record exists yet for <strong>{issueKey}</strong>. Complete the intake
          form below and click <strong>Save Intake</strong> to calculate Risk Tier, generate the
          safety checklist, and unlock SOP scanning.
        </NoticeBanner>
      )}
      {isReadOnly && (
        <NoticeBanner tone="warning" title="Read-Only Mode">
          This ticket is in status <strong>{data.issueStatus}</strong>. Safety records are locked
          for viewing; reopen the ticket in Jira to make edits.
        </NoticeBanner>
      )}

      {/* High-Contrast SIMOPS Conflict Banner */}
      {conflicts.length > 0 && (
        <div className="rounded-xl border-2 border-amber-500 bg-amber-50 p-4 shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
              <div>
                <h2 className="text-sm font-bold text-amber-950">
                  SIMOPS CONFLICT DETECTED ({conflicts.length} Active Overlap
                  {conflicts.length === 1 ? '' : 's'})
                </h2>
                <p className="mt-0.5 text-xs text-amber-900">
                  Concurrent open MOC ticket(s) overlap on the same equipment tag or parent unit.
                  Risk tier is automatically escalated to <strong>Tier 3</strong>.
                </p>
              </div>
            </div>
            {hasUnackedConflicts ? (
              <StatusPill tone="red">Ack Required</StatusPill>
            ) : (
              <StatusPill tone="green">Acknowledged</StatusPill>
            )}
          </div>

          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {conflicts.map((c) => (
              <div
                key={c.issueKey}
                className="flex items-center justify-between gap-2 rounded-lg border border-amber-300 bg-white px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => openExternalUrl(buildIssueUrl(siteUrl, c.issueKey))}
                      className="inline-flex items-center gap-1 font-mono font-bold text-blue-700 hover:underline"
                    >
                      {c.issueKey}
                      <ExternalLink className="h-3 w-3" />
                    </button>
                    <StatusPill tone={c.overlapType === 'same_tag' ? 'red' : 'amber'}>
                      {c.overlapType === 'same_tag' ? 'Same Tag' : 'Same Unit'}
                    </StatusPill>
                  </div>
                  <div className="mt-0.5 truncate text-slate-700">{c.summary || '—'}</div>
                  <div className="mt-0.5 text-[11px] text-slate-500">
                    {c.equipmentTag} · {c.parentUnit} · {c.status}
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div className="mt-3 rounded-lg border border-amber-300 bg-amber-100/60 p-3">
            <label className="flex cursor-pointer items-start gap-2 text-xs font-medium text-amber-950">
              <input
                type="checkbox"
                checked={ackChecked}
                disabled={isReadOnly || isNew}
                onChange={(e) => setAckChecked(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-amber-500 text-amber-700 focus:ring-amber-600"
              />
              <span>
                I confirm SIMOPS coordination has been reviewed with overlapping MOC owners.
              </span>
            </label>
            <div className="mt-2 flex flex-wrap gap-2">
              <input
                type="text"
                value={ackNote}
                disabled={isReadOnly || isNew}
                onChange={(e) => setAckNote(e.target.value)}
                placeholder="Optional coordination note (shift handoff, isolation boundary)..."
                className="min-w-[200px] flex-1 rounded-md border border-amber-300 bg-white px-2.5 py-1.5 text-xs focus:border-amber-600 focus:outline-none"
              />
              <button
                type="button"
                disabled={isReadOnly || isNew || busyAction !== null}
                onClick={handleAckConflict}
                className="rounded-md bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
              >
                {busyAction === 'ackConflict' ? 'Saving...' : 'Acknowledge SIMOPS'}
              </button>
            </div>
            {record.conflictAck?.acknowledged && (
              <div className="mt-2 text-[11px] text-amber-900">
                Last acknowledged by <UserName accountId={record.conflictAck.acknowledgedBy} /> on{' '}
                {formatDateTime(record.conflictAck.acknowledgedAt)}.
              </div>
            )}
          </div>
        </div>
      )}

      {/* Intake Form */}
      <SectionCard
        title="1. Safety Intake & Scope"
        subtitle="Changing scope after sign-off automatically invalidates prior approvals."
        icon={<ShieldCheck className="h-4 w-4" />}
      >
        <form onSubmit={handleSaveIntake} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-700">
                Equipment Tag *
              </label>
              <input
                type="text"
                list="moc-tag-options"
                value={equipmentTag}
                disabled={isReadOnly}
                onChange={(e) => handleTagChange(e.target.value)}
                placeholder="e.g. R-201, C-101, PT-302"
                required
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs uppercase focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
              <datalist id="moc-tag-options">
                {knownTags.map((tag) => (
                  <option key={tag} value={tag} />
                ))}
              </datalist>
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-700">
                Parent Unit *
              </label>
              <input
                type="text"
                list="moc-unit-options"
                value={parentUnit}
                disabled={isReadOnly}
                onChange={(e) => setParentUnit(e.target.value)}
                placeholder="e.g. Unit-200 Reactor Area"
                required
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              />
              <datalist id="moc-unit-options">
                {knownUnits.map((unit) => (
                  <option key={unit} value={unit} />
                ))}
              </datalist>
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-700">
                Change Type *
              </label>
              <select
                value={changeType}
                disabled={isReadOnly}
                onChange={(e) => {
                  const next = e.target.value as ChangeType;
                  setChangeType(next);
                  if (next === 'temporary_bypass') setDurationType('temporary');
                }}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
              >
                {CHANGE_TYPE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-700">
                Duration *
              </label>
              <div className="flex gap-2">
                {(['permanent', 'temporary'] as DurationType[]).map((dur) => (
                  <button
                    key={dur}
                    type="button"
                    disabled={isReadOnly}
                    onClick={() => setDurationType(dur)}
                    className={`flex-1 rounded-lg border px-3 py-1.5 text-xs font-semibold capitalize transition ${
                      durationType === dur
                        ? 'border-blue-600 bg-blue-50 text-blue-800'
                        : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'
                    } disabled:opacity-50`}
                  >
                    {dur}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {isTemp && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3">
              <label className="mb-1 block text-xs font-semibold text-amber-950">
                Temporary Expiration Date &amp; Time *
              </label>
              <input
                type="datetime-local"
                value={expiresLocal}
                disabled={isReadOnly}
                onChange={(e) => setExpiresLocal(e.target.value)}
                required={isTemp}
                className="w-full max-w-xs rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs focus:border-amber-600 focus:outline-none disabled:bg-slate-100"
              />
              {isExpired && (
                <p className="mt-1 text-[11px] font-semibold text-red-700">
                  This temporary window has expired — extend it before signing off or transitioning.
                </p>
              )}
            </div>
          )}

          <div>
            <label className="mb-1.5 block text-xs font-semibold text-slate-700">
              Hazard Triggers
            </label>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {HAZARD_OPTIONS.map((h) => {
                const checked = hazardTriggers.includes(h.value);
                return (
                  <label
                    key={h.value}
                    className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition ${
                      checked
                        ? 'border-red-300 bg-red-50 text-red-950'
                        : 'border-slate-200 bg-slate-50/60 text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={isReadOnly}
                        onChange={() => toggleHazard(h.value)}
                        className="h-3.5 w-3.5 rounded border-slate-300 text-red-600 focus:ring-red-500"
                      />
                      {h.label}
                    </span>
                    <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-500">
                      {h.tierHint}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="submit"
              disabled={isReadOnly || busyAction !== null}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {busyAction === 'saveIntake' ? 'Saving...' : isNew ? 'Save Intake' : 'Update Intake'}
            </button>
          </div>
        </form>
      </SectionCard>

      {/* Matched Confluence SOPs */}
      <SectionCard
        title="2. Confluence SOP Links & Drift Guard"
        subtitle={`Space: ${data.projectConfig.confluenceSpaceKey} · Pinned versions are re-checked on transition`}
        icon={<BookOpen className="h-4 w-4" />}
        right={
          <button
            type="button"
            disabled={isReadOnly || busyAction !== null || (!equipmentTag.trim() && !record.equipmentTag)}
            onClick={() => handleScanSops(false)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <Search className="h-3.5 w-3.5" />
            {busyAction === 'scanSops' ? 'Scanning...' : 'Scan SOPs'}
          </button>
        }
      >
        {record.pinnedSops.length === 0 ? (
          <p className="text-xs text-slate-500">
            No SOPs pinned yet. Click <strong>Scan SOPs</strong> to find Confluence procedures matching{' '}
            <span className="font-mono font-semibold">{equipmentTag || 'your tag'}</span>.
          </p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2">
            {record.pinnedSops.map((sop) => (
              <div
                key={sop.pageId}
                className={`rounded-lg border p-3 ${
                  sop.drifted
                    ? 'border-red-300 bg-red-50/70'
                    : 'border-slate-200 bg-slate-50/60'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => openExternalUrl(sop.webUrl)}
                    className="inline-flex items-start gap-1 text-left text-xs font-semibold text-blue-700 hover:underline"
                  >
                    <span>{sop.title}</span>
                    <ExternalLink className="mt-0.5 h-3 w-3 shrink-0" />
                  </button>
                  {sop.drifted ? (
                    <StatusPill tone="red">
                      Stale v{sop.version} → v{sop.latestVersion ?? '?'}
                    </StatusPill>
                  ) : (
                    <StatusPill tone="green">Current v{sop.version}</StatusPill>
                  )}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                  <span>
                    {sop.spaceKey} · Updated {formatDateTime(sop.lastUpdated)}
                  </span>
                  {sop.drifted && !isReadOnly && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => handleRepinSingle(sop)}
                      className="rounded bg-red-700 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-red-800 disabled:opacity-50"
                    >
                      {busyAction === `repin:${sop.pageId}` ? 'Updating...' : 'Re-pin Latest'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {scannedSops && (
          <div className="mt-3 rounded-lg border border-blue-200 bg-blue-50/60 p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-blue-950">
                Scan Results in {scannedSpace} ({scannedSops.length} page
                {scannedSops.length === 1 ? '' : 's'})
              </div>
              {scannedSops.length > 0 && !isNew && !isReadOnly && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handlePinSelected}
                  className="rounded-md bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {busyAction === 'pinSops' ? 'Pinning...' : `Pin Selected (${selectedPageIds.size})`}
                </button>
              )}
            </div>
            {scannedSops.length === 0 ? (
              <p className="text-xs text-blue-900">
                No Confluence pages matched this equipment tag in space <strong>{scannedSpace}</strong>.
              </p>
            ) : (
              <div className="space-y-1.5">
                {scannedSops.map((p) => {
                  const checked = selectedPageIds.has(p.pageId);
                  return (
                    <label
                      key={p.pageId}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-blue-200 bg-white px-2.5 py-1.5 text-xs"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={isReadOnly || isNew}
                          onChange={() =>
                            setSelectedPageIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(p.pageId)) next.delete(p.pageId);
                              else next.add(p.pageId);
                              return next;
                            })
                          }
                          className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                        />
                        <span className="truncate font-medium text-slate-900">{p.title}</span>
                      </span>
                      <span className="shrink-0 text-[11px] text-slate-500">
                        v{p.version} · {formatDateTime(p.lastUpdated)}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </SectionCard>

      {/* Dynamic Safety Checklist */}
      <SectionCard
        title="3. Dynamic Safety Checklist"
        subtitle={`Generated deterministically for Tier ${record.tier} · ${record.changeType.replace(/_/g, ' ')}`}
        icon={<CheckSquare className="h-4 w-4" />}
        right={
          <StatusPill
            tone={
              record.checklist.length > 0 && record.checklist.every((i) => i.completed)
                ? 'green'
                : 'slate'
            }
          >
            {record.checklist.filter((i) => i.completed).length}/{record.checklist.length} Done
          </StatusPill>
        }
      >
        {isNew || record.checklist.length === 0 ? (
          <p className="text-xs text-slate-500">Save the intake form to generate checklist items.</p>
        ) : (
          <div className="divide-y divide-slate-100">
            {record.checklist.map((item) => (
              <div key={item.id} className="flex items-start justify-between gap-3 py-2">
                <label className="flex cursor-pointer items-start gap-2.5 text-xs">
                  <input
                    type="checkbox"
                    checked={item.completed}
                    disabled={isReadOnly || busyAction !== null}
                    onChange={(e) => handleToggleChecklist(item.id, e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  <div>
                    <div
                      className={`font-medium ${
                        item.completed ? 'text-slate-500 line-through' : 'text-slate-900'
                      }`}
                    >
                      {item.label}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                      <span className="capitalize">{item.category}</span>
                      {item.required && <span className="font-semibold text-red-600">Required</span>}
                      {item.completed && item.completedAt && (
                        <span>
                          · Done by <UserName accountId={item.completedBy ?? ''} /> at{' '}
                          {formatDateTime(item.completedAt)}
                        </span>
                      )}
                    </div>
                  </div>
                </label>
              </div>
            ))}
          </div>
        )}
      </SectionCard>

      {/* Role Sign-Off Matrix */}
      <SectionCard
        title="4. Role Sign-Off Matrix"
        subtitle="Separation of duties enforced server-side (reporter cannot sign EHS; no dual role on Tier 3)."
        icon={<UserCheck className="h-4 w-4" />}
      >
        <div className="grid gap-3 md:grid-cols-3">
          {allRoles.map((role) => {
            const required = requiredRoles.includes(role);
            const signOff = record.signOffs[role];
            const isInvalid = Boolean(
              signOff && (signOff.status === 'INVALIDATED' || signOff.invalidated)
            );
            const isSigned = Boolean(signOff && signOff.accountId && !isInvalid);
            const blockedByReporter = role === 'ehs' && isReporter;

            return (
              <div
                key={role}
                className={`flex flex-col justify-between rounded-lg border p-3 ${
                  isInvalid
                    ? 'border-red-300 bg-red-50/70'
                    : isSigned
                      ? 'border-emerald-300 bg-emerald-50/60'
                      : required
                        ? 'border-slate-300 bg-white'
                        : 'border-slate-200 bg-slate-50/60 opacity-75'
                }`}
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-900">{ROLE_LABELS[role]}</span>
                    {isInvalid ? (
                      <StatusPill tone="red">Invalidated</StatusPill>
                    ) : isSigned ? (
                      <StatusPill tone="green">
                        <CheckCircle2 className="h-3 w-3" />
                        Signed
                      </StatusPill>
                    ) : (
                      <StatusPill tone={required ? 'amber' : 'slate'}>
                        {required ? 'Pending' : 'Optional'}
                      </StatusPill>
                    )}
                  </div>

                  {signOff?.accountId && (
                    <div className="mt-2 space-y-0.5 text-[11px] text-slate-600">
                      <div>
                        By <UserName accountId={signOff.accountId} />
                      </div>
                      <div>{formatDateTime(signOff.signedAt)}</div>
                      {signOff.note && (
                        <div className="italic text-slate-500">&ldquo;{signOff.note}&rdquo;</div>
                      )}
                    </div>
                  )}

                  {isInvalid && signOff?.invalidatedReason && (
                    <div className="mt-2 rounded border border-red-200 bg-white p-1.5 text-[11px] font-medium text-red-800">
                      {signOff.invalidatedReason}
                    </div>
                  )}

                  {blockedByReporter && required && (
                    <p className="mt-2 text-[11px] font-medium text-amber-800">
                      SoD: You are the reporter of {issueKey} and cannot sign EHS.
                    </p>
                  )}
                </div>

                <div className="mt-3 space-y-1.5">
                  <input
                    type="text"
                    value={signOffNotes[role]}
                    disabled={isReadOnly || isNew || !required}
                    onChange={(e) =>
                      setSignOffNotes((prev) => ({ ...prev, [role]: e.target.value }))
                    }
                    placeholder="Optional approval note..."
                    className="w-full rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] focus:border-blue-600 focus:outline-none disabled:bg-slate-100"
                  />
                  <button
                    type="button"
                    disabled={
                      isReadOnly ||
                      isNew ||
                      !required ||
                      busyAction !== null ||
                      hasSopDrift ||
                      isExpired
                    }
                    onClick={() => handleSignOff(role)}
                    className="w-full rounded-md bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-40"
                  >
                    {busyAction === `sign:${role}`
                      ? 'Signing...'
                      : isInvalid
                        ? 'Re-Sign Approval'
                        : isSigned
                          ? 'Update Sign-Off'
                          : 'Sign Off'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </SectionCard>

      {/* Append-Only Audit Timeline */}
      <SectionCard
        title="5. Audit Timeline"
        subtitle={`${auditEvents.length} immutable event(s) stored in @forge/kvs`}
        icon={<History className="h-4 w-4" />}
      >
        {auditEvents.length === 0 ? (
          <p className="text-xs text-slate-500">No audit events recorded yet.</p>
        ) : (
          <ol className="relative space-y-2.5 border-l border-slate-200 pl-4">
            {auditEvents.map((ev) => {
              const isDanger =
                ev.eventType.includes('INVALIDATED') ||
                ev.eventType.includes('DRIFT') ||
                ev.eventType.includes('BLOCKED');
              const isGood =
                ev.eventType.includes('PASSED') || ev.eventType.includes('SIGNED_OFF');
              const expanded = expandedAuditId === ev.key;

              return (
                <li key={ev.key} className="relative">
                  <span
                    className={`absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full border-2 border-white ${
                      isDanger ? 'bg-red-600' : isGood ? 'bg-emerald-600' : 'bg-blue-600'
                    }`}
                  />
                  <div className="rounded-lg border border-slate-100 bg-slate-50/70 px-3 py-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <StatusPill tone={isDanger ? 'red' : isGood ? 'green' : 'blue'}>
                        {ev.eventType}
                      </StatusPill>
                      <span className="text-[11px] text-slate-500">
                        {formatDateTime(ev.timestamp)}
                      </span>
                    </div>
                    <p className="mt-1 text-slate-800">{ev.summary}</p>
                    <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                      <span>
                        Actor: <UserName accountId={ev.actorAccountId} />
                      </span>
                      {ev.metadata && (
                        <button
                          type="button"
                          onClick={() => setExpandedAuditId(expanded ? null : ev.key)}
                          className="font-medium text-blue-700 hover:underline"
                        >
                          {expanded ? 'Hide details' : 'View details'}
                        </button>
                      )}
                    </div>
                    {expanded && ev.metadata && (
                      <pre className="mt-2 max-h-40 overflow-auto rounded bg-slate-900 p-2 text-[10px] text-slate-100">
                        {JSON.stringify(ev.metadata, null, 2)}
                      </pre>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </SectionCard>
    </div>
  );
}
