import React, { useEffect, useState } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, Loader2, ShieldAlert, X } from 'lucide-react';
import { resolveUserDisplayName, shortAccountId } from '../lib/users';
import type { RiskTier } from '../types';

export function TierBadge({ tier, size = 'md' }: { tier: RiskTier | number; size?: 'sm' | 'md' }) {
  const styles =
    tier === 3
      ? 'bg-red-100 text-red-900 border-red-300'
      : tier === 2
        ? 'bg-amber-100 text-amber-900 border-amber-300'
        : 'bg-emerald-100 text-emerald-900 border-emerald-300';
  const dot =
    tier === 3 ? 'bg-red-600' : tier === 2 ? 'bg-amber-600' : 'bg-emerald-600';
  const padding = size === 'sm' ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs';

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border font-semibold whitespace-nowrap ${styles} ${padding}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
      Tier {tier}
    </span>
  );
}

export function ReadinessBar({
  score,
  compact = false,
}: {
  score: number;
  compact?: boolean;
}) {
  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  const fill =
    clamped === 100
      ? 'bg-emerald-600'
      : clamped >= 70
        ? 'bg-blue-600'
        : clamped >= 40
          ? 'bg-amber-500'
          : 'bg-red-600';
  const textTone =
    clamped === 100
      ? 'text-emerald-700'
      : clamped >= 70
        ? 'text-blue-700'
        : clamped >= 40
          ? 'text-amber-700'
          : 'text-red-700';

  return (
    <div className={compact ? 'min-w-[110px]' : 'w-full'}>
      <div className="mb-1 flex items-center justify-between text-xs">
        <span className="font-medium text-slate-600">
          {compact ? 'Readiness' : 'Gate Readiness'}
        </span>
        <span className={`font-bold tabular-nums ${textTone}`}>{clamped}%</span>
      </div>
      <div className={`w-full overflow-hidden rounded-full bg-slate-200 ${compact ? 'h-1.5' : 'h-2.5'}`}>
        <div
          className={`h-full rounded-full transition-all duration-300 ${fill}`}
          style={{ width: `${clamped}%` }}
        />
      </div>
    </div>
  );
}

export function StatusPill({
  tone,
  children,
}: {
  tone: 'green' | 'amber' | 'red' | 'slate' | 'blue';
  children: React.ReactNode;
}) {
  const cls: Record<string, string> = {
    green: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    amber: 'bg-amber-50 text-amber-800 border-amber-200',
    red: 'bg-red-50 text-red-800 border-red-200',
    slate: 'bg-slate-100 text-slate-700 border-slate-200',
    blue: 'bg-blue-50 text-blue-800 border-blue-200',
  };
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${cls[tone]}`}
    >
      {children}
    </span>
  );
}

export function ErrorBanner({
  message,
  onDismiss,
  title = 'Action Failed',
}: {
  message: string;
  onDismiss?: () => void;
  title?: string;
}) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2.5 rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-900 shadow-xs"
    >
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
      <div className="min-w-0 flex-1">
        <div className="font-semibold text-red-950">{title}</div>
        <div className="mt-0.5 break-words text-red-800">{message}</div>
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="rounded p-0.5 text-red-500 hover:bg-red-100 hover:text-red-800"
          aria-label="Dismiss error"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

export function NoticeBanner({
  tone = 'info',
  title,
  children,
}: {
  tone?: 'info' | 'warning' | 'success';
  title?: string;
  children: React.ReactNode;
}) {
  const styles =
    tone === 'warning'
      ? 'border-amber-300 bg-amber-50 text-amber-900'
      : tone === 'success'
        ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
        : 'border-blue-200 bg-blue-50 text-blue-900';
  const Icon =
    tone === 'warning' ? AlertTriangle : tone === 'success' ? CheckCircle2 : Info;
  const iconCls =
    tone === 'warning'
      ? 'text-amber-600'
      : tone === 'success'
        ? 'text-emerald-600'
        : 'text-blue-600';

  return (
    <div className={`flex items-start gap-2.5 rounded-lg border p-3 text-xs ${styles}`}>
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconCls}`} />
      <div className="min-w-0 flex-1">
        {title && <div className="font-semibold">{title}</div>}
        <div className={title ? 'mt-0.5' : ''}>{children}</div>
      </div>
    </div>
  );
}

export function LoadingState({ label = 'Loading MOC Gatekeeper data...' }: { label?: string }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-slate-200 bg-white py-12 text-slate-500">
      <Loader2 className="h-6 w-6 animate-spin text-blue-600" />
      <p className="mt-3 text-xs font-medium">{label}</p>
    </div>
  );
}

export function EmptyStateCard({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-white px-6 py-10 text-center">
      <ShieldAlert className="h-7 w-7 text-slate-400" />
      <h3 className="mt-2.5 text-sm font-semibold text-slate-900">{title}</h3>
      <p className="mt-1 max-w-md text-xs text-slate-500">{description}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function UserName({ accountId }: { accountId: string }) {
  const [name, setName] = useState<string>(() => shortAccountId(accountId));

  useEffect(() => {
    let active = true;
    resolveUserDisplayName(accountId).then((resolved) => {
      if (active) setName(resolved);
    });
    return () => {
      active = false;
    };
  }, [accountId]);

  return (
    <span title={`accountId: ${accountId}`} className="font-medium text-slate-800">
      {name}
    </span>
  );
}

export function SectionCard({
  title,
  subtitle,
  icon,
  right,
  children,
}: {
  title: string;
  subtitle?: string;
  icon?: React.ReactNode;
  right?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-slate-200 bg-white shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          {icon && <span className="shrink-0 text-slate-600">{icon}</span>}
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-slate-900">{title}</h2>
            {subtitle && <p className="text-[11px] text-slate-500">{subtitle}</p>}
          </div>
        </div>
        {right && <div className="flex items-center gap-2">{right}</div>}
      </div>
      <div className="p-4">{children}</div>
    </section>
  );
}
