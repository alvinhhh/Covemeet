export const READINESS_TIMEOUT_MS = 2000;
const CACHE_MS = 1000;
type Status = "ok" | "unavailable";
export type Readiness = {
  ok: boolean;
  checks: { database: Status; meetingServer: Status };
};
type Probe = (signal: AbortSignal) => Promise<void>;

// Keep ownership until the underlying work settles, even after its response
// deadline. An unresponsive dependency must not create an unbounded probe queue.
export function createReadiness(
  probes: { database: Probe; meetingServer: Probe },
  { timeoutMs = READINESS_TIMEOUT_MS, cacheMs = CACHE_MS } = {},
) {
  let current: { result: Promise<Readiness>; abort: () => void } | undefined;
  let cached: { value: Readiness; until: number } | undefined;
  let closed = false;
  const unavailable = (): Readiness => ({
    ok: false,
    checks: { database: "unavailable", meetingServer: "unavailable" },
  });
  return {
    check(): Promise<Readiness> {
      if (closed) return Promise.resolve(unavailable());
      if (current) return current.result;
      if (cached && performance.now() < cached.until)
        return Promise.resolve(cached.value);
      const controller = new AbortController();
      const checks = unavailable().checks;
      let finished = false;
      let complete!: (value: Readiness) => void;
      const result = new Promise<Readiness>((resolve) => {
        complete = resolve;
      });
      const finish = (failed = false) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        const value = {
          ok: !failed && Object.values(checks).every((s) => s === "ok"),
          checks: { ...checks },
        };
        cached = { value, until: performance.now() + cacheMs };
        complete(value);
      };
      const abort = () => {
        finish(true);
        controller.abort();
      };
      const timer = setTimeout(abort, timeoutMs);
      const running = { result, abort };
      current = running;
      void Promise.all(
        (Object.keys(probes) as (keyof typeof probes)[]).map(async (name) => {
          try {
            await probes[name](controller.signal);
            if (!controller.signal.aborted) checks[name] = "ok";
          } catch {
            // Dependency errors can contain URLs, credentials or room data.
          }
        }),
      ).finally(() => {
        finish();
        if (current === running) current = undefined;
      });
      return result;
    },
    close() {
      closed = true;
      current?.abort();
    },
  };
}
