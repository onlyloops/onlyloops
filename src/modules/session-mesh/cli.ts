import { readSessionRuntime } from "../../session-runtime.js";
import { postDaemonRpc } from "./rpc.js";

function printSessionHelp(): void {
  console.log(`Usage: onlyloops session <action> [args] [options]

Actions:
  list                                        List live sessions managed by the daemon
  peek <target> [--turns N]                   Inspect recent prompt/answer turns of a session
  ask <target> <question> [options]           Consult another live session (async wake or --wait-ms)
  spawn <prompt> [options]                    Spawn a child session under the current session
  steer <target> <message> [options]          Inject a message into an active child turn without aborting
  stop <target>                               Abort and close a direct child session
  wait <target> [--wait-ms N]                 Wait until a session finishes its active and queued turns
  diff <target>                               Read detached git worktree diff for a session
  reveal-group <groupId>                      Unseal a blind group so sibling sessions may peek/ask each other

Options:
  --turns <n>                                 Max recent turns for peek (up to 8)
  --prompt <text>                             Explicit question/prompt/message text
  --urgent                                    Interrupt target child turn and run this question next
  --wait-ms <ms>                              Wait synchronously up to N ms (ask/wait)
  --name <name>                               Human-friendly name for spawned child session
  --cwd <dir>                                 Working directory for spawned child session
  --model <model>                             Optional model override for spawned child session
  --blind-group <groupId>                     Assign spawned child to a sealed blind group
  --role <role>                               Role tag: explorer | worker | verifier
  --worktree                                  Run spawned child in a detached git worktree
  --fresh                                     Start spawned child with fresh context
  --no-report-back                            Do not report child completion back to parent
  --from <sessionId>                          Caller session ID (default: $ONLYLOOPS_SESSION/runtime.json)
  --url <url> --token <token>                 Daemon RPC endpoint (http(s):// or unix://) and Bearer token
  --socket <path>                             Unix domain socket path (shorthand for --url unix://<path>)
  --json                                      Compact JSON output

Runtime file:
  $ONLYLOOPS_SESSION/runtime.json             Auto-written inside daemon and local-mesh sessions`);
}

export async function sessionCommand(args: string[], flags: Record<string, string | boolean>) {
  const [action, target, ...rest] = args;
  if (flags.help || !action || action === "help") {
    printSessionHelp();
    return;
  }
  const option = (key: string) => {
    const value = flags[key];
    if (value === true) throw new Error(`--${key} needs a value`);
    return typeof value === "string" ? value : undefined;
  };
  const booleanFlag = (key: string) => {
    const value = flags[key];
    if (typeof value === "boolean" || value === undefined) return value;
    if (value === "true") return true;
    if (value === "false") return false;
    throw new Error(`--${key} expects true or false`);
  };
  const number = (key: string) => {
    const value = option(key);
    if (value === undefined) return undefined;
    if (!Number.isFinite(Number(value))) throw new Error(`Invalid --${key}`);
    return Number(value);
  };
  const runtime = readSessionRuntime();
  const from = option("from") ?? runtime?.sessionId;
  const waitMs = number("wait-ms");
  let method = `sessions.${action}`;
  let params: object;
  switch (action) {
    case "list": params = {}; break;
    case "peek": params = { sessionRef: target, viewerSessionId: from, turns: number("turns") }; break;
    case "ask": params = { fromSessionId: from, to: target, question: option("prompt") ?? rest.join(" "), urgent: booleanFlag("urgent"), waitMs }; break;
    case "spawn":
      params = {
        parentSessionId: from,
        prompt: option("prompt") ?? args.slice(1).join(" "),
        name: option("name"),
        cwd: option("cwd"),
        model: option("model"),
        blindGroup: option("blind-group"),
        role: option("role"),
        worktree: booleanFlag("worktree"),
        fresh: booleanFlag("fresh"),
        reportBack: !booleanFlag("no-report-back"),
      };
      break;
    case "steer": params = { fromSessionId: from, to: target, message: option("prompt") ?? rest.join(" ") }; break;
    case "stop": params = { fromSessionId: from, to: target }; break;
    case "wait": params = { viewerSessionId: from, to: target, waitMs }; break;
    case "diff": params = { viewerSessionId: from, to: target }; break;
    case "reveal-group":
      method = "session.revealGroup";
      params = { fromSessionId: from, groupId: target };
      break;
    default: throw new Error("Expected session list, peek, ask, spawn, steer, stop, wait, diff or reveal-group");
  }
  const socketOpt = option("socket");
  const url = socketOpt ? `unix://${socketOpt}` : (option("url") ?? runtime?.daemon?.url);
  const token = option("token") ?? runtime?.daemon?.token;
  if (!url || !token) {
    throw new Error("Run inside a daemon session ($ONLYLOOPS_SESSION/runtime.json) or pass --url/--socket and --token");
  }
  const result = await postDaemonRpc(url, token, method, params, {
    ...(action === "wait" && waitMs !== undefined ? { timeoutMs: waitMs + 5_000 } : {}),
  });
  console.log(JSON.stringify(result, null, flags.json ? undefined : 2));
}
