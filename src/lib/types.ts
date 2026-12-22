// Shared TypeScript interfaces and seeded defaults for the Industrial MOC & Safety Gatekeeper.
// Only Atlassian accountIds are persisted here; display names are resolved at render time.

export type ChangeType =
  | 'like_for_like'
  | 'temporary_bypass'
  | 'permanent_mod'
  | 'software_logic'
  | 'process_condition'
  | 'procedure_update';

export type DurationType = 'permanent' | 'temporary';

export type RiskTier = 1 | 2 | 3;

export type SignOffRole = 'process' | 'ops' | 'ehs';

export type SignOffStatus = 'APPROVED' | 'INVALIDATED';

export type ChecklistCategory =
  | 'engineering'
  | 'operations'
  | 'ehs'
  | 'simops'
  | 'sop'
  | 'closeout';

export type HazardTrigger =
  | 'high_pressure'
  | 'toxic_flammable'
  | 'safety_interlock_bypass'
  | 'confined_space_hot_work'
  | 'relief_system_change'
  | 'alarm_setpoint_change'
  | 'controls_software_change';

export type ApiAuthMode = 'asUser' | 'asApp';

export interface SopPage {
  pageId: string;
  title: string;
  version: number;
  spaceKey: string;
  webUrl: string;
  lastUpdated: string;
}

export interface PinnedSop extends SopPage {
  pinnedAt: string;
  drifted?: boolean;
  latestVersion?: number;
  driftDetectedAt?: string;
}

export interface ChecklistItem {
  id: string;
  label: string;
  category: ChecklistCategory;
  required: boolean;
  completed: boolean;
  completedBy?: string;
  completedAt?: string;
}

export interface RoleSignOff {
  role: SignOffRole;
  accountId: string;
  signedAt: string;
  status?: SignOffStatus;
  note?: string;
  invalidated?: boolean;
  invalidatedAt?: string;
  invalidatedReason?: string;
}

export interface ConflictAck {
  acknowledged: boolean;
  acknowledgedBy: string;
  acknowledgedAt: string;
  note?: string;
  conflictKeys: string[];
}

export interface SimopsConflict {
  issueKey: string;
  summary: string;
  status: string;
  equipmentTag: string;
  parentUnit: string;
  overlapType: 'same_tag' | 'same_unit';
  tier?: RiskTier;
  durationType?: DurationType;
  expiresAt?: string | null;
}

export interface MocRecord {
  issueKey: string;
  projectKey: string;
  reporterAccountId?: string;
  summary?: string;
  summaryHash?: string;
  descriptionHash?: string;
  linkedIssueKeys?: string[];
  equipmentTag: string;
  parentUnit: string;
  changeType: ChangeType;
  durationType: DurationType;
  expiresAt: string | null;
  hazardTriggers: string[];
  pinnedSops: PinnedSop[];
  checklist: ChecklistItem[];
  signOffs: Partial<Record<SignOffRole, RoleSignOff>>;
  conflictAck: ConflictAck | null;
  tier: RiskTier;
  tierReasons: string[];
  readinessScore: number;
  blockers: string[];
  invalidated: boolean;
  invalidationReasons: string[];
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export type AuditEventType =
  | 'INTAKE_CREATED'
  | 'INTAKE_UPDATED'
  | 'SOP_SCANNED'
  | 'SOP_PINNED'
  | 'SOP_DRIFT_DETECTED'
  | 'CHECKLIST_TOGGLED'
  | 'CONFLICT_ACKNOWLEDGED'
  | 'ROLE_SIGNED_OFF'
  | 'APPROVAL_INVALIDATED'
  | 'TIER_ESCALATED'
  | 'ISSUE_REEVALUATED'
  | 'SETTINGS_UPDATED'
  | 'GATE_BLOCKED'
  | 'GATE_PASSED';

export interface AuditEvent {
  id: string;
  key: string;
  issueKey: string;
  eventType: AuditEventType;
  actorAccountId: string;
  timestamp: string;
  summary: string;
  metadata?: Record<string, unknown>;
}

export interface ProjectRolesConfig {
  process: string[];
  ops: string[];
  ehs: string[];
}

export interface ProjectConfig {
  projectKey: string;
  tagToUnitMap: Record<string, string>;
  roles: ProjectRolesConfig;
  confluenceSpaceKey: string;
  updatedAt?: string;
  updatedBy?: string;
}

export interface RiskEvaluationInput {
  equipmentTag: string;
  parentUnit: string;
  changeType: ChangeType;
  durationType: DurationType;
  expiresAt: string | null;
  hazardTriggers: string[];
  pinnedSops: PinnedSop[];
  checklist: ChecklistItem[];
  signOffs: Partial<Record<SignOffRole, RoleSignOff>>;
  conflictAck: ConflictAck | null;
  conflicts: SimopsConflict[];
  reporterAccountId?: string;
  invalidated?: boolean;
  invalidationReasons?: string[];
  nowIso?: string;
}

export interface RiskEvaluationResult {
  tier: RiskTier;
  tierReasons: string[];
  requiredRoles: SignOffRole[];
  checklist: ChecklistItem[];
  readinessScore: number;
  blockers: string[];
  isExpired: boolean;
  hasSopDrift: boolean;
  hasUnackedConflicts: boolean;
}

export type ValidationResult =
  | { result: true }
  | { result: false; errorMessage: string };

export const DEFAULT_PROJECT_KEY = 'MOC';
export const DEFAULT_CONFLUENCE_SPACE_KEY = 'SAFETY';

// Seeded equipment-to-unit hierarchy used before project admins persist custom settings.
export const DEFAULT_TAG_TO_UNIT_MAP: Record<string, string> = {
  'R-201': 'Unit-200 Reactor Area',
  'C-101': 'Unit-100 Compression & Separation',
  'PT-302': 'Unit-300 Process Instrumentation',
  'P-104': 'Unit-100 Transfer & Pumping',
  'B-04': 'Unit-040 Utilities & Boiler House',
};

export const ROLE_LABELS: Record<SignOffRole, string> = {
  process: 'Process Engineer',
  ops: 'Operations Lead',
  ehs: 'EHS Safety Officer',
};
