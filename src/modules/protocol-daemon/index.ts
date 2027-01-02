import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { OnlyLoopsKernel } from "../../core/kernel.js";
import type { KernelEvent, UserPromptInput } from "../../core/types.js";
import type { SandboxMode } from "../sandbox-guard/sandbox.js";
import { removeSessionRuntime, updateSessionRuntime, type SessionRuntimeState } from "../../session-runtime.js";

import type { PeerContext, PeerExchangeBroker } from "../peer-exchange/index.js";
import { handleMcpRpc, type McpBridgeManager } from "../mcp-bridge/index.js";
import {
  SessionMesh,
  type SessionMeshOptions,
  type SessionRegistration,
  type SessionRole,
  type SessionSpec,
  type SessionSummary,
  type SessionWorktreeDiffResult,
  type WakeItem,
} from "../session-mesh/index.js";
import {
  SANDBOX_RANK,
  optionalBoolean,
  optionalNumber,
  optionalText,
  parseDaemonPromptBody,
  parseSandboxMode,
  parseSessionRole,
  parseWaitMs,
  readJsonBody,
  requiredText,
  resolveScopedSpawnCwd,
  sendJson,
  sessionSpec,
} from "./http-helpers.js";
import { WorktreeManager, type WorktreeHandle } from "./worktree.js";

export { createLocalMeshHost, type LocalMeshHost, type LocalMeshHostOptions, type PreparedExternalSession } from "./local-mesh.js";
export { WorktreeManager, type WorktreeHandle } from "./worktree.js";

export type ManagedSessionSummary = SessionSummary;
export type ManagedSessionStatus = SessionSummary["status"];

export interface DaemonSessionFactory {
  createSession(params: {
    sessionId: string;
    cwd: string;
    sessionDir: string;
    model?: string;
    providerId?: string;
    sandboxMode?: SandboxMode;
    parentSessionId?: string;
    blindGroup?: string;
    role?: SessionRole;
    worktreePath?: string;
    fresh?: boolean;
    sessionToken?: string;
    sessionEnv?: Record<string, string>;
    runtimeState?: Partial<SessionRuntimeState>;
  }): OnlyLoopsKernel;
}

export interface OnlyLoopsDaemonOptions {
  sessionsRoot: string;
  factory: DaemonSessionFactory;
  authToken?: string;
  defaultSandboxMode?: SandboxMode;
  /** Restrict scoped session tokens to their own parent/child tree (recommended for shared multi-chat setups). */
  isolateSessionTrees?: boolean;
  peerBroker?: PeerExchangeBroker;
  peerContext?(sessionId: string): Omit<PeerContext, "sessionId" | "signal">;
  mcpBridge?: McpBridgeManager;
  meshOptions?: Omit<SessionMeshOptions, "createSession">;
}

export interface ExternalSessionRegistration {
  sessionId: string;
  sessionDir: string;
  cwd: string;
  name?: string;
  sandboxMode?: SandboxMode;
  blindGroup?: string;
  role?: SessionRole;
  fresh?: boolean;
  kernel: SessionRegistration["kernel"];
  sessionToken: string;
  onWake?: (item: WakeItem) => void;
  replaceExternal?: boolean;
}

interface ManagedSession {
  sessionDir: string;
  sessionToken: string;
  kernel: SessionRegistration["kernel"] & { cwd?: string };
  sseClients: Set<http.ServerResponse>;
  recentEvents: KernelEvent[];
  unsubscribe?: () => void;
  external?: boolean;
}

const SCOPED_RPC_METHODS = new Set([
  "sessions.peek",
  "sessions.ask",
  "sessions.spawn",
  "sessions.steer",
  "sessions.stop",
  "sessions.wait",
  "sessions.diff",
  "sessions.revealGroup",
  "session.revealGroup",
  "peers.list",
  "peers.ask",
  "peers.watch",
  "peers.tell",
  "mcp.servers",
  "mcp.tools",
  "mcp.call",
  "mcp.resources",
  "mcp.read",
]);

/**
 * Daemon-first control plane (App-Server).
 * Hosts multiple concurrent OnlyLoops sessions behind HTTP JSON-RPC + SSE event streams
 * (bindable to 127.0.0.1 or a Unix domain socket), allowing CLI, Orca/T3 workbenches,
 * Web UI, and IM/chat bridges to observe, steer, or take over the same live session.
 */
export class OnlyLoopsDaemon {
  readonly peers?: PeerExchangeBroker;
  readonly mcp?: McpBridgeManager;
  private readonly peerContext?: OnlyLoopsDaemonOptions["peerContext"];
  readonly mesh: SessionMesh;
  readonly authToken: string;
  private readonly sessionsRoot: string;
  private readonly factory: DaemonSessionFactory;
  private readonly worktrees = new WorktreeManager();
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly sessionTokens = new Map<string, string>();
  private readonly tokenBySession = new Map<string, string>();
  private readonly defaultSandboxMode?: SandboxMode;
  private readonly isolateSessionTrees: boolean;
  private daemonUrl?: string;
  private unixSocketPath?: string;
  private server?: http.Server;

  constructor(options: OnlyLoopsDaemonOptions) {
    this.sessionsRoot = path.resolve(options.sessionsRoot);
    this.factory = options.factory;
    this.peers = options.peerBroker;
    this.mcp = options.mcpBridge;
    this.peerContext = options.peerContext;
    this.defaultSandboxMode = options.defaultSandboxMode;
    this.isolateSessionTrees = Boolean(options.isolateSessionTrees);
    const userOnExit = options.meshOptions?.onSessionExit;
    const userReadDiff = options.meshOptions?.readWorktreeDiff;
    this.mesh = new SessionMesh({
      ...options.meshOptions,
      createSession: spec => this.createRegistration(spec),
      readWorktreeDiff: sessionId => this.worktrees.diff(sessionId) ?? userReadDiff?.(sessionId),
      onSessionExit: sessionId => {
        this.releaseManagedSession(sessionId);
        userOnExit?.(sessionId);
      },
    });
    this.authToken = options.authToken ?? crypto.randomBytes(16).toString("hex");
    fs.mkdirSync(this.sessionsRoot, { recursive: true });
  }

  get url(): string | undefined {
    return this.daemonUrl;
  }

  getWorktreeDiff(sessionId: string): SessionWorktreeDiffResult | undefined {
    return this.worktrees.diff(sessionId);
  }

  async listenTcp(port = 0, host = "127.0.0.1"): Promise<{ host: string; port: number; url: string }> {
    const server = this.ensureServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => resolve());
    });
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    this.daemonUrl = `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}`;
    this.syncSessionRuntimeUrls();
    return { host, port: actualPort, url: this.daemonUrl };
  }

  async listenUnix(socketPath: string): Promise<{ socketPath: string; url: string }> {
    const resolved = path.resolve(socketPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
    const server = this.ensureServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(resolved, () => resolve());
    });
    try {
      fs.chmodSync(resolved, 0o600);
    } catch {
      // Best-effort on filesystems that ignore POSIX socket permissions.
    }
    this.unixSocketPath = resolved;
    this.daemonUrl = `unix://${resolved}`;
    this.syncSessionRuntimeUrls();
    return { socketPath: resolved, url: this.daemonUrl };
  }

  async close(): Promise<void> {
    this.sessionTokens.clear();
    this.tokenBySession.clear();
    this.daemonUrl = undefined;
    this.peers?.close();
    const kernelsToClose = Array.from(this.sessions.values())
      .filter(s => !s.external)
      .map(s => s.kernel.close?.());
    await Promise.allSettled([
      this.mesh.close(),
      ...kernelsToClose,
      this.mcp?.close(),
    ]);
    for (const s of this.sessions.values()) {
      for (const client of s.sseClients) client.end();
      s.sseClients.clear();
      s.unsubscribe?.();
      if (!s.external) removeSessionRuntime(s.sessionDir);
    }
    this.sessions.clear();
    this.worktrees.cleanupAll();
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = undefined;
    }
    if (this.unixSocketPath) {
      const sock = this.unixSocketPath;
      this.unixSocketPath = undefined;
      try { fs.unlinkSync(sock); } catch { /* already removed */ }
    }
  }

  listSessions(): ManagedSessionSummary[] {
    return this.mesh.listSessions();
  }

  createManagedSession(params: SessionSpec): ManagedSessionSummary {
    const registration = this.createRegistration(params);
    try {
      return this.mesh.registerSession(registration);
    } catch (error) {
      this.worktrees.cleanup(registration.sessionId);
      throw error;
    }
  }

  registerExternalSession(params: ExternalSessionRegistration): ManagedSessionSummary {
    const cwd = path.resolve(params.cwd);
    const managed: ManagedSession = {
      sessionDir: params.sessionDir,
      sessionToken: params.sessionToken,
      kernel: params.kernel,
      sseClients: new Set(),
      recentEvents: [],
      external: true,
    };
    const onRegistered = () => {
      this.trackManagedSession(params.sessionId, params.sessionToken, managed);
      if (this.daemonUrl) {
        updateSessionRuntime(params.sessionDir, {
          sessionId: params.sessionId,
          daemon: { url: this.daemonUrl, token: params.sessionToken },
        });
      }
    };
    return this.mesh.registerSession(
      {
        sessionId: params.sessionId,
        sessionDir: params.sessionDir,
        cwd,
        name: params.name,
        sandboxMode: params.sandboxMode ?? this.defaultSandboxMode,
        blindGroup: params.blindGroup,
        role: params.role,
        fresh: params.fresh,
        kernel: params.kernel,
        external: true,
        onWake: params.onWake,
        onRegistered,
      },
      { replaceExternal: params.replaceExternal ?? true },
    );
  }

  private trackManagedSession(sessionId: string, sessionToken: string, managed: ManagedSession): void {
    const prevToken = this.tokenBySession.get(sessionId);
    if (prevToken) this.sessionTokens.delete(prevToken);
    managed.unsubscribe = managed.kernel.subscribe?.((ev) => {
      managed.recentEvents.push(ev);
      if (managed.recentEvents.length > 200) managed.recentEvents.shift();

      const payload = `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
      for (const res of managed.sseClients) {
        res.write(payload);
      }
    });
    this.sessions.set(sessionId, managed);
    this.sessionTokens.set(sessionToken, sessionId);
    this.tokenBySession.set(sessionId, sessionToken);
  }

  private releaseManagedSession(sessionId: string): void {
    const token = this.tokenBySession.get(sessionId);
    if (token) {
      this.sessionTokens.delete(token);
      this.tokenBySession.delete(sessionId);
    }
    this.worktrees.cleanup(sessionId);
    const managed = this.sessions.get(sessionId);
    if (!managed) return;
    for (const client of managed.sseClients) client.end();
    managed.sseClients.clear();
    managed.unsubscribe?.();
    managed.unsubscribe = undefined;
    if (!managed.external) removeSessionRuntime(managed.sessionDir);
    this.sessions.delete(sessionId);
  }

  private createRegistration(params: SessionSpec): SessionRegistration {
    const requestedCwd = path.resolve(params.cwd);
    const sessionId = `fl_${crypto.randomBytes(6).toString("hex")}`;
    const sessionDir = path.join(this.sessionsRoot, sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });

    let worktree: WorktreeHandle | undefined;
    if (params.worktree) {
      worktree = this.worktrees.create(requestedCwd, sessionId);
    }
    const cwd = worktree ? worktree.cwd : requestedCwd;
    const sessionToken = crypto.randomBytes(16).toString("hex");
    const sandboxMode = params.sandboxMode ?? this.defaultSandboxMode;
    const runtimeState: Partial<SessionRuntimeState> = {
      sessionId,
      ...(this.daemonUrl ? { daemon: { url: this.daemonUrl, token: sessionToken } } : {}),
    };
    try {
      updateSessionRuntime(sessionDir, runtimeState);
      const kernel = this.factory.createSession({
        sessionToken,
        sessionEnv: {},
        runtimeState,
        sessionId,
        cwd,
        sessionDir,
        model: params.model,
        providerId: params.providerId,
        sandboxMode,
        parentSessionId: params.parentSessionId,
        blindGroup: params.blindGroup,
        role: params.role,
        worktreePath: worktree?.worktreePath,
        fresh: params.fresh,
      });

      const managed: ManagedSession = {
        sessionDir,
        sessionToken,
        kernel,
        sseClients: new Set(),
        recentEvents: [],
      };

      const onRegistered = () => {
        this.trackManagedSession(sessionId, sessionToken, managed);
      };
      return {
        sessionId,
        cwd,
        sessionDir,
        name: params.name,
        sandboxMode,
        blindGroup: params.blindGroup,
        role: params.role,
        worktreePath: worktree?.worktreePath,
        fresh: params.fresh,
        kernel,
        onRegistered,
      };
    } catch (error) {
      this.worktrees.cleanup(sessionId);
      removeSessionRuntime(sessionDir);
      throw error;
    }
  }

  private syncSessionRuntimeUrls(): void {
    if (!this.daemonUrl) return;
    for (const [sessionId, managed] of this.sessions) {
      updateSessionRuntime(managed.sessionDir, {
        sessionId,
        daemon: { url: this.daemonUrl, token: managed.sessionToken },
      });
    }
  }

  private assertCanRevealBlindGroup(authSessionId: string | undefined, groupId: string): void {
    if (!authSessionId) return;
    const members = this.mesh.getBlindGroupMembers(groupId);
    const caller = this.mesh.listSessions().find(s => s.sessionId === authSessionId);
    if (!caller) throw new Error("Unauthorized session");
    if (caller.blindGroup === groupId) {
      throw new Error(`Blind group "${groupId}" member cannot reveal its own group`);
    }
    if (caller.parentId) {
      throw new Error("Only a coordinator or admin token may reveal a blind group");
    }
    for (const member of members) {
      if (member.parentId !== authSessionId) {
        throw new Error(`Cannot reveal blind group "${groupId}": contains session outside coordinator tree`);
      }
    }
  }

  private ensureServer(): http.Server {
    if (this.server) return this.server;
    this.server = http.createServer((req, res) => {
      void this.routeRequest(req, res);
    });
    return this.server;
  }

  private async routeRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    const authHeader = req.headers.authorization;
    const tokenParam = url.searchParams.get("token");
    const admin = authHeader === `Bearer ${this.authToken}` || tokenParam === this.authToken;
    const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
    const authSessionId = admin ? undefined : this.sessionTokens.get(bearer ?? tokenParam ?? "");
    if (pathname === "/health" && !authSessionId) {
      return sendJson(res, 200, { ok: true, sessions: this.sessions.size });
    }
    if (!admin && !authSessionId) {
      return sendJson(res, 401, { error: "Unauthorized" });
    }

    if (authSessionId && !(method === "POST" && pathname === "/rpc")) {
      return sendJson(res, 403, { error: "Session token requires a mesh RPC" });
    }

    if (method === "GET" && pathname === "/sessions") {
      return sendJson(res, 200, { sessions: this.listSessions() });
    }

    if (method === "POST" && pathname === "/sessions") {
      try {
        return sendJson(res, 201, this.createManagedSession(sessionSpec(await readJsonBody(req))));
      } catch (error) {
        return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }

    const match = pathname.match(/^\/sessions\/([^/]+)\/(prompt|steer|abort|events)$/);
    if (match) {
      const [, sessionId, action] = match;
      const managed = this.sessions.get(sessionId!);
      if (!managed) return sendJson(res, 404, { error: `Session not found: ${sessionId}` });

      if (action === "events" && method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        for (const ev of managed.recentEvents) {
          res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        }
        managed.sseClients.add(res);
        req.on("close", () => managed.sseClients.delete(res));
        return;
      }

      if (action === "steer" && method === "POST") {
        try {
          const body = await readJsonBody(req);
          const input = parseDaemonPromptBody(body, "message", managed.kernel.cwd ?? process.cwd());
          managed.kernel.steer?.(input);
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (action === "abort" && method === "POST") {
        managed.kernel.abort();
        return sendJson(res, 200, { ok: true });
      }

      if (action === "prompt" && method === "POST") {
        let promptInput: UserPromptInput;
        try {
          const body = await readJsonBody(req);
          promptInput = parseDaemonPromptBody(body, "prompt", managed.kernel.cwd ?? process.cwd());
          if ((typeof promptInput === "string" && !promptInput.trim()) || (Array.isArray(promptInput) && promptInput.length === 0)) {
            return sendJson(res, 400, { error: "prompt or images is required" });
          }
        } catch (err) {
          return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        try {
          const result = await this.mesh.runTurn(sessionId!, promptInput);
          return sendJson(res, 200, result);
        } catch (err) {
          return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
      }
    }

    if (method === "POST" && pathname === "/rpc") {
      const rpc = await readJsonBody(req);
      const id = rpc.id ?? null;
      const rpcMethod = String(rpc.method ?? "");
      const params = (rpc.params as Record<string, unknown> | undefined) ?? {};
      const isolateTrees = Boolean(authSessionId && this.isolateSessionTrees);
      if (rpcMethod === "sessions.list") {
        return sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: { sessions: this.mesh.listSessions({ viewerSessionId: authSessionId, isolateTrees }) },
        });
      }
      if (authSessionId && !SCOPED_RPC_METHODS.has(rpcMethod)) {
        return sendJson(res, 403, { error: "Session token requires a mesh RPC" });
      }
      const actor = (field: string) => {
        if (authSessionId && params[field] !== undefined && params[field] !== authSessionId) {
          throw new Error("Cannot act as another session");
        }
        return authSessionId ?? optionalText(params[field], field);
      };
      try {
        let result: unknown;
        switch (rpcMethod) {
          case "peers.list":
          case "peers.ask":
          case "peers.watch":
          case "peers.tell": {
            const session = actor("sessionId");
            if (!this.peers) throw new Error("Peer exchange is unavailable");
            if (rpcMethod === "peers.list") {
              const ctxChat = session ? this.peerContext?.(session)?.chatId : undefined;
              const reqChat = optionalText(params.chatId, "chatId");
              result = await this.peers.listPeersAsync(ctxChat ?? reqChat);
              break;
            }
            const sessionId = requiredText(session, "sessionId");
            const controller = new AbortController();
            const abort = () => controller.abort();
            res.once("close", abort);
            try {
              const waitFor = params.waitFor;
              if (waitFor !== undefined && waitFor !== "all" && waitFor !== "any") throw new Error("Invalid waitFor");
              const waitMs = parseWaitMs(params.waitMs);
              const hostCtx = this.peerContext?.(sessionId);
              const reqChat = optionalText(params.chatId, "chatId");
              const chatId = hostCtx?.chatId ?? reqChat;
              const context = { ...hostCtx, ...(chatId ? { chatId } : {}), sessionId, signal: controller.signal };
              const exchangeId = optionalText(params.exchangeId, "exchangeId");
              if (rpcMethod === "peers.watch") {
                result = await this.peers.watchPeer({ ...context, exchangeId: requiredText(exchangeId, "exchangeId"), waitFor, waitMs });
              } else {
                const peers = params.peers === undefined
                  ? undefined
                  : Array.isArray(params.peers)
                    ? params.peers.map(p => requiredText(p, "peer"))
                    : requiredText(params.peers, "peers");
                const targets = { ...context, ...(peers !== undefined ? { peers } : {}), exchangeId };
                result = rpcMethod === "peers.tell" ? await this.peers.tellPeer({ ...targets, message: requiredText(params.message, "message") })
                  : await this.peers.askPeer({ ...targets, question: requiredText(params.question, "question"), waitFor, waitMs });
              }
            } finally { res.off("close", abort); }
            break;
          }
          case "mcp.servers":
          case "mcp.tools":
          case "mcp.call":
          case "mcp.resources":
          case "mcp.read": {
            if (!this.mcp) throw new Error("MCP bridge is unavailable");
            const controller = new AbortController();
            const abort = () => controller.abort();
            res.once("close", abort);
            try {
              result = await handleMcpRpc(this.mcp, rpcMethod, params, controller.signal);
            } finally {
              res.off("close", abort);
            }
            break;
          }
          case "sessions.create":
            result = this.createManagedSession(sessionSpec(params));
            break;
          case "sessions.peek":
            result = this.mesh.peekSession(requiredText(params.sessionRef, "sessionRef"), {
              turns: optionalNumber(params.turns, "turns"),
              viewerSessionId: actor("viewerSessionId"),
              isolateTrees,
            });
            break;
          case "sessions.ask":
            result = await this.mesh.askSession({
              fromSessionId: requiredText(actor("fromSessionId"), "fromSessionId"),
              to: requiredText(params.to, "to"), question: requiredText(params.question, "question"),
              urgent: optionalBoolean(params.urgent, "urgent"), waitMs: optionalNumber(params.waitMs, "waitMs"),
              isolateTrees,
            });
            break;
          case "sessions.steer":
            result = this.mesh.steerSession({
              fromSessionId: actor("fromSessionId"),
              to: requiredText(params.to, "to"),
              message: requiredText(params.message, "message"),
              isolateTrees,
            });
            break;
          case "sessions.stop":
            result = await this.mesh.stopSession({
              fromSessionId: actor("fromSessionId"),
              to: requiredText(params.to, "to"),
              isolateTrees,
            });
            break;
          case "sessions.wait": {
            const controller = new AbortController();
            const abort = () => controller.abort();
            res.once("close", abort);
            try {
              result = await this.mesh.waitSession({
                viewerSessionId: actor("viewerSessionId"),
                to: requiredText(params.to, "to"),
                waitMs: parseWaitMs(params.waitMs),
                signal: controller.signal,
                isolateTrees,
              });
            } finally {
              res.off("close", abort);
            }
            break;
          }
          case "sessions.diff":
            result = this.mesh.getWorktreeDiff(requiredText(params.to ?? params.sessionRef, "to"), {
              viewerSessionId: actor("viewerSessionId"),
              isolateTrees,
            });
            break;
          case "sessions.revealGroup":
          case "session.revealGroup": {
            const groupId = requiredText(params.groupId, "groupId");
            const caller = actor("fromSessionId");
            this.assertCanRevealBlindGroup(caller, groupId);
            result = this.mesh.revealBlindGroup(groupId);
            break;
          }
          case "sessions.spawn": {
            const parentSessionId = requiredText(actor("parentSessionId"), "parentSessionId");
            const requestedSandboxMode = parseSandboxMode(params.sandboxMode);
            let requestedCwd = optionalText(params.cwd, "cwd");
            if (authSessionId) {
              const parent = this.mesh.listSessions().find((s) => s.sessionId === authSessionId);
              const parentSandboxMode = parent?.sandboxMode ?? this.defaultSandboxMode;
              if (
                requestedSandboxMode !== undefined &&
                (parentSandboxMode === undefined || SANDBOX_RANK[requestedSandboxMode] < SANDBOX_RANK[parentSandboxMode])
              ) {
                throw new Error("Scoped session token cannot weaken sandboxMode");
              }
              if (requestedCwd !== undefined && parent && parentSandboxMode !== "off") {
                requestedCwd = resolveScopedSpawnCwd(parent.cwd, requestedCwd);
              }
            }
            result = this.mesh.spawnSession({
              parentSessionId, prompt: requiredText(params.prompt, "prompt"),
              name: optionalText(params.name, "name"), cwd: requestedCwd,
              model: optionalText(params.model, "model"), providerId: optionalText(params.providerId, "providerId"),
              sandboxMode: requestedSandboxMode,
              blindGroup: optionalText(params.blindGroup, "blindGroup"),
              role: parseSessionRole(params.role),
              worktree: optionalBoolean(params.worktree, "worktree"),
              fresh: optionalBoolean(params.fresh, "fresh"),
              reportBack: optionalBoolean(params.reportBack, "reportBack"),
            });
            break;
          }
          default:
            return sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown RPC method: ${rpcMethod}` } });
        }
        return sendJson(res, 200, { jsonrpc: "2.0", id, result });
      } catch (error) {
        return sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32602, message: error instanceof Error ? error.message : String(error) } });
      }
    }

    return sendJson(res, 404, { error: "Not found" });
  }
}

