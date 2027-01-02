import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli-args.js";
import { OnlyLoopsKernel } from "../src/core/kernel.js";
import { createLocalMeshHost } from "../src/modules/protocol-daemon/index.js";
import { postDaemonRpc } from "../src/modules/session-mesh/rpc.js";
import { detectSandboxCapabilities } from "../src/modules/sandbox-guard/sandbox.js";
import {
  DEFAULT_TEAM_SPAWNS_PER_HOUR,
  TEAM_EVENTS_FILENAME,
  TEAM_VETO_EXIT_CODE,
  createDaemonTeamMeshClient,
  createSafeReproRunner,
  createTeamLocalMeshHost,
  isTeamModeEnabled,
  TeamOrchestrator,
  buildTeamPromptFragment,
  callTeamDaemonRpc,
  candidateLabel,
  createTeamModule,
  parseCandidateReport,
  parseVerifyVerdict,
  readTeamTelemetryEvents,
  readWorkspaceGitDiff,
  teamCommand,
  type TeamMemberSummary,
  type TeamMeshClient,
  type TeamSpawnRequest,
} from "../src/modules/team/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "ol-team-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeMemberRecord {
  summary: TeamMemberSummary;
  prompt: string;
  answer: string;
  diff?: string;
  waitTimedOut?: boolean;
}

function createFakeMeshClient() {
  const members = new Map<string, FakeMemberRecord>();
  const spawnedRequests: TeamSpawnRequest[] = [];
  const revealedGroups = new Set<string>();
  const stoppedIds: string[] = [];
  let seq = 0;

  const client: TeamMeshClient = {
    async list() {
      return [...members.values()].map((m) => ({ ...m.summary }));
    },
    async spawn(input) {
      seq += 1;
      spawnedRequests.push(input);
      const sessionId = `sess_fake_${seq}`;
      const summary: TeamMemberSummary = {
        sessionId,
        cwd: input.cwd ?? "/tmp/repo",
        name: input.name,
        parentId: input.parentSessionId,
        reportBack: input.reportBack,
        status: "done",
        blindGroup: input.blindGroup,
        role: input.role,
        worktreePath: input.worktree ? `/tmp/wt-${sessionId}` : undefined,
        usage: { inputTokens: 1200, outputTokens: 350, cacheReadTokens: 800, wallMs: 2400 },
        turns: 1,
      };
      const existing = nextAnswerQueue.shift();
      members.set(sessionId, {
        summary,
        prompt: input.prompt,
        answer: existing?.answer ?? "",
        diff: existing?.diff,
        waitTimedOut: existing?.waitTimedOut,
      });
      if (existing?.status) summary.status = existing.status;
      if (existing?.lastError) summary.lastError = existing.lastError;
      return { ...summary };
    },
    async peek({ sessionRef }) {
      const rec = members.get(sessionRef);
      if (!rec) throw new Error(`Unknown session ${sessionRef}`);
      return {
        session: { ...rec.summary },
        turns: [{ prompt: rec.prompt, answer: rec.answer }],
      };
    },
    async wait({ to }) {
      const rec = members.get(to);
      if (!rec) throw new Error(`Unknown session ${to}`);
      if (rec.waitTimedOut) {
        return { session: { ...rec.summary }, status: "working", timedOut: true };
      }
      return { session: { ...rec.summary }, status: rec.summary.status, answer: rec.answer };
    },
    async stop({ to }) {
      stoppedIds.push(to);
      const rec = members.get(to);
      if (rec) rec.summary.status = "exited";
      return { stopped: true, sessionId: to };
    },
    async revealBlindGroup(groupId) {
      revealedGroups.add(groupId);
      const list = [...members.values()]
        .filter((m) => m.summary.blindGroup === groupId)
        .map((m) => ({ ...m.summary }));
      return { groupId, revealed: true, members: list };
    },
    async diff({ sessionRef }) {
      const rec = members.get(sessionRef);
      return { diff: rec?.diff ?? "", worktreePath: rec?.summary.worktreePath };
    },
  };

  const nextAnswerQueue: Array<{
    answer: string;
    diff?: string;
    status?: TeamMemberSummary["status"];
    lastError?: string;
    waitTimedOut?: boolean;
  }> = [];

  return {
    client,
    members,
    spawnedRequests,
    revealedGroups,
    stoppedIds,
    enqueueResponse(res: (typeof nextAnswerQueue)[number]) {
      nextAnswerQueue.push(res);
    },
  };
}

describe("team mode: prompt zero-overhead & size guardrail", () => {
  it("injects zero prompt text when disabled and keeps prompt.ts <= 15 lines", () => {
    expect(buildTeamPromptFragment(false)).toBeUndefined();
    const disabledMod = createTeamModule({ enabled: false });
    expect(disabledMod.promptFragment?.({} as never)).toBeUndefined();

    const enabledMod = createTeamModule({ enabled: true });
    const text = enabledMod.promptFragment?.({} as never);
    expect(text).toBeTruthy();
    expect(text).toContain("onlyloops team spawn");
    expect(text).toContain("onlyloops team gather");
    expect(text).toContain("onlyloops team verify");
    expect(text).toContain("repro_cmd");

    const promptFile = path.resolve(process.cwd(), "src/modules/team/prompt.ts");
    const lineCount = fs.readFileSync(promptFile, "utf8").trimEnd().split(/\r?\n/).length;
    expect(lineCount).toBeLessThanOrEqual(15);
  });

  it("generates Excel-style anonymized candidate labels", () => {
    expect(candidateLabel(0)).toBe("Candidate A");
    expect(candidateLabel(1)).toBe("Candidate B");
    expect(candidateLabel(25)).toBe("Candidate Z");
    expect(candidateLabel(26)).toBe("Candidate AA");
  });
});

describe("team mode: anonymized gather & abort_cause classification", () => {
  it("anonymizes Candidate A/B/C, strips identities, and preserves required evidence fields", async () => {
    const dir = makeTempDir();
    const telemetryPath = path.join(dir, TEAM_EVENTS_FILENAME);
    const fake = createFakeMeshClient();

    fake.enqueueResponse({
      answer: [
        "Done exploring.",
        "```json",
        JSON.stringify({
          raw_evidence: ["src/auth.ts:42 skips expiry check when running as worker-alpha (sess_fake_1)"],
          negative_or_unverified: ["Did not run full browser e2e suite"],
          abort_cause: "ok",
          evidence_ids: ["src/auth.ts:42"],
          conclusion: "Refresh check in src/auth.ts:42 should guard expired tokens (per worker-alpha).",
        }),
        "```",
      ].join("\n"),
      diff: "diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -42 +42 @@\n-return true;\n+return !expired;",
    });

    fake.enqueueResponse({
      answer: [
        "```json",
        JSON.stringify({
          raw_evidence: ["Reproduced token bug via unit test in /tmp/wt-sess_fake_2"],
          negative_or_unverified: ["Untested on legacy v1 sessions"],
          abort_cause: "ok",
          evidence_ids: ["test:auth.spec.ts:18"],
          conclusion: "Guard expired tokens and add regression test.",
        }),
        "```",
      ].join("\n"),
    });

    const orch = new TeamOrchestrator({ client: fake.client, telemetryPath });
    await orch.spawn({
      parentSessionId: "coord_1",
      prompt: "Investigate auth bug",
      role: "worker",
      name: "worker-alpha",
      blindGroup: "grp-auth",
      worktree: true,
      model: "model-x",
    });
    await orch.spawn({
      parentSessionId: "coord_1",
      prompt: "Investigate auth bug independently",
      role: "worker",
      name: "worker-beta",
      blindGroup: "grp-auth",
      worktree: true,
      model: "model-y",
    });

    const gathered = await orch.gather({
      blindGroup: "grp-auth",
      viewerSessionId: "coord_1",
      sortMode: "stable",
    });

    expect(fake.revealedGroups.has("grp-auth")).toBe(true);
    expect(gathered.revealed).toBe(true);
    expect(gathered.totalMembers).toBe(2);
    expect(gathered.validCandidates).toBe(2);
    expect(gathered.infraFailures).toBe(0);
    expect(gathered.falsifiedHypotheses).toBe(0);

    expect(gathered.candidates.map((c) => c.label)).toEqual(["Candidate A", "Candidate B"]);

    // Strict de-identification: no sessionId, worker name, model, or worktreePath anywhere on candidates.
    const serialized = JSON.stringify(gathered.candidates);
    expect(serialized).not.toContain("sess_fake_1");
    expect(serialized).not.toContain("sess_fake_2");
    expect(serialized).not.toContain("worker-alpha");
    expect(serialized).not.toContain("worker-beta");
    expect(serialized).not.toContain("model-x");
    expect(serialized).not.toContain("model-y");
    expect(serialized).not.toContain("/tmp/wt-sess_fake_2");

    expect(gathered.candidates[0]?.report.schema_compliant).toBe(true);
    expect(gathered.candidates[0]?.report.evidence_ids).toEqual(["src/auth.ts:42"]);
    expect(gathered.candidates[0]?.report.negative_or_unverified).toEqual([
      "Did not run full browser e2e suite",
    ]);
    expect(gathered.candidates[0]?.diff).toContain("return !expired;");

    const events = readTeamTelemetryEvents(telemetryPath);
    expect(events.map((e) => e.event)).toEqual([
      "spawn",
      "spawn",
      "blind_group_reveal",
      "gather",
    ]);
  });

  it("distinguishes env_error and timeout from hypothesis_falsified", async () => {
    const fake = createFakeMeshClient();

    // 1. Infrastructure error (HTTP 429) without structured JSON
    fake.enqueueResponse({
      answer: "",
      status: "error",
      lastError: "Upstream returned HTTP 429 rate limit exceeded",
    });
    // 2. Timeout while waiting
    fake.enqueueResponse({
      answer: "",
      status: "working",
      waitTimedOut: true,
    });
    // 3. Explicit hypothesis_falsified with raw evidence
    fake.enqueueResponse({
      answer: [
        "```json",
        JSON.stringify({
          raw_evidence: ["Ran bench script: cache hit rate stayed at 98.4% across 500 calls"],
          negative_or_unverified: ["Did not profile memory fragmentation"],
          abort_cause: "hypothesis_falsified",
          evidence_ids: ["cmd:bench-cache"],
          conclusion: "Cache eviction is NOT the cause of latency spike.",
        }),
        "```",
      ].join("\n"),
      status: "done",
    });

    const orch = new TeamOrchestrator({ client: fake.client });
    await orch.spawn({ parentSessionId: "coord_1", prompt: "H1", blindGroup: "g-causes" });
    await orch.spawn({ parentSessionId: "coord_1", prompt: "H2", blindGroup: "g-causes" });
    await orch.spawn({ parentSessionId: "coord_1", prompt: "H3", blindGroup: "g-causes" });

    const gathered = await orch.gather({
      blindGroup: "g-causes",
      viewerSessionId: "coord_1",
      waitMs: 5_000,
      sortMode: "stable",
    });

    expect(gathered.totalMembers).toBe(3);
    expect(gathered.infraFailures).toBe(2);
    expect(gathered.falsifiedHypotheses).toBe(1);
    expect(gathered.validCandidates).toBe(1);

    const [candA, candB, candC] = gathered.candidates;
    expect(candA?.report.abort_cause).toBe("env_error");
    expect(candA?.infraFailure).toBe(true);
    expect(candA?.hypothesisFalsified).toBe(false);

    expect(candB?.report.abort_cause).toBe("timeout");
    expect(candB?.infraFailure).toBe(true);
    expect(candB?.hypothesisFalsified).toBe(false);

    expect(candC?.report.abort_cause).toBe("hypothesis_falsified");
    expect(candC?.infraFailure).toBe(false);
    expect(candC?.hypothesisFalsified).toBe(true);
  });

  it("parses non-compliant unstructured answers cleanly without dropping raw evidence", () => {
    const report = parseCandidateReport("Checked foo.ts:10 and saw null dereference.", "Candidate A", {
      status: "done",
    });
    expect(report.schema_compliant).toBe(false);
    expect(report.missing_fields).toContain("negative_or_unverified");
    expect(report.raw_evidence[0]).toContain("foo.ts:10");
    expect(report.evidence_ids).toEqual(["ev-A-1"]);
    expect(report.abort_cause).toBe("ok");
  });
});

describe("team mode: fresh blind verify + Veto-with-Repro", () => {
  it("spawns a fresh verifier with ONLY task + git diff and blocks submission on veto with repro_cmd", async () => {
    const dir = makeTempDir();
    const telemetryPath = path.join(dir, TEAM_EVENTS_FILENAME);
    const fake = createFakeMeshClient();

    fake.enqueueResponse({
      answer: [
        "Tested boundary input count=0 and hit unhandled division by zero.",
        "```json",
        JSON.stringify({
          status: "veto",
          repro_cmd: "node -e 'process.exit(1)'",
          counterfactual_checks: ["Empty array input", "Single-element input"],
          evidence: ["Command exited 1 with RangeError on count=0"],
          summary: "Empty input crashes aggregate() instead of returning 0.",
        }),
        "```",
      ].join("\n"),
    });

    const orch = new TeamOrchestrator({ client: fake.client, telemetryPath });
    const verdict = await orch.verify({
      parentSessionId: "coord_1",
      task: "Handle empty arrays gracefully by returning 0.",
      diff: "diff --git a/a.ts b/a.ts\n+export const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;",
      model: "verifier-model",
    });

    expect(fake.spawnedRequests).toHaveLength(1);
    const spawnReq = fake.spawnedRequests[0];
    expect(spawnReq?.role).toBe("verifier");
    expect(spawnReq?.fresh).toBe(true);
    expect(spawnReq?.worktree).toBe(false);
    expect(spawnReq?.prompt).toContain("Handle empty arrays gracefully by returning 0.");
    expect(spawnReq?.prompt).toContain("export const avg");
    expect(spawnReq?.prompt).toContain("fresh, independent blind verifier");

    expect(verdict.status).toBe("veto");
    expect(verdict.blocksSubmission).toBe(true);
    expect(verdict.repro_cmd).toBe("node -e 'process.exit(1)'");
    expect(verdict.counterfactual_checks).toEqual(["Empty array input", "Single-element input"]);

    // Ephemeral verifier session must be cleaned up automatically.
    expect(fake.stoppedIds).toEqual([verdict.verifierSessionId]);

    const events = readTeamTelemetryEvents(telemetryPath);
    expect(events.map((e) => e.event)).toEqual(["verify_start", "verify_veto", "verify_result"]);
    expect(events[1]?.blocksSubmission).toBe(true);
  });


  it("retries wait slices when an active verifier returns intermediate timeout before deadline", async () => {
    const fake = createFakeMeshClient();
    let waitCalls = 0;
    const baseWait = fake.client.wait;
    fake.client.wait = async (params) => {
      waitCalls += 1;
      if (waitCalls === 1) {
        return { status: "timeout", active: true, turns: [] };
      }
      return baseWait(params);
    };
    fake.enqueueResponse({
      answer: JSON.stringify({
        status: "pass",
        counterfactual_checks: ["edge test"],
        evidence: ["PASS"],
        summary: "Verified after slice retry",
      }),
    });
    const orch = new TeamOrchestrator({ client: fake.client });
    const verdict = await orch.verify({
      parentSessionId: "coord_1",
      task: "Handle edge case",
      diff: "+ok",
      waitMs: 5_000,
    });
    expect(waitCalls).toBe(2);
    expect(verdict.status).toBe("pass");
    expect(verdict.blocksSubmission).toBe(false);
  });

  it("downgrades unsubstantiated veto without repro_cmd to inconclusive", () => {
    const verdict = parseVerifyVerdict(
      JSON.stringify({
        status: "veto",
        counterfactual_checks: ["visual inspection only"],
        evidence: ["Looks suspicious"],
        summary: "Might fail",
      }),
    );
    expect(verdict.status).toBe("inconclusive");
    expect(verdict.evidence.some((e) => e.includes("repro_cmd"))).toBe(true);
  });

  it("supports independent local repro verification when executeRepro is enabled", async () => {
    const fakePass = createFakeMeshClient();
    fakePass.enqueueResponse({
      answer: JSON.stringify({
        status: "veto",
        repro_cmd: "npm test -- edge.spec.ts",
        counterfactual_checks: ["edge.spec.ts"],
        evidence: ["Failed assertion"],
        summary: "Edge test failed",
      }),
    });

    const orchConfirmed = new TeamOrchestrator({
      client: fakePass.client,
      reproRunner: async () => ({ exitCode: 1, output: "AssertionError: expected 0 got NaN" }),
    });
    const confirmed = await orchConfirmed.verify({
      parentSessionId: "coord_1",
      task: "Fix edge case",
      diff: "+bad",
      targetCwd: "/tmp",
      executeRepro: true,
    });
    expect(confirmed.status).toBe("veto");
    expect(confirmed.blocksSubmission).toBe(true);
    expect(confirmed.repro_exit_code).toBe(1);

    const fakeFalseAlarm = createFakeMeshClient();
    fakeFalseAlarm.enqueueResponse({
      answer: JSON.stringify({
        status: "veto",
        repro_cmd: "npm test -- edge.spec.ts",
        counterfactual_checks: ["edge.spec.ts"],
        evidence: ["Claimed failure"],
        summary: "Claimed failure",
      }),
    });
    const orchFalseAlarm = new TeamOrchestrator({
      client: fakeFalseAlarm.client,
      reproRunner: async () => ({ exitCode: 0, output: "All tests passed" }),
    });
    const downgraded = await orchFalseAlarm.verify({
      parentSessionId: "coord_1",
      task: "Fix edge case",
      diff: "+good",
      targetCwd: "/tmp",
      executeRepro: true,
    });
    expect(downgraded.status).toBe("inconclusive");
    expect(downgraded.blocksSubmission).toBe(false);
    expect(downgraded.repro_exit_code).toBe(0);
  });
});

describe("team mode: CLI dispatch, telemetry redaction, Unix RPC & workspace git diff", () => {
  it("sets exit code 6 (conflict) when `team verify` returns veto and 0 on pass", async () => {
    const fake = createFakeMeshClient();
    fake.enqueueResponse({
      answer: JSON.stringify({
        status: "veto",
        repro_cmd: "vitest run failing.test.ts",
        counterfactual_checks: ["failing.test.ts"],
        evidence: ["FAIL failing.test.ts"],
        summary: "Regression detected",
      }),
    });
    const orch = new TeamOrchestrator({ client: fake.client });
    const out: string[] = [];
    let code = 0;

    await teamCommand(
      ["verify"],
      { from: "coord_1", task: "Do not break auth", json: true },
      {
        orchestrator: orch,
        stdout: (line) => out.push(line),
        setExitCode: (c) => { code = c; },
      },
    );
    expect(code).toBe(TEAM_VETO_EXIT_CODE);
    expect(code).toBe(6);
    expect(JSON.parse(out[0] ?? "{}")).toMatchObject({
      status: "veto",
      blocksSubmission: true,
      repro_cmd: "vitest run failing.test.ts",
    });

    fake.enqueueResponse({
      answer: JSON.stringify({
        status: "pass",
        counterfactual_checks: ["vitest run auth.test.ts"],
        evidence: ["PASS auth.test.ts"],
        summary: "All checks passed",
      }),
    });
    const out2: string[] = [];
    let code2 = 0;
    await teamCommand(
      ["verify"],
      { from: "coord_1", task: "Do not break auth", json: true },
      {
        orchestrator: orch,
        stdout: (line) => out2.push(line),
        setExitCode: (c) => { code2 = c; },
      },
    );
    expect(code2).toBe(0);
    expect(JSON.parse(out2[0] ?? "{}")).toMatchObject({
      status: "pass",
      blocksSubmission: false,
    });
  });

  it("redacts secrets in team-events.jsonl and supports status/stop", async () => {
    const dir = makeTempDir();
    const telemetryPath = path.join(dir, TEAM_EVENTS_FILENAME);
    const fake = createFakeMeshClient();
    fake.enqueueResponse({
      answer: JSON.stringify({
        status: "veto",
        repro_cmd: "GITHUB_TOKEN=ghp_1234567890abcdef curl -H 'Authorization: Bearer secret_token_123456789' http://localhost",
        counterfactual_checks: ["curl check"],
        evidence: ["500 error"],
        summary: "Failed with sk-abcdef1234567890",
      }),
    });

    const orch = new TeamOrchestrator({ client: fake.client, telemetryPath });
    await orch.verify({ parentSessionId: "coord_1", task: "Check endpoint", diff: "+x" });
    const events = readTeamTelemetryEvents(telemetryPath);
    const vetoEvent = events.find((e) => e.event === "verify_veto");
    expect(vetoEvent?.reproCmd).not.toContain("secret_token_123456789");
    expect(vetoEvent?.reproCmd).not.toContain("ghp_1234567890abcdef");
    expect(vetoEvent?.detail).not.toContain("sk-abcdef1234567890");

    const status = await orch.status();
    expect(status.telemetryEvents).toBe(events.length);
  });

  it("communicates with daemon JSON-RPC over a Unix domain socket", async () => {
    const sockDir = makeTempDir("ol-sock-");
    const sockPath = path.join(sockDir, "d.sock");
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          method: string;
          params: Record<string, unknown>;
        };
        expect(req.headers.authorization).toBe("Bearer test-tok");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { echoedMethod: body.method, params: body.params },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      const result = await callTeamDaemonRpc(
        `unix://${sockPath}`,
        "test-tok",
        "session.revealGroup",
        { groupId: "g1" },
      );
      expect(result).toEqual({
        echoedMethod: "session.revealGroup",
        params: { groupId: "g1" },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reads both tracked edits and untracked new files without mutating git index", async () => {
    const repo = makeTempDir("ol-git-diff-");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
    execFileSync("git", ["add", "a.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    fs.writeFileSync(path.join(repo, "a.txt"), "hello world\n");
    fs.writeFileSync(path.join(repo, "new.txt"), "brand new\n");

    const diff = await readWorkspaceGitDiff(repo);
    expect(diff).toContain("hello world");
    expect(diff).toContain("brand new");

    // Ensure git index stayed clean (new.txt was NOT staged).
    const staged = execFileSync("git", ["diff", "--cached", "--name-only"], {
      cwd: repo,
      encoding: "utf8",
    });
    expect(staged.trim()).toBe("");
  });
});


describe("team mode: live Track 1 + Track 2 Unix-socket & worktree integration", () => {
  it("parses --team and team subcommand flags without swallowing positionals", () => {
    const p1 = parseArgs(["--team", "run", "solve", "task"]);
    expect(p1.command).toBe("run");
    expect(p1.positionals).toEqual(["solve", "task"]);
    expect(isTeamModeEnabled(p1.flags, {})).toBe(true);

    const p2 = parseArgs(["team", "spawn", "--role", "worker", "--worktree", "--blind-group", "g1", "fix bug"]);
    expect(p2.command).toBe("team");
    expect(p2.positionals).toEqual(["spawn", "fix bug"]);
    expect(p2.flags.worktree).toBe(true);
    expect(p2.flags["blind-group"]).toBe("g1");

    expect(isTeamModeEnabled({}, { ONLYLOOPS_TEAM: "1" })).toBe(true);
    expect(isTeamModeEnabled({}, {})).toBe(false);
  });

  it("enforces blindGroup ACL pre-reveal, gathers anonymized diffs via sessions.diff, and runs fresh blind verify over Unix socket", async () => {
    const root = makeTempDir("ol-team-e2e-");
    const repo = path.join(root, "repo");
    const sessionsRoot = path.join(root, "sessions");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(sessionsRoot, { recursive: true });

    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "calc.ts"), "export const add = (a: number, b: number) => a - b;\n");
    execFileSync("git", ["add", "calc.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const fakeTarget = {
      provider: {
        id: "fake",
        name: "Fake",
        api: "openai-responses" as const,
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "dummy",
        models: [{ id: "fake-model", name: "Fake", api: "openai-responses" as const, reasoning: false, input: ["text" as const], contextWindow: 128000, maxTokens: 4096 }],
      },
      model: { id: "fake-model", name: "Fake", api: "openai-responses" as const, reasoning: false, input: ["text" as const], contextWindow: 128000, maxTokens: 4096 },
    };
    let verifierSeenPrompt = "";
    const childTokens = new Map<string, string>();
    const meshHost = createLocalMeshHost({
      enabled: true,
      sessionsRoot,
      defaultSandboxMode: "off",
      factory: {
        createSession({ sessionId, cwd, sessionDir, role, worktreePath, sessionToken }) {
          if (sessionToken) childTokens.set(sessionId, sessionToken);
          return new OnlyLoopsKernel({
            sessionId,
            sessionDir,
            cwd,
            defaultTarget: fakeTarget,
            transport: {
              async complete(_target, req) {
                const userItem = [...req.items].reverse().find(
                  (it) => it.type === "message" && it.role === "user",
                );
                const promptText = userItem && userItem.type === "message" && typeof userItem.content === "string"
                  ? userItem.content
                  : "";
                if (role === "verifier") {
                  verifierSeenPrompt = promptText;
                  return {
                    text: JSON.stringify({
                      status: "veto",
                      repro_cmd: "node -e 'process.exit(1)'",
                      counterfactual_checks: ["negative numbers"],
                      evidence: ["Assertion failed for add(-1, 2)"],
                      summary: "Patch missed negative case",
                    }),
                    toolCalls: [],
                    stopReason: "stop",
                    usage: { inputTokens: 100, outputTokens: 50 },
                  };
                }
                // Worker modifies file inside its detached git worktree
                if (worktreePath) {
                  fs.writeFileSync(
                    path.join(worktreePath, "calc.ts"),
                    `export const add = (a: number, b: number) => a + b; // edited by ${sessionId}\n`,
                  );
                }
                return {
                  text: [
                    "```json",
                    JSON.stringify({
                      raw_evidence: [`Fixed sign bug in calc.ts inside ${worktreePath ?? cwd}`],
                      negative_or_unverified: ["Did not test NaN inputs"],
                      abort_cause: "ok",
                      evidence_ids: ["calc.ts:1"],
                      conclusion: "Changed subtraction to addition.",
                    }),
                    "```",
                  ].join("\n"),
                  toolCalls: [],
                  stopReason: "stop",
                  usage: { inputTokens: 200, outputTokens: 80 },
                };
              },
            },
          });
        },
      },
    });

    try {
      const prepared = await meshHost.prepareAsync("coord_e2e");
      expect(prepared).toBeDefined();
      const coordDir = path.join(sessionsRoot, "coord_e2e");
      fs.mkdirSync(coordDir, { recursive: true });
      const coordKernel = new OnlyLoopsKernel({
        sessionId: "coord_e2e",
        sessionDir: coordDir,
        cwd: repo,
        defaultTarget: fakeTarget,
        transport: {
          async complete() {
            return { text: "ok", toolCalls: [], stopReason: "stop" };
          },
        },
      });
      meshHost.register({
        sessionId: "coord_e2e",
        sessionDir: coordDir,
        cwd: repo,
        sandboxMode: "off",
        kernel: coordKernel,
        sessionToken: prepared!.sessionToken,
      });

      const client = createDaemonTeamMeshClient(prepared!.daemonUrl, prepared!.sessionToken);
      const telemetryPath = path.join(coordDir, TEAM_EVENTS_FILENAME);
      const orch = new TeamOrchestrator({ client, telemetryPath });

      const w1 = await orch.spawn({
        parentSessionId: "coord_e2e",
        prompt: "Fix calc.ts independently",
        role: "worker",
        name: "alpha-worker",
        cwd: repo,
        blindGroup: "g-live",
        worktree: true,
      });
      const w2 = await orch.spawn({
        parentSessionId: "coord_e2e",
        prompt: "Fix calc.ts independently (second view)",
        role: "worker",
        name: "beta-worker",
        cwd: repo,
        blindGroup: "g-live",
        worktree: true,
      });

      expect(w1.worktreePath).toBeTruthy();
      expect(w2.worktreePath).toBeTruthy();
      expect(w1.worktreePath).not.toBe(w2.worktreePath);

      // Before reveal, sibling peek inside same blindGroup using w1's own token must be rejected by Track 1 ACL.
      const w1Token = childTokens.get(w1.sessionId);
      expect(w1Token).toBeTruthy();
      await expect(
        postDaemonRpc(prepared!.daemonUrl, w1Token!, "sessions.peek", {
          sessionRef: w2.sessionId,
          viewerSessionId: w1.sessionId,
        }),
      ).rejects.toThrow(/blind/i);

      const gathered = await orch.gather({
        blindGroup: "g-live",
        viewerSessionId: "coord_e2e",
        waitMs: 10_000,
      });
      expect(gathered.revealed).toBe(true);
      expect(gathered.totalMembers).toBe(2);
      expect(gathered.candidates.map((c) => c.label)).toEqual(["Candidate A", "Candidate B"]);
      const gatheredJson = JSON.stringify(gathered.candidates);
      expect(gatheredJson).not.toContain(w1.sessionId);
      expect(gatheredJson).not.toContain(w2.sessionId);
      expect(gatheredJson).not.toContain("alpha-worker");
      expect(gatheredJson).not.toContain("beta-worker");
      expect(gathered.candidates[0]?.diff).toContain("a + b");

      // Fresh blind verify via Unix-socket mesh
      const verdict = await orch.verify({
        parentSessionId: "coord_e2e",
        task: "Fix add(a, b) to return a + b.",
        fromSession: w1.sessionId,
        waitMs: 10_000,
      });
      expect(verdict.status).toBe("veto");
      expect(verdict.blocksSubmission).toBe(true);
      expect(verifierSeenPrompt).toContain("Fix add(a, b) to return a + b.");
      expect(verifierSeenPrompt).toContain("a + b");
      expect(verifierSeenPrompt).not.toContain("alpha-worker");

      const wt1Path = w1.worktreePath!;
      const stopRes = await orch.stop({ fromSessionId: "coord_e2e", blindGroup: "g-live" });
      expect(stopRes.stopped).toHaveLength(2);
      expect(fs.existsSync(wt1Path)).toBe(false);
    } finally {
      await meshHost.close();
    }
  });
});


describe("team mode: CR regression tests (quota, --from-session worktree, safe repro, stop --all)", () => {
  it("allows >=4 spawns per coordinator in createTeamLocalMeshHost and honors spawnsPerHour override", async () => {
    const root = makeTempDir("ol-team-quota-");
    const repo = path.join(root, "repo");
    const sessionsRoot = path.join(root, "sessions");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(sessionsRoot, { recursive: true });

    const fakeProvider = {
      id: "fake",
      name: "Fake",
      api: "openai-responses" as const,
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "dummy",
      models: [
        {
          id: "fake-model",
          name: "Fake",
          api: "openai-responses" as const,
          reasoning: false,
          input: ["text" as const],
          contextWindow: 128000,
          maxTokens: 4096,
        },
      ],
    };
    const fakeTransport = {
      async complete() {
        return {
          text: JSON.stringify({
            raw_evidence: ["ok"],
            negative_or_unverified: [],
            abort_cause: "ok",
            evidence_ids: ["e1"],
            conclusion: "done",
          }),
          toolCalls: [],
          stopReason: "stop" as const,
        };
      },
    };

    expect(DEFAULT_TEAM_SPAWNS_PER_HOUR).toBeGreaterThanOrEqual(16);

    const meshHost = createTeamLocalMeshHost({
      enabled: true,
      sessionsRoot,
      sandboxMode: "off",
      providerId: "fake",
      model: "fake-model",
      providers: [fakeProvider],
      transport: fakeTransport,
      loadUserInstructions: false,
      loadProjectInstructions: false,
      memorySearch: false,
    });

    try {
      const prepared = await meshHost.prepareAsync("coord_quota");
      expect(prepared).toBeDefined();
      const coordDir = path.join(sessionsRoot, "coord_quota");
      fs.mkdirSync(coordDir, { recursive: true });
      const coordKernel = new OnlyLoopsKernel({
        sessionId: "coord_quota",
        sessionDir: coordDir,
        cwd: repo,
        defaultTarget: { provider: fakeProvider, model: fakeProvider.models[0]! },
        transport: fakeTransport,
      });
      meshHost.register({
        sessionId: "coord_quota",
        sessionDir: coordDir,
        cwd: repo,
        sandboxMode: "off",
        kernel: coordKernel,
        sessionToken: prepared!.sessionToken,
      });

      const client = createDaemonTeamMeshClient(prepared!.daemonUrl, prepared!.sessionToken);
      const orch = new TeamOrchestrator({ client });

      // Spawn 5 consecutive sessions (exceeding SessionMesh's default spawnsPerHour=3).
      const spawnedIds: string[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const s = await orch.spawn({
          parentSessionId: "coord_quota",
          prompt: `Task ${i}`,
          role: "explorer",
          cwd: repo,
          blindGroup: "g-quota",
        });
        spawnedIds.push(s.sessionId);
      }
      expect(spawnedIds).toHaveLength(5);
      await orch.stop({ fromSessionId: "coord_quota", all: true });
    } finally {
      await meshHost.close();
    }

    // Explicit spawnsPerHour override is still enforced.
    const tightHost = createTeamLocalMeshHost({
      enabled: true,
      sessionsRoot: path.join(root, "sessions-tight"),
      sandboxMode: "off",
      spawnsPerHour: 2,
      providerId: "fake",
      model: "fake-model",
      providers: [fakeProvider],
      transport: fakeTransport,
      loadUserInstructions: false,
      loadProjectInstructions: false,
      memorySearch: false,
    });
    try {
      const prepared = await tightHost.prepareAsync("coord_tight");
      const coordDir = path.join(root, "sessions-tight", "coord_tight");
      fs.mkdirSync(coordDir, { recursive: true });
      tightHost.register({
        sessionId: "coord_tight",
        sessionDir: coordDir,
        cwd: repo,
        sandboxMode: "off",
        kernel: new OnlyLoopsKernel({
          sessionId: "coord_tight",
          sessionDir: coordDir,
          cwd: repo,
          defaultTarget: { provider: fakeProvider, model: fakeProvider.models[0]! },
          transport: fakeTransport,
        }),
        sessionToken: prepared!.sessionToken,
      });
      const orch = new TeamOrchestrator({
        client: createDaemonTeamMeshClient(prepared!.daemonUrl, prepared!.sessionToken),
      });
      await orch.spawn({ parentSessionId: "coord_tight", prompt: "1", cwd: repo });
      await orch.spawn({ parentSessionId: "coord_tight", prompt: "2", cwd: repo });
      await expect(
        orch.spawn({ parentSessionId: "coord_tight", prompt: "3", cwd: repo }),
      ).rejects.toThrow(/quota/i);
    } finally {
      await tightHost.close();
    }
  });

  it("preserves worker worktreePath through `teamCommand(['verify'], { 'from-session': ... })` without shadowing by coordinator cwd", async () => {
    const fake = createFakeMeshClient();
    fake.enqueueResponse({
      answer: "done",
      diff: "diff --git a/app.ts b/app.ts\n+export const x = 1;",
    });
    const worker = await fake.client.spawn({
      parentSessionId: "coord_1",
      prompt: "edit in wt",
      role: "worker",
      name: "worker-wt-1",
      cwd: "/coordinator/repo",
      worktree: true,
    });
    expect(worker.worktreePath).toBeTruthy();

    fake.enqueueResponse({
      answer: JSON.stringify({
        status: "veto",
        repro_cmd: "npm test",
        counterfactual_checks: ["npm test"],
        evidence: ["failed in worktree"],
        summary: "Defect reproduced",
      }),
    });

    let reproSeenCwd = "";
    const orch = new TeamOrchestrator({
      client: fake.client,
      reproRunner: async (_cmd, cwd) => {
        reproSeenCwd = cwd;
        return { exitCode: 1, output: "FAIL" };
      },
    });

    const out: string[] = [];
    let exitCode = 0;
    await teamCommand(
      ["verify"],
      {
        from: "coord_1",
        "from-session": worker.sessionId,
        task: "Verify worker patch",
        "execute-repro": true,
        json: true,
      },
      {
        orchestrator: orch,
        cwd: "/coordinator/repo",
        stdout: (line) => out.push(line),
        setExitCode: (c) => { exitCode = c; },
      },
    );

    const verifierSpawn = fake.spawnedRequests[fake.spawnedRequests.length - 1];
    expect(verifierSpawn?.role).toBe("verifier");
    expect(verifierSpawn?.cwd).toBe(worker.worktreePath);
    expect(verifierSpawn?.cwd).not.toBe("/coordinator/repo");
    expect(reproSeenCwd).toBe(worker.worktreePath);
    expect(exitCode).toBe(TEAM_VETO_EXIT_CODE);
  });

  it("filters secret env vars, masks leaked secrets, blocks high-risk commands, and enforces OS sandbox in createSafeReproRunner", async () => {
    const tmp = makeTempDir("ol-safe-repro-");
    const runner = createSafeReproRunner({
      sandboxMode: "off",
      env: {
        ...process.env,
        OPENAI_API_KEY: "sk-live-supersecret1234567890",
        GITHUB_TOKEN: "ghp_secret_token_9876543210",
        SAFE_VISIBLE_VAR: "visible-ok",
      },
      extraSecrets: ["explicit_secret_value_abcdef"],
    });

    const envRes = await runner(
      'echo "OPEN=$OPENAI_API_KEY GH=$GITHUB_TOKEN SAFE=$SAFE_VISIBLE_VAR LIT=explicit_secret_value_abcdef"',
      tmp,
      10_000,
    );
    expect(envRes.exitCode).toBe(0);
    expect(envRes.output).toContain("SAFE=visible-ok");
    expect(envRes.output).not.toContain("sk-live-supersecret1234567890");
    expect(envRes.output).not.toContain("ghp_secret_token_9876543210");
    expect(envRes.output).not.toContain("explicit_secret_value_abcdef");
    expect(envRes.output).toContain("[REDACTED:secret]");

    const blocked = await runner("rm -rf /", tmp, 10_000);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.output).toMatch(/Blocked repro_cmd by static guard/i);

    if (detectSandboxCapabilities().supported) {
      const roRunner = createSafeReproRunner({
        sandboxMode: "read-only",
        sessionDir: makeTempDir("ol-repro-sess-"),
      });
      // process.cwd() is user-writable on host, but read-only inside bwrap/seatbelt read-only mode (unlike /tmp).
      const probe = path.join(process.cwd(), `.ol-ro-probe-${process.pid}-${Date.now()}.tmp`);
      try {
        const writeAttempt = await roRunner(`touch ${JSON.stringify(probe)}`, process.cwd(), 10_000);
        expect(writeAttempt.exitCode).not.toBe(0);
        expect(fs.existsSync(probe)).toBe(false);
      } finally {
        fs.rmSync(probe, { force: true });
      }
    }
  });

  it("scopes `stop --all` strictly to direct children of fromSessionId (never unrelated root sessions)", async () => {
    const fake = createFakeMeshClient();
    const child = await fake.client.spawn({
      parentSessionId: "coord_1",
      prompt: "child work",
      role: "explorer",
    });
    const otherChild = await fake.client.spawn({
      parentSessionId: "coord_other",
      prompt: "other child",
      role: "explorer",
    });
    // Inject an unrelated root session with no parentId on the shared daemon.
    fake.members.set("root_unrelated", {
      summary: {
        sessionId: "root_unrelated",
        cwd: "/tmp/other",
        status: "idle",
        turns: 0,
      },
      prompt: "",
      answer: "",
    });

    const orch = new TeamOrchestrator({ client: fake.client });
    const res = await orch.stop({ fromSessionId: "coord_1", all: true });
    expect(res.stopped).toEqual([child.sessionId]);
    expect(fake.stoppedIds).not.toContain("root_unrelated");
    expect(fake.stoppedIds).not.toContain(otherChild.sessionId);
  });
});
