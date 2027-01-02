import type {
  AbortCause,
  TeamCandidateReport,
  TeamRole,
  TeamSessionStatus,
  TeamVerifyVerdict,
  VerifyVerdictStatus,
} from "./types.js";

export const VALID_TEAM_ROLES: ReadonlySet<TeamRole> = new Set([
  "explorer",
  "worker",
  "verifier",
]);

export const VALID_ABORT_CAUSES: ReadonlySet<AbortCause> = new Set([
  "ok",
  "hypothesis_falsified",
  "env_error",
  "timeout",
  "aborted",
]);

export const VALID_VERDICT_STATUSES: ReadonlySet<VerifyVerdictStatus> = new Set([
  "pass",
  "veto",
  "inconclusive",
]);

const MAX_PARSE_INPUT_CHARS = 200_000;
const MAX_DIFF_IN_VERIFY_CHARS = 120_000;
const MAX_ARRAY_ITEMS = 64;
const MAX_ITEM_CHARS = 2_000;

const TIMEOUT_PATTERNS = [
  /\btimed?\s*out\b/i,
  /\betimedout\b/i,
  /\bdeadline\s+exceeded\b/i,
  /\bhttp\s*(?:408|504)\b/i,
  /\btimeout\b/i,
];

const ENV_ERROR_PATTERNS = [
  /\b(?:enoent|eacces|eperm|econnrefused|econnreset|enotfound|ehostunreach|epipe|enospc)\b/i,
  /\bhttp\s*(?:401|403|429|500|502|503|529)\b/i,
  /\b(?:rate[_\s-]?limit|quota|overloaded|out\s+of\s+memory|sigkill|bwrap|sandbox\s+error|permission\s+denied)\b/i,
  /\bcannot\s+find\s+module\b/i,
  /\bcommand\s+not\s+found\b/i,
];

const FALSIFIED_PATTERNS = [
  /\bhypothesis[_\s-]?falsified\b/i,
  /\bdisprov(?:ed|en)\b/i,
  /\brefuted\b/i,
];

export function isTeamRole(value: unknown): value is TeamRole {
  return typeof value === "string" && VALID_TEAM_ROLES.has(value as TeamRole);
}

/**
 * Maps zero-based index to anonymized labels: Candidate A .. Candidate Z, Candidate AA ..
 */
export function candidateLabel(index: number): string {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`Invalid candidate index: ${index}`);
  }
  let n = index;
  let letters = "";
  do {
    letters = String.fromCharCode(65 + (n % 26)) + letters;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `Candidate ${letters}`;
}

export function isInfraAbortCause(cause: AbortCause): boolean {
  return cause === "env_error" || cause === "timeout";
}

function clampString(value: string, maxChars = MAX_ITEM_CHARS): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 14)}...[truncated]`;
}

function toStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (out.length >= MAX_ARRAY_ITEMS) break;
      if (typeof item === "string" && item.trim()) {
        out.push(clampString(item));
      } else if (item && typeof item === "object") {
        const serialized = JSON.stringify(item);
        if (serialized && serialized !== "{}") out.push(clampString(serialized));
      }
    }
    return out;
  }
  if (typeof value === "string" && value.trim()) {
    return [clampString(value)];
  }
  return undefined;
}

/**
 * Extracts the last valid JSON object from fenced ```json blocks or raw JSON text.
 */
export function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  if (!raw || !raw.trim()) return undefined;
  const bounded = raw.length > MAX_PARSE_INPUT_CHARS ? raw.slice(-MAX_PARSE_INPUT_CHARS) : raw;

  const candidates: string[] = [];
  const fenceRe = /```(?:json)?\s*\r?\n([\s\S]*?)```/gi;
  for (const match of bounded.matchAll(fenceRe)) {
    const block = match[1]?.trim();
    if (block && block.startsWith("{")) candidates.push(block);
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const text = candidates[i];
    if (!text) continue;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try earlier block.
    }
  }

  // Fallback: scan balanced `{ ... }` blocks from the end without regex backtracking.
  const endIdx = bounded.lastIndexOf("}");
  if (endIdx < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let startIdx = -1;
  for (let i = endIdx; i >= 0; i -= 1) {
    const ch = bounded[i];
    if (ch === undefined) continue;
    if (inString) {
      if (ch === '"') {
        let bs = 0;
        for (let j = i - 1; j >= 0 && bounded[j] === "\\"; j -= 1) bs += 1;
        if (bs % 2 === 0) inString = false;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "}") {
      depth += 1;
    } else if (ch === "{") {
      depth -= 1;
      if (depth === 0) {
        startIdx = i;
        break;
      }
    }
  }
  if (startIdx < 0) return undefined;
  try {
    const parsed = JSON.parse(bounded.slice(startIdx, endIdx + 1)) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function normalizeAbortCause(
  rawCause: unknown,
  meta?: { status?: TeamSessionStatus; lastError?: string; timedOut?: boolean; rawText?: string },
): AbortCause {
  if (typeof rawCause === "string") {
    const norm = rawCause.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (VALID_ABORT_CAUSES.has(norm as AbortCause)) {
      return norm as AbortCause;
    }
    if (norm === "falsified" || norm === "disproved" || norm === "refuted") {
      return "hypothesis_falsified";
    }
    if (norm === "timed_out" || norm === "timedout" || norm === "deadline") {
      return "timeout";
    }
    if (norm === "infra_error" || norm === "infra" || norm === "error" || norm === "environment_error") {
      return "env_error";
    }
    if (norm === "success" || norm === "completed" || norm === "done") {
      return "ok";
    }
  }

  if (meta?.timedOut) return "timeout";
  const diagnostic = `${meta?.lastError ?? ""}\n${meta?.rawText ?? ""}`;
  const lastError = meta?.lastError;
  if (lastError) {
    if (TIMEOUT_PATTERNS.some((re) => re.test(lastError))) return "timeout";
    if (ENV_ERROR_PATTERNS.some((re) => re.test(lastError))) return "env_error";
  }
  if (meta?.status === "error") {
    if (TIMEOUT_PATTERNS.some((re) => re.test(diagnostic))) return "timeout";
    return "env_error";
  }
  if (meta?.status === "exited" && !meta?.rawText?.trim()) {
    return "aborted";
  }
  if (FALSIFIED_PATTERNS.some((re) => re.test(diagnostic))) {
    return "hypothesis_falsified";
  }
  if (meta?.rawText && !meta.rawText.trim()) {
    return "aborted";
  }
  if (meta?.status === "done" || meta?.status === "idle" || meta?.rawText?.trim()) {
    return "ok";
  }
  return "aborted";
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Scrubs identifying strings (sessionId, worker name, model, worktreePath) from text
 * before handing candidate evidence to the coordinator.
 */
export function stripIdentityTokens(
  text: string,
  tokens: ReadonlyArray<string | undefined>,
  replacement = "[redacted-id]",
): string {
  const unique = [...new Set(tokens.map((t) => t?.trim()).filter((t): t is string => Boolean(t && t.length >= 3)))]
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const token of unique) {
    out = out.replace(new RegExp(escapeRegExp(token), "gi"), replacement);
  }
  return out;
}

export function sanitizeCandidateReport(
  report: TeamCandidateReport,
  identityTokens: ReadonlyArray<string | undefined>,
): TeamCandidateReport {
  return {
    ...report,
    raw_evidence: report.raw_evidence.map((line) => stripIdentityTokens(line, identityTokens)),
    negative_or_unverified: report.negative_or_unverified.map((line) =>
      stripIdentityTokens(line, identityTokens),
    ),
    evidence_ids: report.evidence_ids.map((id) => stripIdentityTokens(id, identityTokens)),
    conclusion: stripIdentityTokens(report.conclusion, identityTokens),
  };
}

export function parseCandidateReport(
  rawAnswer: string,
  label: string,
  meta?: { status?: TeamSessionStatus; lastError?: string; timedOut?: boolean },
): TeamCandidateReport {
  const shortTag = label.replace(/^Candidate\s+/i, "").trim() || "X";
  const parsed = extractJsonObject(rawAnswer);
  const missing: string[] = [];

  if (parsed) {
    const rawEv = toStringList(parsed.raw_evidence);
    const neg = toStringList(parsed.negative_or_unverified);
    const evIds = toStringList(parsed.evidence_ids);
    const conclusionRaw = typeof parsed.conclusion === "string" ? clampString(parsed.conclusion) : undefined;
    const hasAbortCause =
      typeof parsed.abort_cause === "string" && parsed.abort_cause.trim().length > 0;

    if (!rawEv) missing.push("raw_evidence");
    if (!neg) missing.push("negative_or_unverified");
    if (!hasAbortCause) missing.push("abort_cause");
    if (!evIds) missing.push("evidence_ids");
    if (!conclusionRaw) missing.push("conclusion");

    const abort_cause = normalizeAbortCause(parsed.abort_cause, {
      ...meta,
      rawText: rawAnswer,
    });
    const finalRawEv =
      rawEv && rawEv.length > 0
        ? rawEv
        : meta?.lastError
          ? [`[runtime-error] ${clampString(meta.lastError)}`]
          : [];
    const finalEvIds =
      evIds && evIds.length > 0
        ? evIds
        : finalRawEv.map((_, idx) => `ev-${shortTag}-${idx + 1}`);

    return {
      raw_evidence: finalRawEv,
      negative_or_unverified:
        neg ?? ["Missing negative_or_unverified field in candidate report."],
      abort_cause,
      evidence_ids: finalEvIds,
      conclusion:
        conclusionRaw ??
        (isInfraAbortCause(abort_cause)
          ? `Candidate terminated with infrastructure failure (${abort_cause}).`
          : "(no conclusion provided)"),
      schema_compliant: missing.length === 0,
      ...(missing.length > 0 ? { missing_fields: missing } : {}),
    };
  }

  const abort_cause = normalizeAbortCause(undefined, {
    ...meta,
    rawText: rawAnswer,
  });
  const trimmed = rawAnswer.trim();
  const fallbackEvidence: string[] = [];
  if (trimmed) fallbackEvidence.push(clampString(trimmed));
  if (meta?.lastError) fallbackEvidence.push(`[runtime-error] ${clampString(meta.lastError)}`);

  return {
    raw_evidence: fallbackEvidence,
    negative_or_unverified: [
      "Unstructured candidate output: missing explicit negative_or_unverified report.",
    ],
    abort_cause,
    evidence_ids: fallbackEvidence.map((_, idx) => `ev-${shortTag}-${idx + 1}`),
    conclusion:
      isInfraAbortCause(abort_cause)
        ? `Infrastructure failure (${abort_cause}): ${clampString(meta?.lastError ?? trimmed, 300)}`
        : trimmed
          ? clampString(trimmed.split(/\r?\n/)[0] ?? trimmed, 300)
          : "(empty response)",
    schema_compliant: false,
    missing_fields: [
      "raw_evidence",
      "negative_or_unverified",
      "abort_cause",
      "evidence_ids",
      "conclusion",
    ],
  };
}

export function parseVerifyVerdict(
  rawAnswer: string,
): Omit<TeamVerifyVerdict, "blocksSubmission" | "verifierSessionId" | "usage"> {
  const parsed = extractJsonObject(rawAnswer);
  if (parsed) {
    const rawStatus =
      typeof parsed.status === "string"
        ? parsed.status.trim().toLowerCase()
        : typeof parsed.verdict === "string"
          ? parsed.verdict.trim().toLowerCase()
          : "";
    let status: VerifyVerdictStatus = VALID_VERDICT_STATUSES.has(rawStatus as VerifyVerdictStatus)
      ? (rawStatus as VerifyVerdictStatus)
      : "inconclusive";
    const reproCmdRaw =
      typeof parsed.repro_cmd === "string" && parsed.repro_cmd.trim()
        ? clampString(parsed.repro_cmd, 1_000)
        : undefined;
    const counterfactual_checks = toStringList(parsed.counterfactual_checks) ?? [];
    const evidence = toStringList(parsed.evidence) ?? [];
    const summary =
      typeof parsed.summary === "string" && parsed.summary.trim()
        ? clampString(parsed.summary)
        : status === "pass"
          ? "Independent verification passed."
          : status === "veto"
            ? "Independent verifier issued a veto."
            : "Verification was inconclusive.";

    // Veto-with-Repro guardrail: a veto without a concrete repro_cmd cannot block as a verified veto.
    if (status === "veto" && !reproCmdRaw) {
      status = "inconclusive";
      evidence.push("Downgraded veto to inconclusive: missing reproducible repro_cmd.");
    }

    return {
      status,
      ...(reproCmdRaw ? { repro_cmd: reproCmdRaw } : {}),
      counterfactual_checks,
      evidence,
      summary,
    };
  }

  return {
    status: "inconclusive",
    counterfactual_checks: [],
    evidence: rawAnswer.trim()
      ? [clampString(rawAnswer)]
      : ["Verifier produced no output."],
    summary: "Verifier output did not match required JSON verdict schema.",
  };
}

export function buildStructuredChildPrompt(
  taskPrompt: string,
  role: TeamRole,
  blindGroup?: string,
): string {
  const isolationNote = blindGroup
    ? `You are in blind group "${blindGroup}". Work independently; do not consult or peek sibling sessions.`
    : "Work independently and verify claims directly in the workspace.";
  return [
    taskPrompt.trim(),
    "",
    `[Team Role: ${role}] ${isolationNote}`,
    "End your final reply with a single fenced ```json block matching this exact schema:",
    "```json",
    "{",
    '  "raw_evidence": ["file:line excerpt or command output directly observed"],',
    '  "negative_or_unverified": ["checks not run, counter-evidence, or remaining uncertainties"],',
    '  "abort_cause": "ok | hypothesis_falsified | env_error | timeout | aborted",',
    '  "evidence_ids": ["ev-1", "path/to/file.ts:42"],',
    '  "conclusion": "concise finding or patch summary"',
    "}",
    "```",
    "Use `env_error` or `timeout` strictly for environment/tooling/network failures, and `hypothesis_falsified` only when evidence disproves the hypothesis.",
  ].join("\n");
}

/**
 * Builds the fresh blind-verifier prompt containing ONLY task + git diff + sandbox tool instructions.
 * Deliberately excludes all author claims, explanations, candidate labels, and conversation history.
 */
export function buildBlindVerifyPrompt(params: { task: string; diff: string }): string {
  const trimmedTask = params.task.trim();
  const rawDiff = params.diff.trim();
  const boundedDiff =
    rawDiff.length > MAX_DIFF_IN_VERIFY_CHARS
      ? `${rawDiff.slice(0, MAX_DIFF_IN_VERIFY_CHARS)}\n... [diff truncated at ${MAX_DIFF_IN_VERIFY_CHARS} chars]`
      : rawDiff;

  return [
    "You are a fresh, independent blind verifier. You have zero prior context and must not assume the patch is correct.",
    "You are given ONLY the task specification and the git diff below. Use bash/sandbox tools to run targeted tests, counterfactual checks, edge-case inputs, and regression checks.",
    "",
    "## Task Specification",
    trimmedTask,
    "",
    "## Git Diff Under Review",
    "```diff",
    boundedDiff || "(empty diff)",
    "```",
    "",
    "## Verification Rules",
    "1. Run at least one concrete command (tests, typecheck, or counterfactual repro) against the workspace.",
    "2. Do not leave modified or untracked scratch files in the workspace after verification.",
    "3. If you find a defect, edge-case failure, or unmet requirement, you MUST provide a deterministic shell command in `repro_cmd` that exits non-zero when demonstrating the bug.",
    "4. End with a single fenced ```json block:",
    "```json",
    "{",
    '  "status": "pass | veto | inconclusive",',
    '  "repro_cmd": "required when status is veto; shell command reproducing the failure",',
    '  "counterfactual_checks": ["commands and boundary cases tested"],',
    '  "evidence": ["observed stdout/stderr excerpts and exit codes"],',
    '  "summary": "concise verdict summary"',
    "}",
    "```",
  ].join("\n");
}
