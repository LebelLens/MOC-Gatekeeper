// Pure, deterministic risk engine for Management of Change (MOC) evaluations.
// Zero network calls, zero KVS calls, and zero LLM calls so results are reproducible
// across the issue panel UI, workflow validator, event triggers, and Rovo/MCP actions.

import {
  ChangeType,
  ChecklistItem,
  DurationType,
  RiskEvaluationInput,
  RiskEvaluationResult,
  RiskTier,
  ROLE_LABELS,
  SignOffRole,
  SimopsConflict,
} from './types';

// Hazard triggers that immediately elevate an MOC to Tier 3 (highest risk).
const TIER_3_HAZARDS = new Set<string>([
  'high_pressure',
  'toxic_flammable',
  'safety_interlock_bypass',
  'confined_space_hot_work',
  'relief_system_change',
]);

// Hazard triggers that elevate an MOC to at least Tier 2.
const TIER_2_HAZARDS = new Set<string>([
  'alarm_setpoint_change',
  'controls_software_change',
]);

const HAZARD_LABELS: Record<string, string> = {
  high_pressure: 'High-pressure system exposure',
  toxic_flammable: 'Toxic or flammable media handling',
  safety_interlock_bypass: 'Safety interlock / SIS bypass',
  confined_space_hot_work: 'Confined space or hot work required',
  relief_system_change: 'Pressure relief / flare system modification',
  alarm_setpoint_change: 'Alarm setpoint or trip limit adjustment',
  controls_software_change: 'DCS / PLC / control logic modification',
};

export function getRequiredRoles(tier: RiskTier): SignOffRole[] {
  if (tier === 3) {
    return ['process', 'ops', 'ehs'];
  }
  if (tier === 2) {
    return ['process', 'ops'];
  }
  return ['ops'];
}

export function isTemporaryChange(changeType: ChangeType, durationType: DurationType): boolean {
  return durationType === 'temporary' || changeType === 'temporary_bypass';
}

export function isTemporaryWindowExpired(
  changeType: ChangeType,
  durationType: DurationType,
  expiresAt: string | null,
  nowMs: number
): boolean {
  if (!isTemporaryChange(changeType, durationType)) {
    return false;
  }
  if (!expiresAt) {
    return false;
  }
  const expiresMs = Date.parse(expiresAt);
  if (Number.isNaN(expiresMs)) {
    return true;
  }
  return expiresMs <= nowMs;
}

/**
 * Deterministically calculates Risk Tier (1, 2, or 3) and explains every escalation rule.
 * Any open/active SIMOPS conflict on the same equipmentTag or parentUnit forces Tier 3.
 */
export function calculateRiskTier(params: {
  changeType: ChangeType;
  durationType: DurationType;
  expiresAt: string | null;
  hazardTriggers: string[];
  conflicts: SimopsConflict[];
  nowMs?: number;
}): { tier: RiskTier; tierReasons: string[] } {
  const { changeType, durationType, expiresAt, hazardTriggers, conflicts } = params;
  const nowMs = params.nowMs ?? Date.now();
  const normalizedHazards = Array.from(
    new Set(hazardTriggers.map((h) => h.trim().toLowerCase()).filter(Boolean))
  );

  let tier: RiskTier = 1;
  const reasons: string[] = [];

  const elevate = (nextTier: RiskTier, reason: string) => {
    if (nextTier > tier) {
      tier = nextTier;
    }
    reasons.push(reason);
  };

  // Evaluate change type baseline.
  if (changeType === 'permanent_mod') {
    elevate(2, 'Permanent plant/equipment modification requires engineering review (Tier 2+).');
  } else if (changeType === 'process_condition') {
    elevate(2, 'Operating envelope or process condition change requires technical review (Tier 2+).');
  } else if (changeType === 'software_logic') {
    elevate(2, 'Control software or logic change requires process and operations verification (Tier 2+).');
  } else if (changeType === 'temporary_bypass') {
    elevate(2, 'Temporary bypass introduces degraded barrier state (Tier 2+).');
  } else {
    reasons.push('Baseline like-for-like or procedure update starts at Tier 1.');
  }

  // Evaluate temporary duration rules.
  if (isTemporaryChange(changeType, durationType)) {
    elevate(2, 'Temporary change requires an active expiration window and closeout tracking.');
    if (!expiresAt) {
      elevate(3, 'Temporary change is missing a mandatory expiration date (escalated to Tier 3).');
    } else if (isTemporaryWindowExpired(changeType, durationType, expiresAt, nowMs)) {
      elevate(3, 'Temporary change window has expired and requires re-approval (escalated to Tier 3).');
    }
  }

  // Evaluate hazard triggers.
  const tier3Hits = normalizedHazards.filter((h) => TIER_3_HAZARDS.has(h));
  const tier2Hits = normalizedHazards.filter((h) => TIER_2_HAZARDS.has(h));

  if (tier3Hits.length > 0) {
    const labels = tier3Hits.map((h) => HAZARD_LABELS[h] ?? h).join(', ');
    elevate(3, `Critical hazard trigger(s) detected: ${labels} (Tier 3).`);
  }

  if (tier2Hits.length > 0) {
    const labels = tier2Hits.map((h) => HAZARD_LABELS[h] ?? h).join(', ');
    elevate(2, `Elevated hazard trigger(s) detected: ${labels} (Tier 2+).`);
  }

  // Two or more combined hazards always escalate to Tier 3.
  if (normalizedHazards.length >= 2) {
    elevate(3, `Multiple hazard triggers active (${normalizedHazards.length}) escalate review to Tier 3.`);
  }

  // Temporary bypass combined with any hazard trigger escalates to Tier 3.
  if (isTemporaryChange(changeType, durationType) && normalizedHazards.length > 0) {
    elevate(3, 'Temporary change combined with active hazard trigger(s) escalates to Tier 3.');
  }

  // Dynamic SIMOPS escalation when another open/active MOC overlaps on tag or unit.
  if (conflicts.length > 0) {
    const conflictSummary = conflicts
      .map((c) => `${c.issueKey} (${c.overlapType === 'same_tag' ? `tag ${c.equipmentTag}` : `unit ${c.parentUnit}`})`)
      .join(', ');
    elevate(3, `Dynamic SIMOPS escalation to Tier 3 due to active overlap with: ${conflictSummary}.`);
  }

  return { tier, tierReasons: Array.from(new Set(reasons)) };
}

/**
 * Generates the deterministic checklist for the calculated Tier and changeType while
 * preserving completion state for any checklist items already stored on the record.
 */
export function generateChecklist(
  tier: RiskTier,
  changeType: ChangeType,
  existingChecklist: ChecklistItem[] = [],
  hasConflicts = false
): ChecklistItem[] {
  const existingById = new Map<string, ChecklistItem>();
  for (const item of existingChecklist) {
    existingById.set(item.id, item);
  }

  const template: Array<Omit<ChecklistItem, 'completed' | 'completedBy' | 'completedAt'>> = [
    {
      id: 'scope-verified',
      label: 'Confirm equipment tag, affected unit, and change scope boundaries',
      category: 'engineering',
      required: true,
    },
    {
      id: 'sop-reviewed',
      label: 'Verify linked Confluence SOP(s) match the current approved version',
      category: 'sop',
      required: true,
    },
    {
      id: 'isolation-ready',
      label: 'Verify isolation / LOTO readiness and safe operating limits',
      category: 'operations',
      required: true,
    },
  ];

  if (tier >= 2) {
    template.push(
      {
        id: 'process-hazard-review',
        label: 'Complete deterministic process hazard screening (What-If / checklist)',
        category: 'engineering',
        required: true,
      },
      {
        id: 'pssr-operator-briefing',
        label: 'Confirm Pre-Startup Safety Review (PSSR) and operator briefing plan',
        category: 'operations',
        required: true,
      }
    );
  }

  if (tier === 3) {
    template.push(
      {
        id: 'ehs-mitigation-plan',
        label: 'Document EHS risk mitigations, PPE requirements, and emergency response',
        category: 'ehs',
        required: true,
      },
      {
        id: 'independent-safety-review',
        label: 'Complete independent safety engineering verification prior to execution',
        category: 'ehs',
        required: true,
      }
    );
  }

  if (changeType === 'temporary_bypass') {
    template.push(
      {
        id: 'compensating-measures',
        label: 'Establish compensating monitoring measures for the bypassed barrier',
        category: 'ehs',
        required: true,
      },
      {
        id: 'bypass-restoration-plan',
        label: 'Document step-by-step restoration plan prior to temporary window expiry',
        category: 'closeout',
        required: true,
      }
    );
  }

  if (changeType === 'software_logic') {
    template.push({
      id: 'logic-backup-test',
      label: 'Archive current DCS/PLC logic backup and verify offline test results',
      category: 'engineering',
      required: true,
    });
  }

  if (changeType === 'permanent_mod') {
    template.push({
      id: 'redline-pid-update',
      label: 'Attach P&ID / engineering drawing redlines and asset register update plan',
      category: 'engineering',
      required: true,
    });
  }

  if (changeType === 'process_condition') {
    template.push({
      id: 'operating-limits-check',
      label: 'Validate metallurgy, pressure, and temperature envelope limits',
      category: 'engineering',
      required: true,
    });
  }

  if (hasConflicts) {
    template.push({
      id: 'simops-coordination-brief',
      label: 'Conduct SIMOPS coordination briefing across all overlapping MOC owners',
      category: 'simops',
      required: true,
    });
  }

  return template.map((def) => {
    const prev = existingById.get(def.id);
    return {
      ...def,
      completed: Boolean(prev?.completed),
      ...(prev?.completedBy ? { completedBy: prev.completedBy } : {}),
      ...(prev?.completedAt ? { completedAt: prev.completedAt } : {}),
    };
  });
}

/**
 * Full deterministic evaluation returning tier, reasons, required roles, merged checklist,
 * readinessScore (0-100), and the exact blockers[] array used by UI and workflow gate.
 */
export function evaluateReadiness(input: RiskEvaluationInput): RiskEvaluationResult {
  const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
  const effectiveNowMs = Number.isNaN(nowMs) ? Date.now() : nowMs;

  const { tier, tierReasons } = calculateRiskTier({
    changeType: input.changeType,
    durationType: input.durationType,
    expiresAt: input.expiresAt,
    hazardTriggers: input.hazardTriggers,
    conflicts: input.conflicts,
    nowMs: effectiveNowMs,
  });

  const requiredRoles = getRequiredRoles(tier);
  const checklist = generateChecklist(
    tier,
    input.changeType,
    input.checklist,
    input.conflicts.length > 0
  );

  const blockers: string[] = [];

  // 1. Intake completeness (15 pts)
  const intakeMissing: string[] = [];
  if (!input.equipmentTag || !input.equipmentTag.trim()) intakeMissing.push('equipmentTag');
  if (!input.parentUnit || !input.parentUnit.trim()) intakeMissing.push('parentUnit');
  if (!input.changeType) intakeMissing.push('changeType');
  if (!input.durationType) intakeMissing.push('durationType');

  let intakeScore = 15;
  if (intakeMissing.length > 0) {
    intakeScore = Math.max(0, 15 - intakeMissing.length * 5);
    blockers.push(`Missing required intake fields: ${intakeMissing.join(', ')}.`);
  }

  // 2. Temporary expiration window (10 pts)
  let windowScore = 10;
  let isExpired = false;
  if (isTemporaryChange(input.changeType, input.durationType)) {
    if (!input.expiresAt) {
      windowScore = 0;
      blockers.push('Temporary change requires an expiration timestamp (expiresAt).');
    } else if (Number.isNaN(Date.parse(input.expiresAt))) {
      windowScore = 0;
      isExpired = true;
      blockers.push(`Temporary change expiration date "${input.expiresAt}" is invalid.`);
    } else if (Date.parse(input.expiresAt) <= effectiveNowMs) {
      windowScore = 0;
      isExpired = true;
      blockers.push(`Temporary change window expired on ${input.expiresAt}.`);
    }
  }

  // 3. Pinned SOPs & drift check (15 pts)
  let sopScore = 15;
  const driftedSops = input.pinnedSops.filter((s) => s.drifted);
  const hasSopDrift = driftedSops.length > 0;
  if (hasSopDrift) {
    sopScore = 0;
    const names = driftedSops
      .map((s) => `${s.title} (pinned v${s.version}, latest v${s.latestVersion ?? '?'})`)
      .join(', ');
    blockers.push(`SOP version drift detected — re-pin required: ${names}.`);
  } else if (input.pinnedSops.length === 0) {
    if (tier >= 2) {
      sopScore = 0;
      blockers.push(`At least one Confluence SOP must be scanned and pinned for Tier ${tier} changes.`);
    } else {
      sopScore = 8;
    }
  }

  // 4. SIMOPS conflict acknowledgement (15 pts)
  let simopsScore = 15;
  let hasUnackedConflicts = false;
  if (input.conflicts.length > 0) {
    const activeKeys = input.conflicts.map((c) => c.issueKey).sort();
    const ackedSet = new Set(input.conflictAck?.conflictKeys ?? []);
    const unackedKeys = activeKeys.filter((k) => !ackedSet.has(k));

    if (!input.conflictAck?.acknowledged || unackedKeys.length > 0) {
      simopsScore = 0;
      hasUnackedConflicts = true;
      const missingList = unackedKeys.length > 0 ? unackedKeys.join(', ') : activeKeys.join(', ');
      blockers.push(`Active SIMOPS conflict(s) require acknowledgement: ${missingList}.`);
    }
  }

  // 5. Required checklist completion (20 pts)
  const requiredItems = checklist.filter((item) => item.required);
  const completedRequired = requiredItems.filter((item) => item.completed);
  const checklistRatio =
    requiredItems.length === 0 ? 1 : completedRequired.length / requiredItems.length;
  const checklistScore = Math.round(checklistRatio * 20);
  if (completedRequired.length < requiredItems.length) {
    const pendingCount = requiredItems.length - completedRequired.length;
    blockers.push(
      `Checklist incomplete: ${pendingCount} required item(s) remaining (${completedRequired.length}/${requiredItems.length} complete).`
    );
  }

  // 6. Role sign-offs & separation of duties (25 pts)
  let validSignOffCount = 0;
  const usedAccountIds = new Map<string, SignOffRole>();

  for (const role of requiredRoles) {
    const signOff = input.signOffs[role];
    if (!signOff || !signOff.accountId) {
      blockers.push(`Missing required ${ROLE_LABELS[role]} (${role}) sign-off.`);
      continue;
    }
    if (signOff.status === 'INVALIDATED' || signOff.invalidated) {
      blockers.push(
        `${ROLE_LABELS[role]} (${role}) sign-off was invalidated (${signOff.invalidatedReason ?? 're-approval required'}).`
      );
      continue;
    }

    // Defensive separation-of-duties verification.
    if (role === 'ehs' && input.reporterAccountId && signOff.accountId === input.reporterAccountId) {
      blockers.push('Separation of duties violation: issue reporter cannot sign off as EHS.');
      continue;
    }

    if (tier === 3) {
      const priorRole = usedAccountIds.get(signOff.accountId);
      if (priorRole) {
        blockers.push(
          `Separation of duties violation: one accountId cannot fill both ${priorRole} and ${role} on Tier 3.`
        );
        continue;
      }
      usedAccountIds.set(signOff.accountId, role);
    }

    validSignOffCount += 1;
  }

  const signOffScore =
    requiredRoles.length === 0 ? 25 : Math.round((validSignOffCount / requiredRoles.length) * 25);

  // 7. Record-level invalidation guard
  if (input.invalidated) {
    const detail =
      input.invalidationReasons && input.invalidationReasons.length > 0
        ? input.invalidationReasons.join('; ')
        : 'Prior approval was invalidated and requires re-review';
    blockers.push(`Approval invalidated: ${detail}.`);
  }

  const rawScore = intakeScore + windowScore + sopScore + simopsScore + checklistScore + signOffScore;
  const readinessScore =
    blockers.length > 0 ? Math.min(99, Math.max(0, rawScore)) : Math.min(100, Math.max(0, rawScore));

  return {
    tier,
    tierReasons,
    requiredRoles,
    checklist,
    readinessScore,
    blockers,
    isExpired,
    hasSopDrift,
    hasUnackedConflicts,
  };
}
