import { useCallback, useEffect, useState } from 'react';
import { Plus, RefreshCw, Save, Settings, Trash2, UserPlus, X } from 'lucide-react';
import { api, formatDateTime } from '../lib/api';
import { searchJiraUsers, type JiraUserSummary } from '../lib/users';
import { ROLE_LABELS, type SignOffRole } from '../types';
import {
  ErrorBanner,
  LoadingState,
  NoticeBanner,
  SectionCard,
  StatusPill,
  UserName,
} from '../components/ui';

interface ProjectSettingsViewProps {
  projectKey: string;
}

interface TagRow {
  id: string;
  tag: string;
  unit: string;
}

const ROLES: SignOffRole[] = ['process', 'ops', 'ehs'];

export function ProjectSettingsView({ projectKey }: ProjectSettingsViewProps) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [spaceKey, setSpaceKey] = useState('SAFETY');
  const [tagRows, setTagRows] = useState<TagRow[]>([]);
  const [roles, setRoles] = useState<Record<SignOffRole, string[]>>({
    process: [],
    ops: [],
    ehs: [],
  });
  const [updatedAt, setUpdatedAt] = useState<string | undefined>();

  // New tag row input
  const [newTag, setNewTag] = useState('');
  const [newUnit, setNewUnit] = useState('');

  // Role accountId / search inputs
  const [roleDrafts, setRoleDrafts] = useState<Record<SignOffRole, string>>({
    process: '',
    ops: '',
    ehs: '',
  });
  const [userResults, setUserResults] = useState<Record<SignOffRole, JiraUserSummary[]>>({
    process: [],
    ops: [],
    ehs: [],
  });

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const cfg = await api.getProjectSettings(projectKey);
      setSpaceKey(cfg.confluenceSpaceKey || 'SAFETY');
      setTagRows(
        Object.entries(cfg.tagToUnitMap || {})
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([tag, unit], idx) => ({ id: `${tag}-${idx}`, tag, unit }))
      );
      setRoles({
        process: cfg.roles?.process ?? [],
        ops: cfg.roles?.ops ?? [],
        ehs: cfg.roles?.ehs ?? [],
      });
      setUpdatedAt(cfg.updatedAt);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load project settings.');
    } finally {
      setLoading(false);
    }
  }, [projectKey]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const handleAddTag = () => {
    const cleanTag = newTag.trim().toUpperCase().replace(/[_\s]+/g, '-');
    const cleanUnit = newUnit.trim();
    if (!cleanTag || !cleanUnit) {
      setError('Provide both an equipment tag and its parent plant unit.');
      return;
    }
    setError(null);
    setTagRows((prev) => [
      ...prev.filter((r) => r.tag.toUpperCase() !== cleanTag),
      { id: `${cleanTag}-${Date.now()}`, tag: cleanTag, unit: cleanUnit },
    ]);
    setNewTag('');
    setNewUnit('');
  };

  const handleRoleSearch = async (role: SignOffRole, query: string) => {
    setRoleDrafts((prev) => ({ ...prev, [role]: query }));
    if (query.trim().length < 2) {
      setUserResults((prev) => ({ ...prev, [role]: [] }));
      return;
    }
    const matches = await searchJiraUsers(query);
    setUserResults((prev) => ({ ...prev, [role]: matches }));
  };

  const addAccountIdToRole = (role: SignOffRole, accountId: string) => {
    const trimmed = accountId.trim();
    if (!trimmed) return;
    setRoles((prev) => ({
      ...prev,
      [role]: prev[role].includes(trimmed) ? prev[role] : [...prev[role], trimmed],
    }));
    setRoleDrafts((prev) => ({ ...prev, [role]: '' }));
    setUserResults((prev) => ({ ...prev, [role]: [] }));
  };

  const removeAccountIdFromRole = (role: SignOffRole, accountId: string) => {
    setRoles((prev) => ({
      ...prev,
      [role]: prev[role].filter((id) => id !== accountId),
    }));
  };

  const handleSave = async () => {
    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      const tagToUnitMap: Record<string, string> = {};
      for (const row of tagRows) {
        const t = row.tag.trim().toUpperCase();
        const u = row.unit.trim();
        if (t && u) tagToUnitMap[t] = u;
      }

      const saved = await api.saveProjectSettings({
        projectKey,
        tagToUnitMap,
        roles,
        confluenceSpaceKey: spaceKey.trim().toUpperCase() || 'SAFETY',
      });

      setSpaceKey(saved.confluenceSpaceKey);
      setTagRows(
        Object.entries(saved.tagToUnitMap)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([tag, unit], idx) => ({ id: `${tag}-${idx}`, tag, unit }))
      );
      setRoles(saved.roles);
      setUpdatedAt(saved.updatedAt);
      setNotice('Project settings saved successfully.');
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Failed to save settings. ADMINISTER_PROJECTS permission is required.'
      );
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <LoadingState label={`Loading MOC settings for project ${projectKey}...`} />;
  }

  return (
    <div className="mx-auto max-w-4xl space-y-5 p-4 text-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Settings className="h-5 w-5 text-blue-700" />
            <h1 className="text-lg font-bold text-slate-900">MOC Gatekeeper Settings</h1>
            <StatusPill tone="slate">{projectKey}</StatusPill>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            Configure equipment-to-unit hierarchy, authorized sign-off accountIds, and Confluence SOP space.
            {updatedAt ? ` Last saved ${formatDateTime(updatedAt)}.` : ''}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={loadSettings}
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Reload
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
        </div>
      </div>

      {error && (
        <ErrorBanner title="Settings Error" message={error} onDismiss={() => setError(null)} />
      )}
      {notice && <NoticeBanner tone="success">{notice}</NoticeBanner>}

      {/* Confluence Space Key */}
      <SectionCard
        title="Confluence Safety Space"
        subtitle="Space key queried for equipment tag SOP matching and version drift checks."
      >
        <div className="flex flex-wrap items-center gap-3">
          <input
            type="text"
            value={spaceKey}
            onChange={(e) => setSpaceKey(e.target.value.toUpperCase())}
            placeholder="SAFETY"
            className="w-full max-w-xs rounded-lg border border-slate-300 px-3 py-1.5 font-mono text-xs uppercase focus:border-blue-600 focus:outline-none"
          />
          <span className="text-[11px] text-slate-500">
            Seeded default: <span className="font-mono font-semibold">SAFETY</span>
          </span>
        </div>
      </SectionCard>

      {/* Equipment Tag-to-Unit Map */}
      <SectionCard
        title="Equipment Tag → Parent Unit Map"
        subtitle="Used to auto-fill intake units and detect same-unit SIMOPS conflicts."
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                <th className="px-3 py-2">Equipment Tag</th>
                <th className="px-3 py-2">Parent Plant Unit</th>
                <th className="w-12 px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {tagRows.map((row) => (
                <tr key={row.id}>
                  <td className="px-3 py-2">
                    <input
                      type="text"
                      value={row.tag}
                      onChange={(e) =>
                        setTagRows((prev) =>
                          prev.map((r) =>
                            r.id === row.id ? { ...r, tag: e.target.value.toUpperCase() } : r
                          )
                        )
                      }
                      className="w-full rounded border border-slate-300 px-2 py-1 font-mono text-xs uppercase focus:border-blue-600 focus:outline-none"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <input
                      type="text"
                      value={row.unit}
                      onChange={(e) =>
                        setTagRows((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, unit: e.target.value } : r))
                        )
                      }
                      className="w-full rounded border border-slate-300 px-2 py-1 text-xs focus:border-blue-600 focus:outline-none"
                    />
                  </td>
                  <td className="px-3 py-2 text-right">
                    <button
                      type="button"
                      onClick={() => setTagRows((prev) => prev.filter((r) => r.id !== row.id))}
                      className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-700"
                      aria-label={`Remove ${row.tag}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-slate-300 bg-slate-50 p-2.5">
          <input
            type="text"
            value={newTag}
            onChange={(e) => setNewTag(e.target.value)}
            placeholder="New Tag (e.g. V-401)"
            className="w-40 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs uppercase focus:border-blue-600 focus:outline-none"
          />
          <input
            type="text"
            value={newUnit}
            onChange={(e) => setNewUnit(e.target.value)}
            placeholder="Parent Unit (e.g. Unit-400 Storage)"
            className="min-w-[200px] flex-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs focus:border-blue-600 focus:outline-none"
          />
          <button
            type="button"
            onClick={handleAddTag}
            className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Mapping
          </button>
        </div>
      </SectionCard>

      {/* Role Assignments */}
      <SectionCard
        title="Authorized Sign-Off Roles (Atlassian accountId)"
        subtitle="Only accountIds are persisted. Leave a role empty to allow any project user (SoD still enforced)."
      >
        <div className="grid gap-4 md:grid-cols-3">
          {ROLES.map((role) => (
            <div key={role} className="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
              <div className="text-xs font-bold text-slate-900">{ROLE_LABELS[role]}</div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {roles[role].length === 0 ? (
                  <span className="text-[11px] italic text-slate-400">Any user permitted</span>
                ) : (
                  roles[role].map((accId) => (
                    <span
                      key={accId}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-0.5 text-[11px]"
                    >
                      <UserName accountId={accId} />
                      <button
                        type="button"
                        onClick={() => removeAccountIdFromRole(role, accId)}
                        className="text-slate-400 hover:text-red-600"
                        aria-label={`Remove ${accId}`}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))
                )}
              </div>

              <div className="relative mt-3">
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={roleDrafts[role]}
                    onChange={(e) => handleRoleSearch(role, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addAccountIdToRole(role, roleDrafts[role]);
                      }
                    }}
                    placeholder="Search user or paste accountId"
                    className="min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] focus:border-blue-600 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => addAccountIdToRole(role, roleDrafts[role])}
                    className="inline-flex items-center justify-center rounded-md border border-slate-300 bg-white px-2 py-1 text-slate-700 hover:bg-slate-100"
                    aria-label={`Add accountId to ${role}`}
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                  </button>
                </div>

                {userResults[role].length > 0 && (
                  <div className="absolute z-10 mt-1 w-full rounded-md border border-slate-200 bg-white py-1 shadow-md">
                    {userResults[role].map((u) => (
                      <button
                        key={u.accountId}
                        type="button"
                        onClick={() => addAccountIdToRole(role, u.accountId)}
                        className="flex w-full flex-col px-2.5 py-1.5 text-left text-[11px] hover:bg-blue-50"
                      >
                        <span className="font-semibold text-slate-900">{u.displayName}</span>
                        <span className="font-mono text-[10px] text-slate-500">{u.accountId}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      </SectionCard>
    </div>
  );
}
