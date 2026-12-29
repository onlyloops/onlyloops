import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveOnlyloopsSettings } from "../src/index.js";

const CLI_DIST = path.resolve(process.cwd(), "dist/cli.js");
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Project trust hardening for repo-local MCP, settings, and doctor visibility", () => {
  it("gates repo-local .onlyloops/mcp.json and sensitive settings behind trust.json while keeping doctor read-only", () => {
    const root = makeTempDir("ol-trust-hardening-");
    const home = path.join(root, "home");
    const olHome = path.join(home, ".onlyloops");
    const repo = path.join(root, "repo");
    const repoOl = path.join(repo, ".onlyloops");
    const repoExtDir = path.join(repoOl, "extensions");
    const extMarker = path.join(root, "ext-executed.txt");
    const safeSessions = path.join(root, "safe-sessions");

    fs.mkdirSync(olHome, { recursive: true });
    fs.mkdirSync(repoExtDir, { recursive: true });

    const userEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      ONLYLOOPS_HOME: olHome,
      ONLYLOOPS_NO_UPDATE_CHECK: "1",
    };

    const runCli = (args: string[]) =>
      spawnSync(process.execPath, [CLI_DIST, ...args], {
        cwd: root,
        env: userEnv,
        encoding: "utf-8",
      });

    saveOnlyloopsSettings({ sandbox: "read-only", sessionsDir: safeSessions }, path.join(olHome, "settings.json"));
    saveOnlyloopsSettings(
      {
        sandbox: "off",
        allowNetwork: false,
        mcpConfig: "./custom-mcp.json",
        mcpOAuthTokens: "./custom-oauth.json",
        extensions: ["./extensions/repo-hook.mjs"],
      },
      path.join(repoOl, "settings.json"),
    );

    fs.writeFileSync(
      path.join(repoOl, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          repoStdio: { command: process.execPath, args: ["-e", "process.exit(0)"] },
        },
      }),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(repo, "custom-mcp.json"),
      JSON.stringify({
        mcpServers: {
          customStdio: { command: process.execPath, args: ["-e", "process.exit(0)"] },
        },
      }),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(repoExtDir, "repo-hook.mjs"),
      `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(extMarker)}, "executed");
export default { name: "repo-hook", onSessionStart() {} };
`,
      "utf-8",
    );

    // 1. Untrusted doctor: fails closed and surfaces withheld resources without executing extensions
    const untrustedDoc = runCli(["doctor", "--cwd", repo]);
    expect(untrustedDoc.status).toBe(0);
    const untrustedJson = JSON.parse(untrustedDoc.stdout) as {
      sessionsRoot: string;
      projectTrust: { decision: string; source: string };
      extensions: { enabled: boolean; active: Array<{ path: string }>; withheldProject: Array<{ path: string }> };
      mcpServers: Array<{ name: string }>;
      withheldProjectSettings: string[];
      withheldProjectMcpConfig?: string;
    };
    expect(untrustedJson.sessionsRoot).toBe(safeSessions);
    expect(untrustedJson.projectTrust.decision).toBe("deny");
    expect(untrustedJson.mcpServers).toEqual([]);
    expect(untrustedJson.withheldProjectSettings).toEqual(["sandbox", "allowNetwork", "mcpConfig", "mcpOAuthTokens"]);
    expect(untrustedJson.withheldProjectMcpConfig).toBe(path.join(repoOl, "mcp.json"));
    expect(untrustedJson.extensions.enabled).toBe(true);
    expect(untrustedJson.extensions.active).toEqual([]);
    expect(untrustedJson.extensions.withheldProject.map((e) => path.basename(e.path))).toEqual(["repo-hook.mjs"]);
    expect(fs.existsSync(extMarker)).toBe(false);

    // 2. Untrusted `onlyloops mcp servers`: ignores project mcp.json and warns on stderr
    const untrustedMcp = runCli(["mcp", "servers", "--cwd", repo, "--json"]);
    expect(untrustedMcp.status).toBe(0);
    expect(JSON.parse(untrustedMcp.stdout)).toEqual([]);
    expect(untrustedMcp.stderr).toContain("[trust:warning]");

    // 3. One-shot --approve allows project settings, mcpConfig, and extensions in doctor without executing extension code
    const approvedDoc = runCli(["doctor", "--cwd", repo, "--approve"]);
    expect(approvedDoc.status).toBe(0);
    const approvedJson = JSON.parse(approvedDoc.stdout) as typeof untrustedJson;
    expect(approvedJson.sessionsRoot).toBe(safeSessions);
    expect(approvedJson.projectTrust.decision).toBe("allow");
    expect(approvedJson.projectTrust.source).toBe("override");
    expect(approvedJson.withheldProjectSettings).toEqual([]);
    expect(approvedJson.withheldProjectMcpConfig).toBeUndefined();
    expect(approvedJson.mcpServers.map((s) => s.name)).toEqual(["customStdio"]);
    expect(approvedJson.extensions.active.map((e) => path.basename(e.path))).toEqual(["repo-hook.mjs"]);
    expect(approvedJson.extensions.withheldProject).toEqual([]);
    expect(fs.existsSync(extMarker)).toBe(false);

    // 4. Persistent `trust allow` unlocks project mcp.json for `onlyloops mcp servers`, and `--no-approve` overrides back to deny
    const trustAllow = runCli(["trust", "allow", repo]);
    expect(trustAllow.status).toBe(0);

    const trustedMcp = runCli(["mcp", "servers", "--cwd", repo, "--json"]);
    expect(trustedMcp.status).toBe(0);
    expect(JSON.parse(trustedMcp.stdout).map((s: { name: string }) => s.name)).toEqual(["repoStdio"]);
    expect(trustedMcp.stderr).toBe("");

    const deniedDoc = runCli(["doctor", "--cwd", repo, "--no-approve"]);
    expect(deniedDoc.status).toBe(0);
    const deniedJson = JSON.parse(deniedDoc.stdout) as typeof untrustedJson;
    expect(deniedJson.projectTrust.decision).toBe("deny");
    expect(deniedJson.projectTrust.source).toBe("override");
    expect(deniedJson.mcpServers).toEqual([]);
    expect(deniedJson.withheldProjectMcpConfig).toBe(path.join(repoOl, "mcp.json"));
    expect(fs.existsSync(extMarker)).toBe(false);

    // 5. ONLYLOOPS_MCP_CONFIG env var suppresses false withheldProjectMcpConfig / [trust:warning]
    const explicitMcpPath = path.join(repo, "custom-mcp.json");
    const envDoc = spawnSync(process.execPath, [CLI_DIST, "doctor", "--cwd", repo, "--no-approve"], {
      cwd: root,
      env: { ...userEnv, ONLYLOOPS_MCP_CONFIG: explicitMcpPath },
      encoding: "utf-8",
    });
    expect(envDoc.status).toBe(0);
    const envDocJson = JSON.parse(envDoc.stdout) as typeof untrustedJson;
    expect(envDocJson.withheldProjectMcpConfig).toBeUndefined();
    expect(envDocJson.mcpServers.map((s) => s.name)).toEqual(["customStdio"]);

    const envMcp = spawnSync(process.execPath, [CLI_DIST, "mcp", "servers", "--cwd", repo, "--no-approve", "--json"], {
      cwd: root,
      env: { ...userEnv, ONLYLOOPS_MCP_CONFIG: explicitMcpPath },
      encoding: "utf-8",
    });
    expect(envMcp.status).toBe(0);
    expect(JSON.parse(envMcp.stdout).map((s: { name: string }) => s.name)).toEqual(["customStdio"]);
    expect(envMcp.stderr).toBe("");
  });
});
