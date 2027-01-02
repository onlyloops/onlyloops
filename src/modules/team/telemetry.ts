import fs from "node:fs";
import path from "node:path";
import type { TeamTelemetryEvent } from "./types.js";

export const TEAM_EVENTS_FILENAME = "team-events.jsonl";
const MAX_FIELD_CHARS = 4_096;

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "Bearer [redacted]"],
  [/\b(sk-[A-Za-z0-9_-]{12,})\b/g, "[redacted-key]"],
  [/\b(token|api[_-]?key|secret|password)\s*[:=]\s*["']?[^\s"',;]{8,}["']?/gi, "$1=[redacted]"],
];

export function redactTelemetryText(input: string): string {
  let out = input.length > MAX_FIELD_CHARS ? `${input.slice(0, MAX_FIELD_CHARS - 14)}...[truncated]` : input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function resolveTeamTelemetryPath(
  sessionDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const dir = sessionDir?.trim() || env.ONLYLOOPS_SESSION?.trim();
  if (!dir) return undefined;
  return path.join(dir, TEAM_EVENTS_FILENAME);
}

function sanitizeEvent(event: TeamTelemetryEvent): TeamTelemetryEvent {
  const clean: TeamTelemetryEvent = {
    ...event,
    ts: event.ts || new Date().toISOString(),
  };
  if (clean.detail !== undefined) clean.detail = redactTelemetryText(clean.detail);
  if (clean.reproCmd !== undefined) clean.reproCmd = redactTelemetryText(clean.reproCmd);
  return clean;
}

export function appendTeamTelemetryEvent(
  filePath: string | undefined,
  event: Omit<TeamTelemetryEvent, "ts"> & { ts?: string },
): void {
  if (!filePath) return;
  const record = sanitizeEvent({
    ...event,
    ts: event.ts ?? new Date().toISOString(),
  });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function readTeamTelemetryEvents(filePath: string | undefined): TeamTelemetryEvent[] {
  if (!filePath) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const events: TeamTelemetryEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as TeamTelemetryEvent;
      if (parsed && typeof parsed === "object" && typeof parsed.event === "string") {
        events.push(parsed);
      }
    } catch {
      // Ignore partial/malformed trailing line.
    }
  }
  return events;
}
