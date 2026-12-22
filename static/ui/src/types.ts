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

export interface AuditEvent {
  id: string;
  key: string;
  issueKey: string;
  eventType: string;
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

export interface IntakeResponse {
  record: MocRecord;
  isNew: boolean;
  issueStatus: string;
  requiredRoles: SignOffRole[];
  conflicts: SimopsConflict[];
  conflictLookupError: string | null;
  isExpired: boolean;
  hasSopDrift: boolean;
  hasUnackedConflicts: boolean;
  projectConfig: ProjectConfig;
  callerAccountId: string;
}

export interface SaveIntakePayload {
  issueKey: string;
  equipmentTag: string;
  parentUnit?: string;
  changeType: ChangeType;
  durationType: DurationType;
  expiresAt?: string | null;
  hazardTriggers: string[];
}

export interface MutationResponse {
  record: MocRecord;
  conflicts: SimopsConflict[];
  requiredRoles: SignOffRole[];
  isExpired?: boolean;
  hasSopDrift?: boolean;
  hasUnackedConflicts?: boolean;
}

export interface ScanSopsResponse {
  normalizedTag: string;
  spaceKey: string;
  pages: SopPage[];
  driftedSops: Array<{
    pageId: string;
    title: string;
    pinnedVersion: number;
    latestVersion: number;
  }>;
  record: MocRecord | null;
}

export interface RegistryRow {
  issueKey: string;
  summary: string;
  status: string;
  hasIntake: boolean;
  equipmentTag: string;
  parentUnit: string;
  tier: RiskTier;
  durationType: DurationType;
  expiresAt: string | null;
  readinessScore: number;
  blockerCount: number;
  blockers: string[];
  conflictCount: number;
  invalidated: boolean;
  isExpired: boolean;
  hasSopDrift: boolean;
}

export interface PlantRegistryResponse {
  projectKey: string;
  totalActive: number;
  tier3Count: number;
  conflictingCount: number;
  invalidatedCount: number;
  rows: RegistryRow[];
}

export interface UnitConflictGroup {
  parentUnit: string;
  issueCount: number;
  hasConflict: boolean;
  sameTagCollisions: string[];
  tickets: Array<{
    issueKey: string;
    summary: string;
    status: string;
    equipmentTag: string;
    tier: number;
    durationType: string;
    expiresAt: string | null;
    invalidated: boolean;
    readinessScore: number;
  }>;
}

export interface ConflictBoardResponse {
  projectKey: string;
  totalActiveTickets: number;
  conflictingUnits: number;
  groups: UnitConflictGroup[];
}

export interface InvalidatedItem {
  issueKey: string;
  summary: string;
  equipmentTag: string;
  parentUnit: string;
  tier: RiskTier;
  expiresAt: string | null;
  invalidated: boolean;
  isExpired: boolean;
  driftedSops: PinnedSop[];
  invalidatedRoles: SignOffRole[];
  reasons: string[];
  updatedAt: string;
}

export interface InvalidatedQueueResponse {
  projectKey: string;
  count: number;
  items: InvalidatedItem[];
}

export interface AuditTimelineResponse {
  issueKey: string;
  count: number;
  events: AuditEvent[];
}

export const CHANGE_TYPE_OPTIONS: Array<{ value: ChangeType; label: string }> = [
  { value: 'like_for_like', label: 'Like-for-Like Replacement' },
  { value: 'procedure_update', label: 'Procedure / SOP Update' },
  { value: 'temporary_bypass', label: 'Temporary Bypass / Override' },
  { value: 'permanent_mod', label: 'Permanent Equipment Modification' },
  { value: 'process_condition', label: 'Process Condition / Envelope Change' },
  { value: 'software_logic', label: 'DCS / PLC Software & Logic Change' },
];

export const HAZARD_OPTIONS: Array<{ value: string; label: string; tierHint: string }> = [
  { value: 'high_pressure', label: 'High-pressure system exposure', tierHint: 'Tier 3' },
  { value: 'toxic_flammable', label: 'Toxic or flammable media handling', tierHint: 'Tier 3' },
  { value: 'safety_interlock_bypass', label: 'Safety interlock / SIS bypass', tierHint: 'Tier 3' },
  { value: 'confined_space_hot_work', label: 'Confined space or hot work', tierHint: 'Tier 3' },
  { value: 'relief_system_change', label: 'Relief / flare system change', tierHint: 'Tier 3' },
  { value: 'alarm_setpoint_change', label: 'Alarm setpoint / trip adjustment', tierHint: 'Tier 2+' },
  { value: 'controls_software_change', label: 'Controls / logic modification', tierHint: 'Tier 2+' },
];

export const ROLE_LABELS: Record<SignOffRole, string> = {
  process: 'Process Engineer',
  ops: 'Operations Lead',
  ehs: 'EHS Safety Officer',
};
