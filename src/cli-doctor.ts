import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  discoverExtensionPaths,
  loadMcpServers,
  loadOnlyloopsSettings,
  loadUserInstructions,
  McpBridgeManager,
  resolveProjectMcpConfigPath,
  resolveProjectTrust,
  resolveUserInstructionsPath,
  type DefaultProjectTrust,
  type ExtensionSource,
  type OnlyloopsSettings,
  type ProjectTrustDecision,
  type ProjectTrustGatedSettingKey,
  type ResolvedProjectTrust,
} from "./index.js";
import { inspectRuntime } from "./onboarding.js";

function sameCanonicalPath(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

export function resolveTrustOverride(
  flags: Record<string, string | boolean>,
): ProjectTrustDecision | undefined {
  const wantApprove = Boolean(flags["allow-project-extensions"] || flags.approve);
  const wantDeny = Boolean(flags["no-approve"]);
  if (wantApprove && wantDeny) {
    throw new Error("Cannot combine --approve/--allow-project-extensions with --no-approve.");
  }
  return wantApprove ? "allow" : wantDeny ? "deny" : undefined;
}

export function resolveCliSettingsAndTrust(settingsCwd: string, flags: Record<string, string | boolean>) {
  const trustDecisionOverride = resolveTrustOverride(flags);
  const projectTrustOverride: boolean | undefined =
    trustDecisionOverride === "allow" ? true : trustDecisionOverride === "deny" ? false : undefined;
  const loadedSettings = loadOnlyloopsSettings({ cwd: settingsCwd });
  const projectTrust = resolveProjectTrust(settingsCwd, {
    override: trustDecisionOverride,
    defaultTrust: loadedSettings.settings.defaultProjectTrust,
  });
  const settings: OnlyloopsSettings = projectTrust.trusted
    ? { ...loadedSettings.settings, ...loadedSettings.projectGatedSettings }
    : loadedSettings.settings;
  const withheldProjectSettings = projectTrust.trusted ? [] : loadedSettings.withheldProjectKeys;
  return { trustDecisionOverride, projectTrustOverride, loadedSettings, projectTrust, settings, withheldProjectSettings };
}

export function findProjectMcpConfig(cwd: string, homeDir = os.homedir()): string | undefined {
  const projectPath = resolveProjectMcpConfigPath(cwd);
  if (!fs.existsSync(projectPath)) return undefined;
  const userPath = path.join(homeDir, ".onlyloops", "mcp.json");
  if (fs.existsSync(userPath) && sameCanonicalPath(projectPath, userPath)) return undefined;
  return projectPath;
}

export function warnUntrustedProjectResources(params: {
  cwd: string;
  projectPath?: string;
  withheldProjectKeys?: readonly ProjectTrustGatedSettingKey[];
  hasExplicitMcpConfig: boolean;
  trusted: boolean;
}): void {
  if (params.trusted) return;
  if (params.withheldProjectKeys && params.withheldProjectKeys.length > 0) {
    process.stderr.write(
      `[trust:warning] Ignoring untrusted project settings in ${params.projectPath ?? path.join(params.cwd, ".onlyloops", "settings.json")} (${params.withheldProjectKeys.join(", ")}). Run "onlyloops trust allow ${params.cwd}" or pass --approve.\n`,
    );
  }
  if (!params.hasExplicitMcpConfig) {
    const projectMcp = findProjectMcpConfig(params.cwd);
    if (projectMcp) {
      process.stderr.write(
        `[trust:warning] Ignoring untrusted project MCP config ${projectMcp}. Run "onlyloops trust allow ${params.cwd}" or pass --approve.\n`,
      );
    }
  }
}

export interface BuildDoctorReportParams {
  cwd: string;
  sessionsRoot: string;
  mcpConfigPath?: string;
  mcpOAuthTokensPath?: string;
  projectTrust: ResolvedProjectTrust;
  defaultProjectTrust?: DefaultProjectTrust;
  extensionsEnabled: boolean;
  userExtensions: string[];
  projectExtensions: string[];
  cliExtensionPaths: string[];
  withheldProjectSettings: ProjectTrustGatedSettingKey[];
}

export function buildDoctorReport(params: BuildDoctorReportParams) {
  const mcpServers = new McpBridgeManager(
    loadMcpServers({
      configPath: params.mcpConfigPath,
      oauthTokensPath: params.mcpOAuthTokensPath,
      cwd: params.cwd,
      allowProjectConfig: params.projectTrust.trusted,
    }),
  ).listServers();

  const loadedUserInstructions = loadUserInstructions();
  const userInstructions = loadedUserInstructions
    ? {
        path: loadedUserInstructions.path,
        loaded: true,
        bytes: loadedUserInstructions.bytes,
        truncated: loadedUserInstructions.truncated,
      }
    : {
        path: resolveUserInstructionsPath(),
        loaded: false,
      };

  const activeExtensions: Array<{ path: string; source: ExtensionSource }> = params.extensionsEnabled
    ? discoverExtensionPaths({
        cwd: params.cwd,
        paths: [...params.userExtensions, ...params.cliExtensionPaths],
        projectPaths: params.projectExtensions,
        allowProjectExtensions: params.projectTrust.trusted,
        defaultProjectTrust: params.defaultProjectTrust,
      })
    : [];

  const withheldProjectExtensions: Array<{ path: string; source: ExtensionSource }> =
    params.extensionsEnabled && !params.projectTrust.trusted
      ? discoverExtensionPaths({
          cwd: params.cwd,
          paths: [...params.userExtensions, ...params.cliExtensionPaths],
          projectPaths: params.projectExtensions,
          allowProjectExtensions: true,
          defaultProjectTrust: params.defaultProjectTrust,
        }).filter((entry) => entry.source === "project")
      : [];

  const hasExplicitMcpConfig = Boolean(params.mcpConfigPath || process.env.ONLYLOOPS_MCP_CONFIG?.trim());
  const withheldProjectMcpConfig =
    !hasExplicitMcpConfig && !params.projectTrust.trusted
      ? findProjectMcpConfig(params.cwd)
      : undefined;

  return {
    ...inspectRuntime(),
    sessionsRoot: params.sessionsRoot,
    userInstructions,
    projectTrust: {
      decision: params.projectTrust.decision,
      source: params.projectTrust.source,
      ...(params.projectTrust.matchedPath ? { matchedPath: params.projectTrust.matchedPath } : {}),
      canonicalCwd: params.projectTrust.canonicalCwd,
      ...(params.projectTrust.error ? { error: params.projectTrust.error } : {}),
    },
    extensions: {
      enabled: params.extensionsEnabled,
      active: activeExtensions,
      withheldProject: withheldProjectExtensions,
    },
    mcpServers,
    withheldProjectSettings: params.withheldProjectSettings,
    ...(withheldProjectMcpConfig ? { withheldProjectMcpConfig } : {}),
  };
}
