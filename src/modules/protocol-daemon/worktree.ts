import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionWorktreeDiffResult } from "../session-mesh/index.js";

const GIT_TIMEOUT_MS = 30_000;
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_GIT_BUFFER = 16 * 1024 * 1024;

export interface WorktreeHandle {
  sessionId: string;
  repoRoot: string;
  tmpParent: string;
  worktreePath: string;
  cwd: string;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_GIT_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function readUntrackedDiff(worktreePath: string, relPath: string): string {
  const fullPath = path.join(worktreePath, relPath);
  const res = spawnSync("git", ["diff", "--no-index", "--", "/dev/null", fullPath], {
    cwd: worktreePath,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_GIT_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0 && res.status !== 1) return "";
  return res.stdout ?? "";
}

/**
 * Manages detached git worktrees created in temporary directories for isolated
 * worker sessions. Diffs are read-only (never mutating the git index).
 */
export class WorktreeManager {
  private readonly handles = new Map<string, WorktreeHandle>();

  create(sourceCwd: string, sessionId: string): WorktreeHandle {
    const resolvedCwd = fs.realpathSync(path.resolve(sourceCwd));
    let repoRoot: string;
    try {
      repoRoot = fs.realpathSync(runGit(resolvedCwd, ["rev-parse", "--show-toplevel"]).trim());
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Worktree mode requires a git repository (${resolvedCwd}): ${reason}`);
    }
    const relSubdir = path.relative(repoRoot, resolvedCwd);
    const tmpParent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ol-wt-")));
    try {
      fs.chmodSync(tmpParent, 0o700);
    } catch {
      // Best effort on filesystems ignoring POSIX chmod.
    }
    const worktreePath = path.join(tmpParent, "wt");
    try {
      runGit(repoRoot, ["worktree", "add", "--detach", worktreePath, "HEAD"]);
    } catch (error) {
      try { fs.rmSync(tmpParent, { recursive: true, force: true }); } catch { /* ignore */ }
      throw error;
    }
    const candidateCwd = relSubdir && !relSubdir.startsWith("..") ? path.join(worktreePath, relSubdir) : worktreePath;
    const cwd = fs.existsSync(candidateCwd) ? candidateCwd : worktreePath;
    const handle: WorktreeHandle = { sessionId, repoRoot, tmpParent, worktreePath, cwd };
    this.handles.set(sessionId, handle);
    return handle;
  }

  get(sessionId: string): WorktreeHandle | undefined {
    return this.handles.get(sessionId);
  }

  diff(sessionId: string): SessionWorktreeDiffResult | undefined {
    const handle = this.handles.get(sessionId);
    if (!handle || !fs.existsSync(handle.worktreePath)) return undefined;
    const parts: string[] = [];
    const tracked = runGit(handle.worktreePath, ["diff", "HEAD"]);
    if (tracked) parts.push(tracked);

    const untrackedRaw = runGit(handle.worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"]);
    const untracked = untrackedRaw.split("\0").filter(Boolean);
    let totalBytes = Buffer.byteLength(parts.join(""), "utf8");
    let truncated = false;

    for (const rel of untracked) {
      if (totalBytes >= MAX_DIFF_BYTES) {
        truncated = true;
        break;
      }
      const patch = readUntrackedDiff(handle.worktreePath, rel);
      if (!patch) continue;
      parts.push(patch);
      totalBytes += Buffer.byteLength(patch, "utf8");
    }

    let combined = parts.join("");
    if (Buffer.byteLength(combined, "utf8") > MAX_DIFF_BYTES) {
      truncated = true;
      combined = Buffer.from(combined, "utf8").subarray(0, MAX_DIFF_BYTES).toString("utf8");
      const lastNewline = combined.lastIndexOf("\n");
      if (lastNewline > 0) combined = combined.slice(0, lastNewline);
      combined += "\n... [diff truncated]\n";
    }

    return {
      sessionId,
      worktreePath: handle.worktreePath,
      diff: combined,
      truncated,
    };
  }

  cleanup(sessionId: string): void {
    const handle = this.handles.get(sessionId);
    if (!handle) return;
    this.handles.delete(sessionId);
    try {
      runGit(handle.repoRoot, ["worktree", "remove", "--force", handle.worktreePath]);
    } catch {
      try { runGit(handle.repoRoot, ["worktree", "prune"]); } catch { /* ignore */ }
    }
    try {
      fs.rmSync(handle.tmpParent, { recursive: true, force: true });
    } catch {
      // Ignore already-deleted temp directory.
    }
  }

  cleanupAll(): void {
    for (const sessionId of [...this.handles.keys()]) {
      this.cleanup(sessionId);
    }
  }
}
