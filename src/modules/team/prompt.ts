export const TEAM_COORDINATOR_PROMPT = [
  "Team mode is ACTIVE (`onlyloops team`). Follow this anti-cascade workflow on every coding task:",
  "1. Spawn >=2 parallel blind explorers/workers: `onlyloops team spawn --role explorer|worker --blind-group <g> [--worktree] [--model <m>] <task>`.",
  "2. Wait and aggregate anonymized evidence (Candidate A/B/...) via `onlyloops team gather --blind-group <g> --wait-ms 300000` (siblings stay isolated until gather reveals them).",
  "3. Treat `env_error`/`timeout` as infra failures, never as `hypothesis_falsified`.",
  "4. REQUIRED before final answer: run fresh blind verification `onlyloops team verify --task <text>|--task-file <path> --wait-ms 300000` (sees only task + git diff + sandbox).",
  "5. If `verify` exits 2 (`veto` + `repro_cmd`), fix the reproduced defect and re-run `onlyloops team verify` until `pass`.",
  "6. Inspect or clean up via `onlyloops team status` and `onlyloops team stop <target|--blind-group <g>|--all>`.",
].join("\n");

export function buildTeamPromptFragment(enabled: boolean): string | undefined {
  return enabled ? TEAM_COORDINATOR_PROMPT : undefined;
}
