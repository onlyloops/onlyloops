export type TeamRole = "explorer" | "worker" | "verifier";

export type AbortCause =
  | "ok"
  | "hypothesis_falsified"
  | "env_error"
  | "timeout"
  | "aborted";

export type VerifyVerdictStatus = "pass" | "veto" | "inconclusive";

export type TeamSessionStatus = "idle" | "working" | "done" | "error" | "exited";

export interface TeamUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  wallMs?: number;
}

/**
 * Compatible projection of Track 1's SessionSummary contract.
 */
export interface TeamMemberSummary {
  sessionId: string;
  sessionDir?: string;
  cwd: string;
  name?: string;
  parentId?: string;
  reportBack?: boolean;
  status: TeamSessionStatus;
  createdAt?: string;
  updatedAt?: string;
  turns?: number;
  lastError?: string;
  model?: string;
  blindGroup?: string;
  role?: TeamRole | string;
  sandboxMode?: "off" | "workspace-write" | "read-only";
  worktreePath?: string;
  usage?: TeamUsage;
}

export interface TeamSpawnRequest {
  parentSessionId: string;
  prompt: string;
  role?: TeamRole;
  name?: string;
  cwd?: string;
  model?: string;
  providerId?: string;
  blindGroup?: string;
  worktree?: boolean;
  fresh?: boolean;
  reportBack?: boolean;
}

export interface TeamCandidateReport {
  raw_evidence: string[];
  negative_or_unverified: string[];
  abort_cause: AbortCause;
  evidence_ids: string[];
  conclusion: string;
  schema_compliant: boolean;
  missing_fields?: string[];
}

/**
 * Strictly de-identified candidate entry returned by `team gather`.
 * Never carries sessionId, worker name, model id, or worktreePath.
 */
export interface AnonymizedCandidate {
  label: string;
  role?: string;
  status: TeamSessionStatus;
  infraFailure: boolean;
  hypothesisFalsified: boolean;
  report: TeamCandidateReport;
  diff?: string;
  usage?: TeamUsage;
}

export interface TeamGatherOptions {
  blindGroup: string;
  viewerSessionId?: string;
  waitMs?: number;
  reveal?: boolean;
  includeDiff?: boolean;
  sortMode?: "hash" | "stable";
}

export interface TeamGatherResult {
  blindGroup: string;
  revealed: boolean;
  totalMembers: number;
  validCandidates: number;
  infraFailures: number;
  falsifiedHypotheses: number;
  candidates: AnonymizedCandidate[];
  warnings: string[];
  summaryMarkdown: string;
}

export interface TeamVerifyRequest {
  parentSessionId: string;
  /** Original task specification only; never include author rationale. */
  task: string;
  /** Unified git diff to audit. Optional if fromSession or targetCwd is provided. */
  diff?: string;
  fromSession?: string;
  targetCwd?: string;
  model?: string;
  providerId?: string;
  waitMs?: number;
  /** Independently execute repro_cmd locally when verifier returns veto. */
  executeRepro?: boolean;
  reproTimeoutMs?: number;
}

export interface TeamVerifyVerdict {
  status: VerifyVerdictStatus;
  blocksSubmission: boolean;
  repro_cmd?: string;
  repro_exit_code?: number;
  repro_output?: string;
  counterfactual_checks: string[];
  evidence: string[];
  summary: string;
  verifierSessionId?: string;
  usage?: TeamUsage;
}

export interface TeamStatusResult {
  totalMembers: number;
  activeMembers: number;
  byRole: Record<string, number>;
  byStatus: Record<string, number>;
  groups: Array<{
    blindGroup: string;
    members: number;
    active: number;
  }>;
  usage: Required<TeamUsage>;
  members: TeamMemberSummary[];
  telemetryEvents?: number;
}

export interface TeamStopResult {
  stopped: string[];
  failed: Array<{ sessionId: string; error: string }>;
}

export type TeamTelemetryEventType =
  | "spawn"
  | "blind_group_reveal"
  | "gather"
  | "verify_start"
  | "verify_result"
  | "verify_veto"
  | "status"
  | "stop";

export interface TeamTelemetryEvent {
  ts: string;
  event: TeamTelemetryEventType;
  parentSessionId?: string;
  sessionId?: string;
  blindGroup?: string;
  role?: string;
  model?: string;
  worktree?: boolean;
  fresh?: boolean;
  status?: string;
  abortCause?: AbortCause;
  blocksSubmission?: boolean;
  reproCmd?: string;
  candidates?: number;
  infraFailures?: number;
  falsifiedHypotheses?: number;
  usage?: TeamUsage;
  detail?: string;
}

export interface TeamTurnSnapshot {
  prompt: string;
  answer: string;
}

export interface TeamPeekResult {
  session?: TeamMemberSummary;
  turns: TeamTurnSnapshot[];
}

export interface TeamWaitResult {
  session?: TeamMemberSummary;
  status?: "settled" | "timeout" | string;
  active?: boolean;
  timedOut?: boolean;
  turns?: TeamTurnSnapshot[];
  lastError?: string;
  answer?: string;
}

export interface TeamRevealResult {
  groupId: string;
  revealed: boolean;
  members: TeamMemberSummary[];
}

/**
 * Narrow transport interface consumed by TeamOrchestrator.
 * Adaptable to Track 1's SessionMesh, daemon RPC, or in-memory test fakes.
 */
export interface TeamMeshClient {
  list(): Promise<TeamMemberSummary[]>;
  spawn(input: TeamSpawnRequest): Promise<TeamMemberSummary>;
  peek(params: {
    sessionRef: string;
    viewerSessionId?: string;
    turns?: number;
  }): Promise<TeamPeekResult>;
  wait(params: {
    viewerSessionId?: string;
    to: string;
    waitMs?: number;
  }): Promise<TeamWaitResult>;
  stop(params: { fromSessionId: string; to: string }): Promise<unknown>;
  revealBlindGroup(groupId: string, callerSessionId?: string): Promise<TeamRevealResult>;
  diff?(params: {
    sessionRef: string;
    viewerSessionId?: string;
  }): Promise<{ diff: string; worktreePath?: string }>;
}

export interface ReproExecResult {
  exitCode: number;
  output: string;
}

export type ReproRunner = (
  command: string,
  cwd: string,
  timeoutMs: number,
) => Promise<ReproExecResult>;
