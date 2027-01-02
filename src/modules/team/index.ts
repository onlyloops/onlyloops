import fs from "node:fs";
import path from "node:path";
import type {
  ModelTransport,
  OnlyLoopsModule,
  ProviderConfig,
  ReasoningEffort,
} from "../../core/types.js";
import { assembleKernel } from "../../runtime.js";
import { createLocalMeshHost, type LocalMeshHost } from "../protocol-daemon/index.js";
import type { SandboxMode } from "../sandbox-guard/sandbox.js";
import { buildTeamPromptFragment } from "./prompt.js";
import { resolveTeamTelemetryPath } from "./telemetry.js";

export * from "./types.js";
export * from "./schema.js";
export * from "./prompt.js";
export * from "./telemetry.js";
export * from "./orchestrator.js";
export * from "./cli.js";

export const DEFAULT_TEAM_SPAWNS_PER_HOUR = 32;

export interface TeamModuleOptions {
  enabled?: boolean;
  sessionDir?: string;
}

const TRUTHY_ENV = new Set(["1", "true", "yes", "on"]);

export function isTeamModeEnabled(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (flags.team === true) return true;
  if (typeof flags.team === "string") {
    return TRUTHY_ENV.has(flags.team.trim().toLowerCase());
  }
  const raw = env.ONLYLOOPS_TEAM?.trim().toLowerCase();
  return raw ? TRUTHY_ENV.has(raw) : false;
}

/**
 * Team orchestration module.
 * Zero resident prompt overhead when `enabled` is false or omitted.
 */
export function createTeamModule(options: TeamModuleOptions = {}): OnlyLoopsModule {
  const enabled = Boolean(options.enabled);
  const telemetryPath = enabled ? resolveTeamTelemetryPath(options.sessionDir) : undefined;
  return {
    name: "team",
    promptFragment() {
      return buildTeamPromptFragment(enabled);
    },
    onSessionStart() {
      if (telemetryPath) {
        fs.mkdirSync(path.dirname(telemetryPath), { recursive: true });
      }
    },
  };
}

export interface TeamLocalMeshOptions {
  enabled: boolean;
  sessionsRoot: string;
  model?: string;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
  promptCacheKey?: string;
  contextWindow?: number;
  maxTurns?: number;
  sandboxMode: SandboxMode;
  allowNetwork?: boolean;
  appendSystemPrompt?: string;
  loadUserInstructions?: boolean;
  loadProjectInstructions?: boolean;
  memorySearch?: boolean;
  spawnsPerHour?: number;
  consultsPerHour?: number;
  providers?: ProviderConfig[];
  transport?: ModelTransport;
  env?: NodeJS.ProcessEnv;
}

/**
 * Bootstraps an in-process Unix-socket local mesh for `--team` sessions.
 * Child sessions run without coordinator prompt injection; `fresh: true` verifiers
 * also omit inherited appendSystemPrompt and memory-search context.
 */
export function createTeamLocalMeshHost(options: TeamLocalMeshOptions): LocalMeshHost {
  const spawnsPerHour = options.spawnsPerHour ?? DEFAULT_TEAM_SPAWNS_PER_HOUR;
  return createLocalMeshHost({
    enabled: options.enabled,
    sessionsRoot: options.sessionsRoot,
    defaultSandboxMode: options.sandboxMode,
    meshOptions: {
      spawnsPerHour,
      ...(options.consultsPerHour !== undefined ? { consultsPerHour: options.consultsPerHour } : {}),
    },
    env: options.env,
    factory: {
      createSession({
        sessionId,
        cwd,
        sessionDir,
        model,
        providerId,
        sandboxMode,
        fresh,
        sessionToken,
        sessionEnv,
        runtimeState,
      }) {
        return assembleKernel({
          sessionId,
          sessionDir,
          cwd,
          model: model ?? options.model,
          providerId: providerId ?? options.providerId,
          reasoningEffort: options.reasoningEffort,
          promptCacheKey: options.promptCacheKey,
          contextWindow: options.contextWindow,
          maxTurns: options.maxTurns,
          sandboxMode: sandboxMode ?? options.sandboxMode,
          allowNetwork: options.allowNetwork,
          appendSystemPrompt: fresh ? undefined : options.appendSystemPrompt,
          loadUserInstructions: options.loadUserInstructions,
          loadProjectInstructions: options.loadProjectInstructions,
          memorySearchSessionsRoot: options.sessionsRoot,
          memorySearch: fresh ? false : options.memorySearch,
          providers: options.providers,
          transport: options.transport,
          runtimeState,
          extraEnv: sessionEnv,
          extraSecrets: sessionToken ? [sessionToken] : undefined,
        }).kernel;
      },
    },
  });
}
