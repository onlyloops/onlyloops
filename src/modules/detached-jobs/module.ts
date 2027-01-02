import type { OnlyLoopsModule } from "../../core/types.js";

export const DEFAULT_BASH_FOREGROUND_MS = 120_000;

/** Per-session policy. Idle sessions never make a model request just to report an exit. */
export function createDetachedJobsModule(
  foregroundMs = DEFAULT_BASH_FOREGROUND_MS,
  closeTimeoutMs = 5_000,
): OnlyLoopsModule {
  const shutdown = new AbortController();
  const pending = new Set<Promise<void>>();
  const notices: string[] = [];
  const boundedForegroundMs =
    Number.isFinite(foregroundMs) && foregroundMs >= 0
      ? Math.trunc(foregroundMs)
      : DEFAULT_BASH_FOREGROUND_MS;
  const boundedCloseMs = Number.isFinite(closeTimeoutMs) && closeTimeoutMs >= 0 ? closeTimeoutMs : 5_000;
  return {
    name: "detached-jobs",
    async onSessionClose() {
      shutdown.abort();
      if (!pending.size || boundedCloseMs === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, boundedCloseMs); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    beforeBash(req) {
      return {
        request: {
          signal: req.signal ? AbortSignal.any([req.signal, shutdown.signal]) : shutdown.signal,
          foregroundMs: boundedForegroundMs,
          trackAutoJob(finished) {
            if (shutdown.signal.aborted || pending.size >= 128) return false;
            pending.add(finished);
            void finished.then(() => pending.delete(finished));
            return true;
          },
          onJobExit(id, code, signal, timedOut, aborted) {
            const result = timedOut ? "timed out" : aborted ? "cancelled" : signal ?? `exit ${code}`;
            if (notices.length >= 32) notices.shift();
            notices.push(`[job ${id} finished: ${result}]`);
          },
        },
      };
    },
    afterTurn({ response }) {
      if (response.toolCalls.length && notices.length) return { statusNote: notices.splice(0).join("\n") };
    },
  };
}
