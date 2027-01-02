import { execFile } from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";
import { promisify } from "node:util";
import { evaluateStaticGuard, filterShellEnv, maskSecrets } from "../sandbox-guard/guard.js";
import { buildSandboxSpawn, type SandboxMode } from "../sandbox-guard/sandbox.js";
import {
  buildBlindVerifyPrompt,
  buildStructuredChildPrompt,
  candidateLabel,
  isInfraAbortCause,
  parseCandidateReport,
  parseVerifyVerdict,
  sanitizeCandidateReport,
  stripIdentityTokens,
} from "./schema.js";
import { appendTeamTelemetryEvent, readTeamTelemetryEvents } from "./telemetry.js";
import type {
  AnonymizedCandidate,
  ReproExecResult,
  ReproRunner,
  TeamGatherOptions,
  TeamGatherResult,
  TeamMemberSummary,
  TeamMeshClient,
  TeamRole,
  TeamSpawnRequest,
  TeamStatusResult,
  TeamStopResult,
  TeamUsage,
  TeamVerifyRequest,
  TeamVerifyVerdict,
} from "./types.js";

const execFileAsync = promisify(execFile);

const MAX_DIFF_BYTES = 128 * 1024;
const MAX_REPRO_OUTPUT_CHARS = 8_000;
const DEFAULT_VERIFY_WAIT_MS = 600_000;
const DEFAULT_REPRO_TIMEOUT_MS = 120_000;
const MAX_WAIT_SLICE_MS = 120_000;

export interface TeamOrchestratorOptions {
  client: TeamMeshClient;
  telemetryPath?: string;
  reproRunner?: ReproRunner;
  diffReader?: (cwd: string) => Promise<string>;
}

function clampBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = text.slice(0, maxBytes);
  while (Buffer.byteLength(out, "utf8") > maxBytes - 32 && out.length > 0) {
    out = out.slice(0, Math.floor(out.length * 0.9));
  }
  return `${out}\n... [truncated]`;
}

/**
 * Reads tracked and untracked changes in a git workspace without mutating the git index.
 */
export async function readWorkspaceGitDiff(cwd: string): Promise<string> {
  const parts: string[] = [];
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "diff", "HEAD"], {
      maxBuffer: MAX_DIFF_BYTES * 2,
      timeout: 30_000,
    });
    if (stdout.trim()) parts.push(stdout.trimEnd());
  } catch {
    // Fallback for repos without HEAD yet.
    try {
      const { stdout } = await execFileAsync("git", ["-C", cwd, "diff"], {
        maxBuffer: MAX_DIFF_BYTES * 2,
        timeout: 30_000,
      });
      if (stdout.trim()) parts.push(stdout.trimEnd());
    } catch {
      return "";
    }
  }

  try {
    const { stdout: untrackedRaw } = await execFileAsync(
      "git",
      ["-C", cwd, "ls-files", "--others", "--exclude-standard"],
      { maxBuffer: 256 * 1024, timeout: 15_000 },
    );
    const untracked = untrackedRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 32);
    for (const relPath of untracked) {
      try {
        await execFileAsync(
          "git",
          ["-C", cwd, "diff", "--no-index", "--", "/dev/null", relPath],
          { maxBuffer: MAX_DIFF_BYTES, timeout: 10_000 },
        );
      } catch (err) {
        const execErr = err as { code?: number; stdout?: string };
        // `git diff --no-index` exits 1 when files differ, placing unified diff in stdout.
        if (execErr.code === 1 && typeof execErr.stdout === "string" && execErr.stdout.trim()) {
          parts.push(execErr.stdout.trimEnd());
        }
      }
      if (Buffer.byteLength(parts.join("\n"), "utf8") >= MAX_DIFF_BYTES) break;
    }
  } catch {
    // Ignore untracked scan failure on non-git dirs.
  }

  return clampBytes(parts.join("\n"), MAX_DIFF_BYTES);
}

export interface SafeReproRunnerOptions {
  sandboxMode?: SandboxMode;
  sessionDir?: string;
  allowNetwork?: boolean;
  extraSecrets?: string[];
  env?: NodeJS.ProcessEnv;
}

function collectExcludedSecrets(
  rawEnv: NodeJS.ProcessEnv,
  filteredEnv: NodeJS.ProcessEnv,
  extraSecrets: string[] = [],
): string[] {
  const secrets = new Set<string>();
  for (const s of extraSecrets) {
    if (s && s.length >= 8) secrets.add(s);
  }
  for (const [k, v] of Object.entries(rawEnv)) {
    if (v && v.length >= 8 && !(k in filteredEnv)) {
      secrets.add(v);
    }
  }
  return [...secrets];
}

function formatMaskedOutput(raw: string, knownSecrets: string[]): string {
  const masked = maskSecrets(raw.trim(), knownSecrets).masked;
  return masked.length > MAX_REPRO_OUTPUT_CHARS
    ? `${masked.slice(0, MAX_REPRO_OUTPUT_CHARS)}...[truncated]`
    : masked;
}

export function createSafeReproRunner(options: SafeReproRunnerOptions = {}): ReproRunner {
  const sandboxMode: SandboxMode = options.sandboxMode ?? "off";
  return async (command: string, cwd: string, timeoutMs: number): Promise<ReproExecResult> => {
    const guard = evaluateStaticGuard(command);
    if (!guard.allow) {
      return {
        exitCode: 1,
        output: `Blocked repro_cmd by static guard: ${guard.reason ?? guard.matchedRule ?? "high-risk command"}`,
      };
    }

    const baseEnv = options.env ?? process.env;
    const childEnv = filterShellEnv(baseEnv, { inherit: "all", excludeDefaultSecrets: true });
    const knownSecrets = collectExcludedSecrets(baseEnv, childEnv, options.extraSecrets);

    let spawnCmd = "bash";
    let spawnArgs = ["-lc", command];
    if (sandboxMode !== "off") {
      // Fail closed if OS sandbox backend is unavailable.
      const wrapped = buildSandboxSpawn({
        mode: sandboxMode,
        command,
        cwd,
        sessionDir: options.sessionDir ?? os.tmpdir(),
        allowNetwork: options.allowNetwork ?? true,
      });
      if (!wrapped) {
        return { exitCode: 1, output: `Sandbox mode "${sandboxMode}" failed closed: no wrapper available.` };
      }
      spawnCmd = wrapped.command;
      spawnArgs = wrapped.args;
    }

    try {
      const { stdout, stderr } = await execFileAsync(spawnCmd, spawnArgs, {
        cwd,
        env: childEnv,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      });
      return { exitCode: 0, output: formatMaskedOutput(`${stdout}${stderr}`, knownSecrets) };
    } catch (err) {
      const execErr = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
      const combined = `${execErr.stdout ?? ""}${execErr.stderr ?? ""}`.trim() || execErr.message || "repro failed";
      return { exitCode, output: formatMaskedOutput(combined, knownSecrets) };
    }
  };
}

export const defaultReproRunner: ReproRunner = createSafeReproRunner();

function hashOrderKey(blindGroup: string, sessionId: string): string {
  return crypto.createHash("sha256").update(`${blindGroup}\0${sessionId}`).digest("hex");
}

function formatGatherMarkdown(
  blindGroup: string,
  candidates: readonly AnonymizedCandidate[],
  warnings: readonly string[],
): string {
  const lines: string[] = [
    `## Blind Group Gather: \`${blindGroup}\` (${candidates.length} candidates)`,
  ];
  for (const cand of candidates) {
    const tag = cand.infraFailure
      ? `INFRA_FAILURE:${cand.report.abort_cause}`
      : cand.hypothesisFalsified
        ? "HYPOTHESIS_FALSIFIED"
        : cand.report.abort_cause;
    lines.push(
      "",
      `### ${cand.label} [role=${cand.role ?? "explorer"} status=${cand.status} abort_cause=${tag}]`,
      `- **Conclusion**: ${cand.report.conclusion}`,
      `- **Evidence IDs**: ${cand.report.evidence_ids.length ? cand.report.evidence_ids.join(", ") : "(none)"}`,
      `- **Raw Evidence**:`,
      ...(cand.report.raw_evidence.length
        ? cand.report.raw_evidence.map((ev) => `  - ${ev}`)
        : ["  - (none)"]),
      `- **Negative / Unverified**:`,
      ...(cand.report.negative_or_unverified.length
        ? cand.report.negative_or_unverified.map((ev) => `  - ${ev}`)
        : ["  - (none)"]),
    );
    if (cand.diff && cand.diff.trim()) {
      lines.push(`- **Diff**: ${cand.diff.split(/\r?\n/).length} lines attached`);
    }
  }
  if (warnings.length > 0) {
    lines.push("", "### Warnings", ...warnings.map((w) => `- ${w}`));
  }
  return lines.join("\n");
}

function addUsage(acc: Required<TeamUsage>, next?: TeamUsage): void {
  if (!next) return;
  if (typeof next.inputTokens === "number") acc.inputTokens += next.inputTokens;
  if (typeof next.outputTokens === "number") acc.outputTokens += next.outputTokens;
  if (typeof next.cacheReadTokens === "number") acc.cacheReadTokens += next.cacheReadTokens;
  if (typeof next.wallMs === "number") acc.wallMs += next.wallMs;
}

export class TeamOrchestrator {
  private readonly client: TeamMeshClient;
  private readonly telemetryPath?: string;
  private readonly reproRunner: ReproRunner;
  private readonly diffReader: (cwd: string) => Promise<string>;

  constructor(options: TeamOrchestratorOptions) {
    this.client = options.client;
    this.telemetryPath = options.telemetryPath;
    this.reproRunner = options.reproRunner ?? defaultReproRunner;
    this.diffReader = options.diffReader ?? readWorkspaceGitDiff;
  }

  async spawn(req: TeamSpawnRequest): Promise<TeamMemberSummary> {
    const role: TeamRole = req.role ?? "explorer";
    const worktree = Boolean(req.worktree);
    const fresh = req.fresh ?? role === "verifier";
    const wrappedPrompt =
      role === "verifier"
        ? req.prompt
        : buildStructuredChildPrompt(req.prompt, role, req.blindGroup);

    const summary = await this.client.spawn({
      ...req,
      role,
      worktree,
      fresh,
      prompt: wrappedPrompt,
      reportBack: req.reportBack ?? false,
    });

    appendTeamTelemetryEvent(this.telemetryPath, {
      event: "spawn",
      parentSessionId: req.parentSessionId,
      sessionId: summary.sessionId,
      blindGroup: req.blindGroup ?? summary.blindGroup,
      role,
      model: req.model,
      worktree,
      fresh,
      status: summary.status,
    });

    return summary;
  }

  async gather(options: TeamGatherOptions): Promise<TeamGatherResult> {
    const blindGroup = options.blindGroup.trim();
    if (!blindGroup) throw new Error("blindGroup is required for team gather");

    const allSessions = await this.client.list();
    const initialMembers = allSessions.filter((s) => s.blindGroup === blindGroup);
    const timedOutIds = new Set<string>();
    const warnings: string[] = [];

    if (options.waitMs !== undefined && options.waitMs > 0 && initialMembers.length > 0) {
      await Promise.all(
        initialMembers
          .filter((m) => m.status === "working" || (m.status === "idle" && (m.turns ?? 0) === 0))
          .map(async (m) => {
            try {
              const waited = await this.waitUntilSettled(
                m.sessionId,
                options.viewerSessionId,
                options.waitMs ?? 0,
              );
              if (waited.timedOut || waited.status === "timeout") timedOutIds.add(m.sessionId);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (/timed?\s*out/i.test(msg)) timedOutIds.add(m.sessionId);
              else warnings.push(`Wait failed for one group member: ${msg}`);
            }
          }),
      );
    }

    let revealed = false;
    let members: TeamMemberSummary[];
    if (options.reveal !== false) {
      const revealResult = await this.client.revealBlindGroup(blindGroup, options.viewerSessionId);
      revealed = Boolean(revealResult.revealed);
      members = revealResult.members.length > 0
        ? revealResult.members
        : (await this.client.list()).filter((s) => s.blindGroup === blindGroup);
      appendTeamTelemetryEvent(this.telemetryPath, {
        event: "blind_group_reveal",
        parentSessionId: options.viewerSessionId,
        blindGroup,
        candidates: members.length,
        detail: revealed ? "revealed" : "not_revealed",
      });
    } else {
      members = (await this.client.list()).filter((s) => s.blindGroup === blindGroup);
    }

    const sortMode = options.sortMode ?? "hash";
    const ordered = [...members].sort((a, b) =>
      sortMode === "stable"
        ? a.sessionId.localeCompare(b.sessionId)
        : hashOrderKey(blindGroup, a.sessionId).localeCompare(hashOrderKey(blindGroup, b.sessionId)),
    );

    const candidates: AnonymizedCandidate[] = [];
    for (let i = 0; i < ordered.length; i += 1) {
      const member = ordered[i];
      if (!member) continue;
      const label = candidateLabel(i);
      const timedOut = timedOutIds.has(member.sessionId);
      let rawAnswer = "";
      let peekError: string | undefined;

      try {
        const peeked = await this.client.peek({
          sessionRef: member.sessionId,
          viewerSessionId: options.viewerSessionId,
          turns: 4,
        });
        const lastTurn = peeked.turns[peeked.turns.length - 1];
        rawAnswer = lastTurn?.answer ?? "";
      } catch (err) {
        peekError = err instanceof Error ? err.message : String(err);
      }

      const rawReport = parseCandidateReport(rawAnswer, label, {
        status: member.status,
        lastError: member.lastError ?? peekError,
        timedOut,
      });

      const identityTokens = [member.sessionId, member.name, member.worktreePath, member.model];
      const report = sanitizeCandidateReport(rawReport, identityTokens);

      let diff: string | undefined;
      if (options.includeDiff !== false) {
        diff = await this.readMemberDiff(member, options.viewerSessionId);
        if (diff) diff = stripIdentityTokens(diff, identityTokens);
      }

      const infraFailure = isInfraAbortCause(report.abort_cause);
      const hypothesisFalsified = report.abort_cause === "hypothesis_falsified";
      if (!report.schema_compliant) {
        warnings.push(`${label} did not fully satisfy structured evidence schema.`);
      }

      candidates.push({
        label,
        ...(member.role ? { role: member.role } : {}),
        status: member.status,
        infraFailure,
        hypothesisFalsified,
        report,
        ...(diff ? { diff } : {}),
        ...(member.usage ? { usage: member.usage } : {}),
      });
    }

    const infraFailures = candidates.filter((c) => c.infraFailure).length;
    const falsifiedHypotheses = candidates.filter((c) => c.hypothesisFalsified).length;
    const validCandidates = candidates.length - infraFailures;
    const summaryMarkdown = formatGatherMarkdown(blindGroup, candidates, warnings);

    appendTeamTelemetryEvent(this.telemetryPath, {
      event: "gather",
      parentSessionId: options.viewerSessionId,
      blindGroup,
      candidates: candidates.length,
      infraFailures,
      falsifiedHypotheses,
    });

    return {
      blindGroup,
      revealed,
      totalMembers: candidates.length,
      validCandidates,
      infraFailures,
      falsifiedHypotheses,
      candidates,
      warnings,
      summaryMarkdown,
    };
  }

  async verify(req: TeamVerifyRequest): Promise<TeamVerifyVerdict> {
    const task = req.task.trim();
    if (!task) throw new Error("task specification is required for team verify");

    let targetCwd = req.targetCwd;
    let diff = req.diff;

    if (diff === undefined && req.fromSession) {
      const members = await this.client.list();
      const target = members.find(
        (m) => m.sessionId === req.fromSession || m.name === req.fromSession,
      );
      if (!target) {
        throw new Error(`Target session "${req.fromSession}" not found for team verify`);
      }
      targetCwd = targetCwd ?? target.worktreePath ?? target.cwd;
      diff = (await this.readMemberDiff(target, req.parentSessionId)) ?? "";
    }

    if (diff === undefined && targetCwd) {
      diff = await this.diffReader(targetCwd);
    }

    const prompt = buildBlindVerifyPrompt({
      task,
      diff: diff ?? "",
    });

    appendTeamTelemetryEvent(this.telemetryPath, {
      event: "verify_start",
      parentSessionId: req.parentSessionId,
      role: "verifier",
      model: req.model,
      fresh: true,
    });

    const verifier = await this.client.spawn({
      parentSessionId: req.parentSessionId,
      prompt,
      role: "verifier",
      fresh: true,
      worktree: false,
      reportBack: false,
      cwd: targetCwd,
      model: req.model,
      providerId: req.providerId,
    });

    const waitMs = req.waitMs ?? DEFAULT_VERIFY_WAIT_MS;
    let verdict: TeamVerifyVerdict;

    try {
      const waited = await this.waitUntilSettled(
        verifier.sessionId,
        req.parentSessionId,
        waitMs,
      );

      if (waited.timedOut || waited.status === "timeout") {
        verdict = {
          status: "inconclusive",
          blocksSubmission: false,
          counterfactual_checks: [],
          evidence: [`Verifier timed out after ${waitMs}ms.`],
          summary: "Blind verification timed out before producing a verdict.",
          verifierSessionId: verifier.sessionId,
          ...(waited.session?.usage ? { usage: waited.session.usage } : {}),
        };
      } else {
        const waitedTurnAnswer = waited.turns?.[waited.turns.length - 1]?.answer;
        let answer = waited.answer ?? waitedTurnAnswer ?? "";
        let latestSession = waited.session ?? verifier;
        if (!answer.trim()) {
          const peeked = await this.client.peek({
            sessionRef: verifier.sessionId,
            viewerSessionId: req.parentSessionId,
            turns: 2,
          });
          latestSession = peeked.session ?? latestSession;
          answer = peeked.turns[peeked.turns.length - 1]?.answer ?? "";
        }

        const parsed = parseVerifyVerdict(answer);
        let status = parsed.status;
        const evidence = [...parsed.evidence];
        let summary = parsed.summary;
        let reproExitCode: number | undefined;
        let reproOutput: string | undefined;

        if (status === "veto" && parsed.repro_cmd && req.executeRepro && targetCwd) {
          const execRes = await this.reproRunner(
            parsed.repro_cmd,
            targetCwd,
            req.reproTimeoutMs ?? DEFAULT_REPRO_TIMEOUT_MS,
          );
          reproExitCode = execRes.exitCode;
          reproOutput = execRes.output;
          if (execRes.exitCode === 0) {
            status = "inconclusive";
            evidence.push(
              `Independent repro command exited 0 and failed to reproduce defect: ${parsed.repro_cmd}`,
            );
            summary = "Downgraded veto to inconclusive because repro_cmd exited 0.";
          }
        }

        const blocksSubmission = status === "veto" && Boolean(parsed.repro_cmd?.trim());
        verdict = {
          status,
          blocksSubmission,
          ...(parsed.repro_cmd ? { repro_cmd: parsed.repro_cmd } : {}),
          ...(reproExitCode !== undefined ? { repro_exit_code: reproExitCode } : {}),
          ...(reproOutput !== undefined ? { repro_output: reproOutput } : {}),
          counterfactual_checks: parsed.counterfactual_checks,
          evidence,
          summary,
          verifierSessionId: verifier.sessionId,
          ...(latestSession.usage ? { usage: latestSession.usage } : {}),
        };
      }
    } finally {
      await this.client
        .stop({ fromSessionId: req.parentSessionId, to: verifier.sessionId })
        .catch(() => {});
    }

    if (verdict.blocksSubmission) {
      appendTeamTelemetryEvent(this.telemetryPath, {
        event: "verify_veto",
        parentSessionId: req.parentSessionId,
        sessionId: verdict.verifierSessionId,
        role: "verifier",
        status: verdict.status,
        blocksSubmission: true,
        reproCmd: verdict.repro_cmd,
        usage: verdict.usage,
        detail: verdict.summary,
      });
    }

    appendTeamTelemetryEvent(this.telemetryPath, {
      event: "verify_result",
      parentSessionId: req.parentSessionId,
      sessionId: verdict.verifierSessionId,
      role: "verifier",
      status: verdict.status,
      blocksSubmission: verdict.blocksSubmission,
      reproCmd: verdict.repro_cmd,
      usage: verdict.usage,
      detail: verdict.summary,
    });

    return verdict;
  }

  async status(params?: { blindGroup?: string }): Promise<TeamStatusResult> {
    const all = await this.client.list();
    const members = params?.blindGroup
      ? all.filter((m) => m.blindGroup === params.blindGroup)
      : all;

    const byRole: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    const groupMap = new Map<string, { members: number; active: number }>();
    const usage: Required<TeamUsage> = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      wallMs: 0,
    };

    let activeMembers = 0;
    for (const member of members) {
      const roleKey = member.role ?? "unassigned";
      byRole[roleKey] = (byRole[roleKey] ?? 0) + 1;
      byStatus[member.status] = (byStatus[member.status] ?? 0) + 1;
      const isActive = member.status === "working" || member.status === "idle";
      if (isActive) activeMembers += 1;
      if (member.blindGroup) {
        const entry = groupMap.get(member.blindGroup) ?? { members: 0, active: 0 };
        entry.members += 1;
        if (isActive) entry.active += 1;
        groupMap.set(member.blindGroup, entry);
      }
      addUsage(usage, member.usage);
    }

    const groups = [...groupMap.entries()].map(([blindGroup, info]) => ({
      blindGroup,
      members: info.members,
      active: info.active,
    }));

    const telemetryEvents = this.telemetryPath
      ? readTeamTelemetryEvents(this.telemetryPath).length
      : undefined;

    return {
      totalMembers: members.length,
      activeMembers,
      byRole,
      byStatus,
      groups,
      usage,
      members,
      ...(telemetryEvents !== undefined ? { telemetryEvents } : {}),
    };
  }

  async stop(params: {
    fromSessionId: string;
    target?: string;
    blindGroup?: string;
    all?: boolean;
  }): Promise<TeamStopResult> {
    const targets: string[] = [];
    if (params.target) {
      targets.push(params.target);
    } else if (params.blindGroup || params.all) {
      const all = await this.client.list();
      for (const m of all) {
        if (m.sessionId === params.fromSessionId) continue;
        if (params.blindGroup && m.blindGroup !== params.blindGroup) continue;
        if (params.all && m.parentId !== params.fromSessionId) continue;
        if (m.status === "exited") continue;
        targets.push(m.sessionId);
      }
    } else {
      throw new Error("Specify a target session, --blind-group <id>, or --all for team stop");
    }

    const stopped: string[] = [];
    const failed: Array<{ sessionId: string; error: string }> = [];

    for (const id of targets) {
      try {
        await this.client.stop({ fromSessionId: params.fromSessionId, to: id });
        stopped.push(id);
      } catch (err) {
        failed.push({
          sessionId: id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    appendTeamTelemetryEvent(this.telemetryPath, {
      event: "stop",
      parentSessionId: params.fromSessionId,
      blindGroup: params.blindGroup,
      detail: `stopped=${stopped.length} failed=${failed.length}`,
    });

    return { stopped, failed };
  }

  private async waitUntilSettled(
    sessionId: string,
    viewerSessionId: string | undefined,
    totalWaitMs: number,
  ) {
    const deadline = Date.now() + Math.max(0, totalWaitMs);
    let last = await this.client.wait({
      viewerSessionId,
      to: sessionId,
      waitMs: Math.min(totalWaitMs, MAX_WAIT_SLICE_MS),
    });
    while ((last.timedOut || last.status === "timeout") && last.active === true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      last = await this.client.wait({
        viewerSessionId,
        to: sessionId,
        waitMs: Math.min(remaining, MAX_WAIT_SLICE_MS),
      });
    }
    return last;
  }

  private async readMemberDiff(
    member: TeamMemberSummary,
    viewerSessionId?: string,
  ): Promise<string | undefined> {
    if (this.client.diff) {
      try {
        const res = await this.client.diff({
          sessionRef: member.sessionId,
          viewerSessionId,
        });
        if (res.diff.trim()) return clampBytes(res.diff, MAX_DIFF_BYTES);
      } catch {
        // Fallback to local worktreePath diff below.
      }
    }
    if (member.worktreePath) {
      try {
        const diff = await this.diffReader(member.worktreePath);
        if (diff.trim()) return diff;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}
