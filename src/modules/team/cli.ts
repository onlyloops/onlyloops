import fs from "node:fs";
import path from "node:path";
import { readSessionRuntime } from "../../session-runtime.js";
import { postDaemonRpc } from "../session-mesh/rpc.js";
import type { SandboxMode } from "../sandbox-guard/sandbox.js";
import { TeamOrchestrator, createSafeReproRunner } from "./orchestrator.js";
import { isTeamRole } from "./schema.js";
import { resolveTeamTelemetryPath } from "./telemetry.js";
import type {
  TeamMemberSummary,
  TeamMeshClient,
  TeamPeekResult,
  TeamRevealResult,
  TeamRole,
  TeamSpawnRequest,
  TeamWaitResult,
} from "./types.js";

export const TEAM_VETO_EXIT_CODE = 6;

function printTeamHelp(): void {
  console.log(`Usage: onlyloops team <action> [args] [options]

Actions:
  spawn <prompt> [options]                    Spawn a team member (explorer, worker, or verifier)
  gather --blind-group <id> [options]         Wait, reveal blind group, and aggregate anonymized evidence
  verify [options]                            Spawn a fresh blind verifier (task + git diff + sandbox only)
  status [--blind-group <id>]                 Show team members, groups, and aggregated usage
  stop <target> | --blind-group <id> | --all  Stop team session(s) and clean up worktrees

Options:
  --role <explorer|worker|verifier>           Team role for spawn (default: explorer)
  --blind-group <id>                          Blind isolation group identifier
  --worktree                                  Allocate an isolated detached git worktree
  --fresh                                     Start child session with zero prior context
  --name <name>                               Human-friendly name for spawned member
  --model <model>                             Override model for spawned member or verifier
  --provider <provider>                       Override provider id for spawned member or verifier
  --cwd <dir>                                 Working directory for spawned member or verifier
  --prompt <text> | --prompt-file <path>      Explicit prompt text or file for spawn
  --task <text> | --task-file <path>          Task specification for verify (no author rationale)
  --diff-file <path> | --from-session <id>    Explicit diff file or target session worktree for verify
  --execute-repro                             Independently run repro_cmd locally when verify returns veto
  --no-reveal                                 Do not call revealBlindGroup during gather
  --no-diff                                   Omit worktree diffs from gather output
  --wait-ms <ms>                              Wait timeout in milliseconds
  --from <sessionId>                          Caller session id (default: $ONLYLOOPS_SESSION/runtime.json)
  --url <url> | --socket <path>               Daemon RPC endpoint (http(s):// or unix://)
  --token <token>                             Daemon Bearer token
  --json                                      Compact JSON output`);
}

export async function callTeamDaemonRpc(
  endpoint: string,
  token: string,
  method: string,
  params: object,
  timeoutMs = 30_000,
): Promise<unknown> {
  return postDaemonRpc(endpoint, token, method, params, { timeoutMs });
}

export function createDaemonTeamMeshClient(
  endpoint: string,
  token: string,
  rpc: typeof callTeamDaemonRpc = callTeamDaemonRpc,
): TeamMeshClient {
  return {
    async list(): Promise<TeamMemberSummary[]> {
      const res = await rpc(endpoint, token, "sessions.list", {});
      if (Array.isArray(res)) return res as TeamMemberSummary[];
      if (res && typeof res === "object" && Array.isArray((res as { sessions?: unknown }).sessions)) {
        return (res as { sessions: TeamMemberSummary[] }).sessions;
      }
      return [];
    },
    async spawn(input: TeamSpawnRequest): Promise<TeamMemberSummary> {
      return (await rpc(endpoint, token, "sessions.spawn", input)) as TeamMemberSummary;
    },
    async peek(params): Promise<TeamPeekResult> {
      const res = (await rpc(endpoint, token, "sessions.peek", params)) as
        | TeamPeekResult
        | Array<{ prompt: string; answer: string }>;
      if (Array.isArray(res)) return { turns: res };
      return res;
    },
    async wait(params): Promise<TeamWaitResult> {
      const timeoutMs = Math.max(15_000, (params.waitMs ?? 30_000) + 15_000);
      return (await rpc(endpoint, token, "sessions.wait", params, timeoutMs)) as TeamWaitResult;
    },
    async stop(params): Promise<unknown> {
      return rpc(endpoint, token, "sessions.stop", params);
    },
    async revealBlindGroup(groupId: string, callerSessionId?: string): Promise<TeamRevealResult> {
      const payload = { groupId, ...(callerSessionId ? { fromSessionId: callerSessionId } : {}) };
      try {
        return (await rpc(endpoint, token, "session.revealGroup", payload)) as TeamRevealResult;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/unknown\s+rpc\s+method|unknown\s+method|not\s+found|unsupported/i.test(msg)) {
          return (await rpc(endpoint, token, "sessions.revealGroup", payload)) as TeamRevealResult;
        }
        throw err;
      }
    },
    async diff(params): Promise<{ diff: string; worktreePath?: string }> {
      const res = (await rpc(endpoint, token, "sessions.diff", {
        to: params.sessionRef,
        ...(params.viewerSessionId ? { viewerSessionId: params.viewerSessionId } : {}),
      })) as { diff?: string; worktreePath?: string } | undefined;
      return {
        diff: res?.diff ?? "",
        ...(res?.worktreePath ? { worktreePath: res.worktreePath } : {}),
      };
    },
  };
}

export interface TeamCommandDeps {
  orchestrator?: TeamOrchestrator;
  stdout?: (text: string) => void;
  setExitCode?: (code: number) => void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export async function teamCommand(
  args: string[],
  flags: Record<string, string | boolean>,
  deps: TeamCommandDeps = {},
): Promise<void> {
  const [action, ...rest] = args;
  const write = deps.stdout ?? ((line: string) => console.log(line));
  const setExitCode = deps.setExitCode ?? ((code: number) => { process.exitCode = code; });
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;

  if (flags.help || !action || action === "help") {
    printTeamHelp();
    return;
  }

  const option = (key: string): string | undefined => {
    const value = flags[key];
    if (value === true) throw new Error(`--${key} needs a value`);
    return typeof value === "string" ? value : undefined;
  };
  const bool = (key: string): boolean => {
    const value = flags[key];
    if (value === undefined || value === false) return false;
    if (value === true || value === "true") return true;
    if (value === "false") return false;
    throw new Error(`--${key} expects true or false`);
  };
  const num = (key: string): number | undefined => {
    const raw = option(key);
    if (raw === undefined) return undefined;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid --${key}`);
    return parsed;
  };

  const runtime = readSessionRuntime(undefined, env);
  const from = option("from") ?? runtime?.sessionId;

  let orchestrator = deps.orchestrator;
  let meshClient: TeamMeshClient | undefined;
  if (!orchestrator) {
    const socketOpt = option("socket");
    const endpoint = socketOpt ? `unix://${socketOpt}` : (option("url") ?? runtime?.daemon?.url);
    const token = option("token") ?? runtime?.daemon?.token;
    if (!endpoint || !token) {
      throw new Error(
        "Team commands require an active local mesh ($ONLYLOOPS_SESSION/runtime.json) or --url/--socket and --token",
      );
    }
    meshClient = createDaemonTeamMeshClient(endpoint, token);
    let reproSandboxMode: SandboxMode = "off";
    const sandboxFlag = option("sandbox");
    if (sandboxFlag === "off" || sandboxFlag === "workspace-write" || sandboxFlag === "read-only") {
      reproSandboxMode = sandboxFlag;
    } else if (action === "verify" && bool("execute-repro") && from) {
      const caller = (await meshClient.list()).find((m) => m.sessionId === from);
      if (caller?.sandboxMode) reproSandboxMode = caller.sandboxMode;
    }
    orchestrator = new TeamOrchestrator({
      client: meshClient,
      telemetryPath: resolveTeamTelemetryPath(undefined, env),
      reproRunner: createSafeReproRunner({
        sandboxMode: reproSandboxMode,
        sessionDir: env.ONLYLOOPS_SESSION,
        extraSecrets: [token],
        env,
      }),
    });
  }

  const formatOutput = (data: unknown): string =>
    JSON.stringify(data, null, flags.json ? undefined : 2);

  switch (action) {
    case "spawn": {
      if (!from) throw new Error("Missing caller session id: run inside a team session or pass --from");
      const rawRole = option("role");
      let role: TeamRole | undefined;
      if (rawRole !== undefined) {
        if (!isTeamRole(rawRole)) {
          throw new Error(`Invalid --role "${rawRole}": expected explorer | worker | verifier`);
        }
        role = rawRole;
      }
      const promptFile = option("prompt-file");
      const prompt = promptFile
        ? fs.readFileSync(path.resolve(cwd, promptFile), "utf8").trim()
        : (option("prompt") ?? rest.join(" ").trim());
      if (!prompt) throw new Error("Missing prompt for `onlyloops team spawn`");

      const cwdOpt = option("cwd");
      const summary = await orchestrator.spawn({
        parentSessionId: from,
        prompt,
        role,
        name: option("name"),
        cwd: cwdOpt ? path.resolve(cwd, cwdOpt) : cwd,
        model: option("model"),
        providerId: option("provider"),
        blindGroup: option("blind-group"),
        worktree: flags.worktree !== undefined ? bool("worktree") : undefined,
        fresh: flags.fresh !== undefined ? bool("fresh") : undefined,
        reportBack: flags["report-back"] !== undefined ? bool("report-back") : false,
      });
      const waitMs = num("wait-ms");
      if (waitMs !== undefined && waitMs > 0 && meshClient) {
        const waited = await meshClient.wait({
          viewerSessionId: from,
          to: summary.sessionId,
          waitMs,
        });
        write(formatOutput({ session: waited.session ?? summary, wait: waited }));
        return;
      }
      write(formatOutput(summary));
      return;
    }

    case "gather": {
      const blindGroup = option("blind-group") ?? rest[0];
      if (!blindGroup) throw new Error("Missing --blind-group <id> for `onlyloops team gather`");
      const result = await orchestrator.gather({
        blindGroup,
        viewerSessionId: from,
        waitMs: num("wait-ms"),
        reveal: !bool("no-reveal"),
        includeDiff: !bool("no-diff"),
      });
      write(formatOutput(result));
      return;
    }

    case "verify": {
      if (!from) throw new Error("Missing caller session id: run inside a team session or pass --from");
      const taskFile = option("task-file");
      const task = taskFile
        ? fs.readFileSync(path.resolve(cwd, taskFile), "utf8")
        : (option("task") ?? rest.join(" ").trim());
      if (!task.trim()) throw new Error("Missing --task <text> or --task-file <path> for `onlyloops team verify`");

      const diffFile = option("diff-file");
      const diff = diffFile ? fs.readFileSync(path.resolve(cwd, diffFile), "utf8") : undefined;
      const fromSession = option("from-session");
      const cwdOpt = option("cwd");
      const targetCwd = cwdOpt ? path.resolve(cwd, cwdOpt) : (fromSession ? undefined : cwd);

      const verdict = await orchestrator.verify({
        parentSessionId: from,
        task,
        diff,
        fromSession,
        targetCwd,
        model: option("model"),
        providerId: option("provider"),
        waitMs: num("wait-ms"),
        executeRepro: bool("execute-repro"),
      });
      write(formatOutput(verdict));
      if (verdict.blocksSubmission) {
        setExitCode(TEAM_VETO_EXIT_CODE);
      }
      return;
    }

    case "status": {
      const result = await orchestrator.status({
        blindGroup: option("blind-group") ?? rest[0],
      });
      write(formatOutput(result));
      return;
    }

    case "stop": {
      if (!from) throw new Error("Missing caller session id: run inside a team session or pass --from");
      const result = await orchestrator.stop({
        fromSessionId: from,
        target: rest[0],
        blindGroup: option("blind-group"),
        all: bool("all"),
      });
      write(formatOutput(result));
      return;
    }

    default:
      throw new Error(`Unknown team action "${action}". Expected spawn, gather, verify, status, or stop.`);
  }
}
