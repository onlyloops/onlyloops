import { execFileSync } from "node:child_process";
import { sessionCommand } from "../src/modules/session-mesh/cli.js";
import { createLocalMeshHost } from "../src/modules/protocol-daemon/local-mesh.js";
import { postDaemonRpc } from "../src/modules/session-mesh/rpc.js";
import type { KernelEvent } from "../src/core/types.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OnlyLoopsDaemon, SessionMesh, type OnlyLoopsKernel, type RunResult, type SessionMeshOptions } from "../src/index.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); vi.useRealTimers(); });
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function harness(options: SessionMeshOptions = {}) {
  const dir = temp();
  const kernels = new Map<string, ReturnType<typeof kernel>>();
  function registration(sessionId: string, cwd: string, name?: string) {
    const k = kernel(sessionId, dir);
    kernels.set(sessionId, k);
    return { sessionId, cwd, name, sessionDir: dir, kernel: k };
  }
  const mesh = new SessionMesh({ createSession: ({ cwd, name }) => registration(`child-${kernels.size}`, cwd, name), ...options });
  cleanups.push(() => mesh.close());
  function add(id: string, name?: string, parentId?: string) {
    const r = registration(id, dir, name);
    mesh.registerSession({ ...r, parentId });
    return r.kernel;
  }
  return { mesh, add, dir, kernels };
}
function kernel(sessionId: string, sessionDir: string) {
  let turns = 0;
  const result = (text: string): RunResult => ({ sessionId, sessionDir, text, stopReason: "completed", turns: ++turns });
  const run = vi.fn(async (prompt: string) => result(`reply to ${prompt}`));
  function hold() {
    let finish!: () => void;
    run.mockImplementationOnce(prompt => new Promise(resolve => { finish = () => resolve(result(prompt)); }));
    return () => finish();
  }
  const listeners = new Set<(ev: KernelEvent) => void>();
  return {
    run,
    hold,
    abort: vi.fn(),
    steer: vi.fn(),
    close: vi.fn(async () => {}),
    emit: (ev: KernelEvent) => { for (const fn of listeners) fn(ev); },
    subscribe: (fn: (ev: KernelEvent) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
}

describe("session mesh", () => {
  it("resolves references, clamps history and combines overlapping disk and live turns", async () => {
    const { mesh, add, dir } = harness();
    add("session-a", "alpha"); add("session-b", "beta");
    expect(mesh.listSessions()[0]).toMatchObject({ cwd: dir, turns: 0, status: "idle", name: "alpha" });
    expect(() => mesh.peekSession("session-")).toThrow(/Ambiguous/);
    expect(() => mesh.peekSession("missing")).toThrow(/not found/);
    await mesh.runTurn("alpha", "live");
    const prompts = [...Array.from({ length: 10 }, (_, i) => `old ${i}`), "live"];
    fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify({ items: prompts.flatMap(prompt => [
      { type: "message", role: "user", content: prompt }, { type: "message", role: "assistant", content: `reply to ${prompt}` },
    ]) }));
    expect(mesh.peekSession("session-a").turns.map(t => t.prompt)).toEqual(prompts.slice(-3));
    expect(mesh.peekSession("alpha", { turns: 0 }).turns).toHaveLength(1);
    expect(mesh.peekSession("alpha", { turns: 12 }).turns).toHaveLength(8);
    add("other", "beta");
    expect(() => mesh.peekSession("beta")).toThrow(/Ambiguous/);
    expect(mesh.peekSession("oth").session.sessionId).toBe("other");
  });

  it("wakes idle callers and merges replies delivered during a busy turn", async () => {
    const { mesh, add } = harness();
    const caller = add("caller"); add("a"); add("b");
    const ask = (to: string, question: string) => mesh.askSession({ fromSessionId: "caller", to, question });
    expect(await ask("a", "first")).toMatchObject({ status: "queued", targetSessionId: "a" });
    await nextTick();
    expect(caller.run).toHaveBeenCalledWith(expect.stringContaining("reply to first"));
    const release = caller.hold();
    const busy = mesh.runTurn("caller", "busy");
    await Promise.all([ask("a", "second"), ask("b", "third")]);
    await nextTick();
    expect(mesh.peekSession("caller").activePrompt).toBe("busy");
    expect(caller.run).toHaveBeenCalledTimes(2);
    const queued = mesh.runTurn("caller", "later");
    release(); await Promise.all([busy, queued]);
    expect(caller.run.mock.calls[2]![0]).toMatch(/reply to second[\s\S]*reply to third/);
    expect(caller.run.mock.lastCall![0]).toBe("later");
  });

  it("returns sync answers or timeouts without a late wake and clears timers on close", async () => {
    vi.useFakeTimers();
    const { mesh, add } = harness();
    const caller = add("caller"), target = add("target");
    const ask = () => mesh.askSession({ fromSessionId: "caller", to: "target", question: "question", waitMs: 100 });
    expect(await ask()).toMatchObject({ status: "answered", answer: "reply to question" });
    expect(vi.getTimerCount()).toBe(0);
    const release = target.hold();
    const pending = ask();
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({ status: "timeout" });
    release(); await nextTick();
    expect(caller.run).not.toHaveBeenCalled();
    const releaseLast = target.hold();
    const waiting = ask(); const closing = mesh.close();
    expect(target.abort).toHaveBeenCalledOnce();
    expect(await waiting).toMatchObject({ status: "timeout" });
    expect(vi.getTimerCount()).toBe(0);
    releaseLast(); await closing;
    await expect(ask()).rejects.toThrow(/use peek/);
  });

  it("only interrupts a direct child and runs the urgent consult ahead of queued work", async () => {
    const { mesh, add } = harness();
    add("parent"); const child = add("child", undefined, "parent"); add("peer");
    const ask = (fromSessionId: string) => mesh.askSession({ fromSessionId, to: "child", question: "urgent", urgent: true, waitMs: 2000 });
    await expect(ask("peer")).rejects.toThrow(/direct parent/);
    const release = child.hold();
    const first = mesh.runTurn("child", "first");
    const later = mesh.runTurn("child", "later");
    const urgent = ask("parent");
    expect(child.abort).toHaveBeenCalledOnce();
    release(); await Promise.all([first, later, urgent]);
    expect(child.run.mock.calls.flat()).toEqual(["first", "urgent", "later"]);
  });

  it.each([true, false])("delivers a child question to its busy parent (steer supported: %s)", async supported => {
    const { mesh, add } = harness();
    const parent = add("parent"); const child = add("child", undefined, "parent");
    if (!supported) Reflect.deleteProperty(parent, "steer");
    const release = parent.hold(); const busy = mesh.runTurn("parent", "busy");
    expect(await mesh.askSession({ fromSessionId: "child", to: "parent", question: "help" })).toMatchObject({ status: supported ? "steered" : "queued" });
    if (supported) expect(parent.steer).toHaveBeenCalledWith(expect.stringContaining("help"));
    release(); await busy;
    expect(parent.run).toHaveBeenCalledTimes(supported ? 1 : 2);
    expect(child.run).toHaveBeenCalledWith(expect.stringContaining("[consult_reply from parent (parent)]\n" + (supported ? "busy" : "reply to [child_question")));

    const finish = parent.hold();
    const active = mesh.runTurn("parent", "working");
    const answer = mesh.askSession({ fromSessionId: "child", to: "parent", question: "sync", waitMs: 1000 });
    finish(); await active;
    expect(await answer).toMatchObject({ status: "answered", answer: "reply to sync" });
    expect(child.run).toHaveBeenCalledTimes(1);
  });

  it("rejects self and nested consults", async () => {
    const { mesh, add } = harness();
    add("a"); const b = add("b"); add("c");
    const ask = (fromSessionId: string, to: string) => mesh.askSession({ fromSessionId, to, question: "work" });
    await expect(ask("a", "a")).rejects.toThrow(/self/);
    const release = b.hold(); await ask("a", "b");
    await expect(ask("b", "c")).rejects.toThrow(/Nested/);
    release();
  });

  it("enforces rolling hourly quotas per caller", async () => {
    vi.useFakeTimers();
    const { mesh, add } = harness({ consultsPerHour: 1, spawnsPerHour: 1 }); add("a"); add("b");
    const spawn = () => mesh.spawnSession({ parentSessionId: "a", prompt: "task", reportBack: false });
    const ask = () => mesh.askSession({ fromSessionId: "a", to: "b", question: "task", waitMs: 100 });
    spawn(); await ask();
    expect(spawn).toThrow(/quota/); await expect(ask()).rejects.toThrow(/quota/);
    vi.setSystemTime(Date.now() + 3600000);
    expect(spawn().status).toBe("started"); expect((await ask()).status).toBe("answered");
  });

  it("reports only requested children, prevents grandchildren, and deduplicates only the parent's peek", async () => {
    const { mesh, add, dir } = harness(); const parent = add("parent");
    const release = parent.hold(); const busy = mesh.runTurn("parent", "busy");
    const spawn = (name: string, reportBack?: boolean) => mesh.spawnSession({ parentSessionId: "parent", name, prompt: name, reportBack });
    const seen = spawn("seen"); spawn("unseen"); spawn("silent", false);
    expect(() => mesh.spawnSession({ parentSessionId: seen.sessionId, prompt: "more" })).toThrow(/cannot spawn/);
    await nextTick();
    expect(mesh.peekSession("seen", { viewerSessionId: "parent" }).session).toMatchObject({ cwd: dir, parentId: "parent", reportBack: true });
    mesh.peekSession("unseen", { viewerSessionId: seen.sessionId });
    release(); await busy;
    expect(parent.run).toHaveBeenCalledTimes(2);
    expect(parent.run.mock.lastCall![0]).toContain("reply to unseen");
    expect(parent.run.mock.lastCall![0]).not.toMatch(/reply to (seen|silent)/);
  });

  it("bounds queued jobs and keeps the newest wakes, reporting wake failures", async () => {
    const onError = vi.fn();
    const failure = new Error("wake failed");
    const dispatchTurn = vi.fn().mockRejectedValue(failure);
    const { mesh, add } = harness({ maxQueueSize: 1, maxWakeBufferSize: 1, dispatchTurn, onError });
    const caller = add("caller"); add("peer");
    const finish = caller.hold();
    const active = mesh.runTurn("caller", "first");
    const queued = mesh.runTurn("caller", "second");
    await expect(mesh.runTurn("caller", "overflow")).rejects.toThrow("queue is full");
    for (const question of ["older", "newer"]) {
      await mesh.askSession({ fromSessionId: "caller", to: "peer", question });
    }
    await nextTick();
    finish(); await Promise.all([active, queued]);
    expect(dispatchTurn.mock.calls[0]?.[2].items.map((i: { text: string }) => i.text)).toEqual(["reply to newer"]);
    expect(onError).toHaveBeenCalledWith(failure, { sessionId: "caller", kind: "wake" });
  });

  it("scopes daemon routes and RPC actors to the factory credential", async () => {
    const dir = temp();
    const tokens = new Map<string, string>();
    const daemon = new OnlyLoopsDaemon({ sessionsRoot: dir, factory: { createSession(spec) {
      tokens.set(spec.sessionId, spec.sessionToken!);
      return kernel(spec.sessionId, dir) as unknown as OnlyLoopsKernel;
    } } });
    try {
      const { url } = await daemon.listenTcp();
      const post = (path: string, token: string, body: object) => fetch(url + path, {
        method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
      });
      const rpc = async (token: string, method: string, params: object = {}) =>
        (await post("/rpc", token, { method: `sessions.${method}`, params })).json();
      expect((await post("/sessions", daemon.authToken, { sandboxMode: false })).status).toBe(400);
      expect((await rpc(daemon.authToken, "create", { sandboxMode: "invalid" })).error.code).toBe(-32602);
      const parent = daemon.createManagedSession({ cwd: dir }).sessionId;
      const parentToken = tokens.get(parent)!;
      const child = (await rpc(parentToken, "spawn", { prompt: "start", reportBack: false })).result.sessionId;
      const token = tokens.get(child)!;
      expect(new Set([token, parentToken, daemon.authToken]).size).toBe(3);
      expect((await rpc(token, "list")).result.sessions).toHaveLength(2);
      expect((await rpc(token, "peek", { sessionRef: parent })).result.session.sessionId).toBe(parent);
      expect((await rpc(token, "ask", { to: parent, question: "hello", waitMs: 500 })).result.answer).toBe("reply to hello");
      expect((await rpc(token, "spawn", { prompt: "more" })).error.message).toMatch(/cannot spawn/);
      for (const [method, params] of [
        ["ask", { fromSessionId: parent, question: "hello", to: parent }],
        ["peek", { viewerSessionId: parent, sessionRef: child }],
        ["spawn", { parentSessionId: parent, prompt: "more" }],
      ] as const) expect((await rpc(token, method, params)).error.message).toBe("Cannot act as another session");
      for (const path of ["/sessions", `/sessions/${parent}/abort`, `/sessions/${parent}/prompt`, "/rpc"]) {
        expect((await post(path, token, { method: "sessions.create" })).status).toBe(403);
      }
      await daemon.mesh.close();
      expect(() => daemon.createManagedSession({ cwd: dir })).toThrow(/closed/);
      const [failedId, failedToken] = [...tokens.entries()].at(-1)!;
      expect((await post(`/sessions/${failedId}/abort`, daemon.authToken, {})).status).toBe(404);
      expect((await post("/rpc", failedToken, { method: "sessions.list" })).status).toBe(401);
    } finally { await daemon.close(); }
  });

  it.each(["true", "false"])("parses explicit boolean CLI flags (%s)", async value => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ result: {} }));
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const flags = { url: "http://localhost", token: "example" };
      await sessionCommand(["ask", "peer", "question"], { ...flags, urgent: value });
      await sessionCommand(["spawn", "task"], { ...flags, "no-report-back": value });
      const params = fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).params);
      expect(params[0].urgent).toBe(value === "true");
      expect(params[1].reportBack).toBe(value === "false");
      await expect(sessionCommand(["ask"], { urgent: "maybe" })).rejects.toThrow("--urgent expects true or false");
    } finally { fetchSpy.mockRestore(); output.mockRestore(); }
  });

  it("inherits parent sandboxMode and blocks sandbox weakening or cwd escape via scoped token", async () => {
    const dir = temp();
    const childDir = path.join(dir, "sub");
    fs.mkdirSync(childDir, { recursive: true });
    const outsideDir = temp();
    const escapeLink = path.join(dir, "escape");
    fs.symlinkSync(outsideDir, escapeLink);
    const fileInDir = path.join(dir, "file.txt");
    fs.writeFileSync(fileInDir, "x");
    const linkParentRoot = temp();
    const symlinkedParentDir = path.join(linkParentRoot, "ws-link");
    fs.symlinkSync(dir, symlinkedParentDir);
    const tokens = new Map<string, string>();
    const seenModes = new Map<string, string | undefined>();
    const seenCwds = new Map<string, string>();
    const daemon = new OnlyLoopsDaemon({
      sessionsRoot: temp(),
      defaultSandboxMode: "workspace-write",
      factory: {
        createSession: spec => {
          if (spec.sessionToken) tokens.set(spec.sessionId, spec.sessionToken);
          seenModes.set(spec.sessionId, spec.sandboxMode);
          seenCwds.set(spec.sessionId, spec.cwd);
          return kernel(spec.sessionId, spec.sessionDir) as unknown as OnlyLoopsKernel;
        },
      },
    });
    try {
      const { url } = await daemon.listenTcp();
      const rpc = (token: string, params: object) =>
        fetch(`${url}/rpc`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "sessions.spawn", params }),
        }).then(r => r.json());

      // Parent inherits daemon default ("workspace-write")
      const parent = daemon.createManagedSession({ cwd: dir }).sessionId;
      const parentToken = tokens.get(parent)!;
      expect(seenModes.get(parent)).toBe("workspace-write");

      // Scoped token cannot weaken sandboxMode or escape parent cwd (including via symlink)
      expect((await rpc(parentToken, { prompt: "x", sandboxMode: "off" })).error.message).toMatch(/weaken sandboxMode/);
      expect((await rpc(parentToken, { prompt: "x", cwd: outsideDir })).error.message).toMatch(/outside its cwd/);
      expect((await rpc(parentToken, { prompt: "x", cwd: "./escape" })).error.message).toMatch(/outside its cwd/);
      expect((await rpc(parentToken, { prompt: "x", cwd: "./missing" })).error.message).toMatch(/existing directory/);
      expect((await rpc(parentToken, { prompt: "x", cwd: "./file.txt" })).error.message).toMatch(/existing directory/);

      // Tightening to read-only and spawning inside a subdir is allowed
      const strictChild = (await rpc(parentToken, { prompt: "x", cwd: childDir, sandboxMode: "read-only", reportBack: false })).result.sessionId;
      expect(seenModes.get(strictChild)).toBe("read-only");
      expect(seenCwds.get(strictChild)).toBe(fs.realpathSync(childDir));

      // Symlinked parent cwd still accepts canonical subdirectory path
      const symParent = daemon.createManagedSession({ cwd: symlinkedParentDir }).sessionId;
      const symParentToken = tokens.get(symParent)!;
      const symChild = (await rpc(symParentToken, { prompt: "x", cwd: fs.realpathSync(childDir), reportBack: false })).result.sessionId;
      expect(seenCwds.get(symChild)).toBe(fs.realpathSync(childDir));

      // Explicit stricter parent ("read-only") is inherited by child when omitted
      const roParent = daemon.createManagedSession({ cwd: dir, sandboxMode: "read-only" }).sessionId;
      const roParentToken = tokens.get(roParent)!;
      expect((await rpc(roParentToken, { prompt: "x", sandboxMode: "workspace-write" })).error.message).toMatch(/weaken sandboxMode/);
      const roChild = (await rpc(roParentToken, { prompt: "x", reportBack: false })).result.sessionId;
      expect(seenModes.get(roChild)).toBe("read-only");
    } finally {
      await daemon.close();
    }
  });

  it("routes daemon RPCs and dispatches the child report through the host", async () => {
    const dir = temp();
    const host = kernel("host", dir);
    const daemon = new OnlyLoopsDaemon({ sessionsRoot: dir,
      factory: { createSession: spec => kernel(spec.sessionId, spec.sessionDir) as unknown as OnlyLoopsKernel },
      meshOptions: { dispatchTurn: (_id, prompt) => host.run(prompt) },
    });
    try {
      const { url } = await daemon.listenTcp();
      async function rpc(method: string, params: object = {}) {
        const response = await fetch(`${url}/rpc`, { method: "POST", headers: { authorization: `Bearer ${daemon.authToken}` },
          body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: `sessions.${method}`, params }) });
        const envelope = await response.json(); expect(envelope.error).toBeUndefined(); return envelope.result;
      }
      const { sessionId } = await rpc("create", { cwd: dir });
      const child = await rpc("spawn", { parentSessionId: sessionId, name: "worker", prompt: "start" });
      expect(host.run).toHaveBeenCalledWith(expect.stringContaining("reply to start"));
      expect((await rpc("list")).sessions[1]).toMatchObject({ sessionId: child.sessionId, name: "worker", parentId: sessionId });
      expect(await rpc("ask", { fromSessionId: sessionId, to: "worker", question: "hello", waitMs: 100 })).toMatchObject({ status: "answered", answer: "reply to hello" });
      expect((await rpc("peek", { sessionRef: "worker", turns: 1 })).turns).toEqual([{ prompt: "hello", answer: "reply to hello" }]);
    } finally { await daemon.close(); }
  });
});

describe("team-mode mesh foundation", () => {
  it("supports steer, wait, stop, and tree isolation", async () => {
    const { mesh, add } = harness();
    add("p1");
    const c1 = add("c1", "worker-1", "p1");
    add("p2");
    add("c2", "worker-2", "p2");

    // Tree isolation hides p2/c2 from p1
    expect(mesh.listSessions({ viewerSessionId: "p1", isolateTrees: true }).map(s => s.sessionId)).toEqual(["p1", "c1"]);
    expect(() => mesh.peekSession("c2", { viewerSessionId: "p1", isolateTrees: true })).toThrow(/not found/);

    // Steer when idle returns active: false
    expect(mesh.steerSession({ fromSessionId: "p1", to: "c1", message: "ping" })).toEqual({
      targetSessionId: "c1",
      steered: false,
      active: false,
    });

    // Steer during active turn delegates to kernel.steer; non-parent rejected
    const release = c1.hold();
    const activeTurn = mesh.runTurn("c1", "work");
    const queuedTurn = mesh.runTurn("c1", "next");
    expect(() => mesh.steerSession({ fromSessionId: "p2", to: "c1", message: "nope" })).toThrow(/direct parent/);
    expect(mesh.steerSession({ fromSessionId: "p1", to: "c1", message: "adjust" })).toEqual({
      targetSessionId: "c1",
      steered: true,
      active: true,
    });
    expect(c1.steer).toHaveBeenCalledWith("adjust");

    // Wait times out while active, and honors AbortSignal
    expect(await mesh.waitSession({ viewerSessionId: "p1", to: "c1", waitMs: 0 })).toMatchObject({ status: "timeout", active: true });
    const ac = new AbortController();
    const abortedWait = mesh.waitSession({ viewerSessionId: "p1", to: "c1", waitMs: 5000, signal: ac.signal });
    ac.abort();
    expect(await abortedWait).toMatchObject({ status: "timeout", active: true });

    // Stop aborts active turn, drops queued work, closes kernel, and unblocks waiters
    const settlingWait = mesh.waitSession({ viewerSessionId: "p1", to: "c1", waitMs: 5000 });
    const stopped = mesh.stopSession({ fromSessionId: "p1", to: "c1" });
    release();
    expect(await stopped).toEqual({ targetSessionId: "c1", status: "exited", aborted: true, droppedQueued: 1 });
    expect(await settlingWait).toMatchObject({ status: "settled", active: false, session: { status: "exited" } });
    await expect(activeTurn).resolves.toBeDefined();
    await expect(queuedTurn).rejects.toThrow(/exited/);
    expect(c1.abort).toHaveBeenCalledOnce();
    expect(c1.close).toHaveBeenCalledOnce();
    expect(() => mesh.steerSession({ fromSessionId: "p1", to: "c1", message: "late" })).toThrow(/use peek/);
    expect(await mesh.stopSession({ fromSessionId: "p1", to: "c1" })).toEqual({
      targetSessionId: "c1",
      status: "exited",
      aborted: false,
      droppedQueued: 0,
    });
  });

  it("accumulates turn_end usage metrics and clones snapshots", async () => {
    const { mesh, dir } = harness();
    const k = kernel("worker", dir);
    mesh.registerSession({ sessionId: "worker", cwd: dir, sessionDir: dir, role: "explorer", fresh: true, kernel: k });
    k.emit({
      type: "turn_end",
      sessionId: "worker",
      turn: 1,
      stopReason: "completed",
      text: "one",
      providerId: "p",
      model: "m",
      usage: { inputTokens: 100, cachedInputTokens: 40, cacheWriteTokens: 0, outputTokens: 25 },
    });
    k.emit({
      type: "turn_end",
      sessionId: "worker",
      turn: 2,
      stopReason: "completed",
      text: "two",
      providerId: "p",
      model: "m",
      usage: { inputTokens: 50, cachedInputTokens: 10, cacheWriteTokens: 0, outputTokens: 15 },
    });
    await mesh.runTurn("worker", "hi");
    const summary = mesh.listSessions()[0]!;
    expect(summary.role).toBe("explorer");
    expect(summary.fresh).toBe(true);
    expect(summary.usage).toMatchObject({ inputTokens: 150, outputTokens: 40, cacheReadTokens: 50 });
    expect(typeof summary.usage?.wallMs).toBe("number");
    // Mutating returned summary must not mutate internal mesh state
    summary.usage!.inputTokens = 999999;
    expect(mesh.listSessions()[0]!.usage?.inputTokens).toBe(150);
  });

  it("seals blindGroup siblings on peek/ask/diff until revealed and enforces reveal RPC authorization", async () => {
    const dir = temp();
    const tokens = new Map<string, string>();
    const diffs = new Map<string, { sessionId: string; worktreePath: string; diff: string; truncated: boolean }>();
    const daemon = new OnlyLoopsDaemon({
      sessionsRoot: temp(),
      isolateSessionTrees: true,
      factory: {
        createSession: spec => {
          if (spec.sessionToken) tokens.set(spec.sessionId, spec.sessionToken);
          return kernel(spec.sessionId, spec.sessionDir) as unknown as OnlyLoopsKernel;
        },
      },
      meshOptions: {
        readWorktreeDiff: id => diffs.get(id),
      },
    });
    try {
      const { url } = await daemon.listenTcp();
      const rpc = (token: string, method: string, params: object) =>
        postDaemonRpc(url, token, method, params);

      const coord = daemon.createManagedSession({ cwd: dir, name: "coord" });
      const coordToken = tokens.get(coord.sessionId)!;
      const otherRoot = daemon.createManagedSession({ cwd: dir, name: "other-root" });
      const otherToken = tokens.get(otherRoot.sessionId)!;

      // Register two sibling sessions in blindGroup "g1" directly under coord
      const aKernel = kernel("sib-a", dir);
      const bKernel = kernel("sib-b", dir);
      const aToken = "tok-a";
      const bToken = "tok-b";
      daemon.registerExternalSession({
        sessionId: "sib-a", sessionDir: dir, cwd: dir, name: "sib-a",
        blindGroup: "g-ext", role: "verifier", kernel: aKernel, sessionToken: aToken,
      });
      daemon.registerExternalSession({
        sessionId: "sib-b", sessionDir: dir, cwd: dir, name: "sib-b",
        blindGroup: "g-ext", role: "verifier", kernel: bKernel, sessionToken: bToken,
      });
      // Use direct mesh registration for parented blind-group siblings to test ACL + reveal RPC
      const spawnedA = await rpc(coordToken, "sessions.spawn", { prompt: "a", name: "sa", blindGroup: "g1", role: "verifier", reportBack: false }) as { sessionId: string };
      const spawnedB = await rpc(coordToken, "sessions.spawn", { prompt: "b", name: "sb", blindGroup: "g1", role: "verifier", reportBack: false }) as { sessionId: string };
      const tokA = tokens.get(spawnedA.sessionId)!;
      const tokB = tokens.get(spawnedB.sessionId)!;

      // Siblings cannot peek or ask each other before reveal
      await expect(rpc(tokA, "sessions.peek", { sessionRef: spawnedB.sessionId })).rejects.toThrow(/sealed/i);
      await expect(rpc(tokA, "sessions.ask", { to: spawnedB.sessionId, question: "what did you find?" })).rejects.toThrow(/sealed/i);
      await expect(rpc(tokB, "sessions.peek", { sessionRef: spawnedA.sessionId })).rejects.toThrow(/sealed/i);

      // Direct unit-level sibling diff seal
      daemon.mesh.registerSession({
        sessionId: "wt-a", sessionDir: dir, cwd: dir, blindGroup: "g2", worktreePath: "/tmp/wt-a", kernel: kernel("wt-a", dir),
      });
      daemon.mesh.registerSession({
        sessionId: "wt-b", sessionDir: dir, cwd: dir, blindGroup: "g2", worktreePath: "/tmp/wt-b", kernel: kernel("wt-b", dir),
      });
      diffs.set("wt-b", { sessionId: "wt-b", worktreePath: "/tmp/wt-b", diff: "diff --git", truncated: false });
      expect(() => daemon.mesh.getWorktreeDiff("wt-b", { viewerSessionId: "wt-a" })).toThrow(/sealed/i);

      // Coordinator CAN peek its blind-group children before reveal
      expect(await rpc(coordToken, "sessions.peek", { sessionRef: spawnedA.sessionId })).toMatchObject({
        session: { sessionId: spawnedA.sessionId, blindGroup: "g1", role: "verifier" },
      });

      // Sibling and unrelated root tokens CANNOT reveal group "g1"
      await expect(rpc(tokA, "session.revealGroup", { groupId: "g1" })).rejects.toThrow(/cannot reveal|coordinator/i);
      await expect(rpc(otherToken, "session.revealGroup", { groupId: "g1" })).rejects.toThrow(/outside coordinator tree/i);
      await expect(rpc(coordToken, "session.revealGroup", { groupId: "g-ext" })).rejects.toThrow(/outside coordinator tree/i);

      // Coordinator CAN reveal via session.revealGroup RPC
      const revealed = await rpc(coordToken, "session.revealGroup", { groupId: "g1" }) as { groupId: string; revealed: boolean; members: Array<{ sessionId: string }> };
      expect(revealed.groupId).toBe("g1");
      expect(revealed.revealed).toBe(true);
      expect(revealed.members.map(m => m.sessionId).sort()).toEqual([spawnedA.sessionId, spawnedB.sessionId].sort());

      // Now siblings CAN peek and ask each other
      expect(await rpc(tokA, "sessions.peek", { sessionRef: spawnedB.sessionId })).toMatchObject({
        session: { sessionId: spawnedB.sessionId },
      });
      expect(await rpc(tokA, "sessions.ask", { to: spawnedB.sessionId, question: "compare", waitMs: 500 })).toMatchObject({
        status: "answered",
      });

      // Admin token can reveal g2 (and empty groups idempotently)
      const revealedG2 = await rpc(daemon.authToken, "sessions.revealGroup", { groupId: "g2" }) as { revealed: boolean };
      expect(revealedG2.revealed).toBe(true);
      expect(daemon.mesh.getWorktreeDiff("wt-b", { viewerSessionId: "wt-a" }).diff).toBe("diff --git");
      expect(daemon.mesh.revealBlindGroup("empty-group")).toEqual({ groupId: "empty-group", revealed: true, members: [] });
      expect(() => daemon.mesh.revealBlindGroup("   ")).toThrow(/groupId is required/);
      expect(() => daemon.mesh.listSessions()).not.toThrow();
      void aToken; void bToken;
    } finally {
      await daemon.close();
    }
  });

  it("creates detached git worktrees, reads tracked+untracked diffs, and cleans up on stop and close", async () => {
    const repo = temp();
    const nonGit = temp();
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "hello.txt"), "hello world\n");
    execFileSync("git", ["add", "hello.txt"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

    const seenCwds = new Map<string, string>();
    const daemon = new OnlyLoopsDaemon({
      sessionsRoot: temp(),
      factory: {
        createSession: spec => {
          seenCwds.set(spec.sessionId, spec.cwd);
          return kernel(spec.sessionId, spec.sessionDir) as unknown as OnlyLoopsKernel;
        },
      },
    });
    try {
      const { url } = await daemon.listenTcp();

      // Non-git cwd fails cleanly
      expect(() => daemon.createManagedSession({ cwd: nonGit, worktree: true })).toThrow(/git repository/i);

      // Invalid role rejected by RPC
      await expect(postDaemonRpc(url, daemon.authToken, "sessions.create", { cwd: repo, role: "invalid" })).rejects.toThrow(/Invalid role/);

      const w1 = daemon.createManagedSession({ cwd: repo, name: "wt-1", worktree: true, role: "worker", fresh: true });
      const w2 = daemon.createManagedSession({ cwd: repo, name: "wt-2", worktree: true, role: "worker" });
      expect(w1.worktreePath).toBeTruthy();
      expect(w1.cwd).toBe(fs.realpathSync(w1.worktreePath!));
      expect(seenCwds.get(w1.sessionId)).toBe(w1.cwd);
      expect(w1.worktreePath).not.toBe(repo);
      expect(fs.existsSync(w1.worktreePath!)).toBe(true);
      expect(fs.existsSync(w2.worktreePath!)).toBe(true);

      // Mutate tracked file + add untracked file inside w1 worktree only
      fs.writeFileSync(path.join(w1.worktreePath!, "hello.txt"), "hello worktree\n");
      fs.writeFileSync(path.join(w1.worktreePath!, "new-file.txt"), "brand new\n");

      const diffRes = await postDaemonRpc(url, daemon.authToken, "sessions.diff", { to: w1.sessionId }) as {
        sessionId: string;
        worktreePath: string;
        diff: string;
        truncated: boolean;
      };
      expect(diffRes.sessionId).toBe(w1.sessionId);
      expect(diffRes.diff).toContain("-hello world");
      expect(diffRes.diff).toContain("+hello worktree");
      expect(diffRes.diff).toContain("brand new");
      expect(diffRes.truncated).toBe(false);

      // Original repo and w2 remain untouched
      expect(fs.readFileSync(path.join(repo, "hello.txt"), "utf8")).toBe("hello world\n");
      expect(fs.existsSync(path.join(repo, "new-file.txt"))).toBe(false);
      expect(execFileSync("git", ["status", "--short"], { cwd: repo, encoding: "utf8" })).toBe("");

      // Stop removes w1 worktree immediately
      await daemon.mesh.stopSession({ to: w1.sessionId });
      expect(fs.existsSync(w1.worktreePath!)).toBe(false);

      // Closing daemon removes w2 worktree as well
      const w2Path = w2.worktreePath!;
      await daemon.close();
      expect(fs.existsSync(w2Path)).toBe(false);
      const wtList = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" });
      expect(wtList).not.toContain(w1.worktreePath!);
      expect(wtList).not.toContain(w2Path);
    } finally {
      await daemon.close();
    }
  });

  it("runs local Unix-socket mesh host and cleans up socket directory on close", async () => {
    const dir = temp();
    const existingSession = temp();
    fs.writeFileSync(path.join(existingSession, "runtime.json"), JSON.stringify({
      sessionId: "existing",
      daemon: { url: "http://127.0.0.1:9999", token: "tok" },
    }));
    const disabled = createLocalMeshHost({
      sessionsRoot: temp(),
      env: { ONLYLOOPS_SESSION: existingSession },
      factory: { createSession: spec => kernel(spec.sessionId, spec.sessionDir) as unknown as OnlyLoopsKernel },
    });
    expect(disabled.enabled).toBe(false);
    expect(await disabled.start()).toBeUndefined();

    const meshHost = createLocalMeshHost({
      sessionsRoot: temp(),
      env: {},
      isolateSessionTrees: true,
      factory: { createSession: spec => kernel(spec.sessionId, spec.sessionDir) as unknown as OnlyLoopsKernel },
    });
    let socketPath = "";
    try {
      const prepared = await meshHost.prepareAsync("coord-unix");
      expect(prepared).toBeDefined();
      expect(prepared!.daemonUrl.startsWith("unix://")).toBe(true);
      expect(prepared!.runtimeState.daemon?.url).toBe(prepared!.daemonUrl);
      socketPath = prepared!.daemonUrl.slice("unix://".length);
      expect(fs.existsSync(socketPath)).toBe(true);

      const coordKernel = kernel("coord-unix", dir);
      meshHost.register({
        sessionId: "coord-unix",
        sessionDir: dir,
        cwd: dir,
        name: "coord",
        kernel: coordKernel,
        sessionToken: prepared!.sessionToken,
      });

      const child = await postDaemonRpc(prepared!.daemonUrl, prepared!.sessionToken, "sessions.spawn", {
        prompt: "run task",
        name: "unix-child",
        role: "explorer",
        fresh: true,
        reportBack: false,
      }) as { sessionId: string; role: string };
      expect(child.role).toBe("explorer");
      const waited = await postDaemonRpc(prepared!.daemonUrl, prepared!.sessionToken, "sessions.wait", {
        to: child.sessionId,
        waitMs: 1000,
      }) as { status: string; turns: Array<{ answer: string }> };
      expect(waited.status).toBe("settled");
      expect(waited.turns[0]?.answer).toBe("reply to run task");
    } finally {
      await meshHost.close();
    }
    expect(socketPath).not.toBe("");
    expect(fs.existsSync(socketPath)).toBe(false);
    expect(fs.existsSync(path.dirname(socketPath))).toBe(false);
  });

  it("routes session CLI steer, stop, wait, diff, reveal-group, and spawn flags", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ result: { ok: true } }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const flags = { url: "http://127.0.0.1:1234", token: "tok", from: "coord" };
    try {
      await sessionCommand(["spawn", "do work"], {
        ...flags,
        name: "w1",
        model: "m1",
        "blind-group": "g1",
        role: "worker",
        worktree: true,
        fresh: true,
      });
      await sessionCommand(["steer", "w1", "keep going"], flags);
      await sessionCommand(["wait", "w1"], { ...flags, "wait-ms": "2000" });
      await sessionCommand(["diff", "w1"], flags);
      await sessionCommand(["reveal-group", "g1"], flags);
      await sessionCommand(["stop", "w1"], flags);

      const calls = fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> });
      expect(calls[0]).toMatchObject({
        method: "sessions.spawn",
        params: { parentSessionId: "coord", prompt: "do work", name: "w1", model: "m1", blindGroup: "g1", role: "worker", worktree: true, fresh: true },
      });
      expect(calls[1]).toMatchObject({ method: "sessions.steer", params: { fromSessionId: "coord", to: "w1", message: "keep going" } });
      expect(calls[2]).toMatchObject({ method: "sessions.wait", params: { viewerSessionId: "coord", to: "w1", waitMs: 2000 } });
      expect(calls[3]).toMatchObject({ method: "sessions.diff", params: { viewerSessionId: "coord", to: "w1" } });
      expect(calls[4]).toMatchObject({ method: "session.revealGroup", params: { fromSessionId: "coord", groupId: "g1" } });
      expect(calls[5]).toMatchObject({ method: "sessions.stop", params: { fromSessionId: "coord", to: "w1" } });
    } finally {
      fetchSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
