import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import type { MessageContentPart, UserPromptInput } from "../../core/types.js";
import { buildUserPromptInput } from "../multimodal/index.js";
import type { SandboxMode } from "../sandbox-guard/sandbox.js";
import type { SessionRole, SessionSpec } from "../session-mesh/index.js";

export const SANDBOX_RANK: Record<SandboxMode, number> = {
  off: 0,
  "workspace-write": 1,
  "read-only": 2,
};

export function parseSandboxMode(value: unknown): SandboxMode | undefined {
  if (value === undefined || value === "off" || value === "workspace-write" || value === "read-only") return value;
  throw new Error("Invalid sandboxMode");
}

export function parseSessionRole(value: unknown): SessionRole | undefined {
  if (value === undefined || value === "explorer" || value === "worker" || value === "verifier") return value;
  throw new Error("Invalid role (expected explorer, worker, or verifier)");
}

export function resolveScopedSpawnCwd(parentCwd: string, requestedCwd: string): string {
  let realParentCwd: string;
  let realCwd: string;
  let isDirectory = false;
  try {
    realParentCwd = fs.realpathSync(parentCwd);
    realCwd = fs.realpathSync(path.resolve(parentCwd, requestedCwd));
    isDirectory = fs.statSync(realCwd).isDirectory();
  } catch {
    throw new Error("Spawn cwd must be an existing directory");
  }
  if (!isDirectory) {
    throw new Error("Spawn cwd must be an existing directory");
  }
  const rel = path.relative(realParentCwd, realCwd);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error("Sandboxed session cannot spawn outside its cwd");
  }
  return realCwd;
}

export function sessionSpec(params: Record<string, unknown>): SessionSpec {
  return {
    cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
    name: typeof params.name === "string" ? params.name : undefined,
    model: typeof params.model === "string" ? params.model : undefined,
    providerId: typeof params.providerId === "string" ? params.providerId : undefined,
    sandboxMode: parseSandboxMode(params.sandboxMode),
    parentSessionId: typeof params.parentSessionId === "string" ? params.parentSessionId : undefined,
    blindGroup: typeof params.blindGroup === "string" ? params.blindGroup : undefined,
    role: parseSessionRole(params.role),
    worktree: optionalBoolean(params.worktree, "worktree"),
    fresh: optionalBoolean(params.fresh, "fresh"),
  };
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
  return value;
}

export function optionalText(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requiredText(value, field);
}

export function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Invalid ${field}`);
  return value;
}

export function parseWaitMs(value: unknown): number | undefined {
  const n = optionalNumber(value, "waitMs");
  if (n !== undefined && (!Number.isSafeInteger(n) || n < 0 || n > 2147483647)) throw new Error("Invalid waitMs");
  return n;
}

export function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || typeof value === "boolean") return value;
  throw new Error(`Invalid ${field}`);
}

export function parseDaemonPromptBody(body: Record<string, unknown>, field: "prompt" | "message", cwd: string): UserPromptInput {
  const raw = body[field] ?? (field === "message" ? body.prompt : undefined);
  const images = Array.isArray(body.images) ? body.images.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : undefined;
  if (Array.isArray(raw)) {
    const parts = raw as MessageContentPart[];
    if (!images?.length) return parts;
    const extra = buildUserPromptInput(undefined, images, { cwd });
    return Array.isArray(extra) ? [...parts, ...extra] : parts;
  }
  return buildUserPromptInput(typeof raw === "string" ? raw : undefined, images, { cwd });
}
