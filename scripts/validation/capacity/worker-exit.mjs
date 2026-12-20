// Drain stderr continuously while retaining at most 8 KiB in memory. Only
// fixed categories and process status leave this helper.
export function workerExitDiagnostics() {
  const limit = 4096;
  let first = Buffer.alloc(0),
    tail = Buffer.alloc(0);
  return {
    drain(chunk) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (first.length < limit)
        first = Buffer.concat([first, data.subarray(0, limit - first.length)]);
      tail =
        data.length >= limit
          ? Buffer.from(data.subarray(data.length - limit))
          : Buffer.concat([
              tail.subarray(Math.max(0, tail.length + data.length - limit)),
              data,
            ]);
    },
    describe(code, signal) {
      const text = first.toString("utf8") + "\n" + tail.toString("utf8");
      let classification = "unknown";
      if (
        /fatal error: concurrent map (?:writes|read and map write|iteration and map write)/.test(
          text,
        )
      )
        classification = "go-concurrent-map";
      else if (
        /(?:out of memory|cannot allocate memory|failed to create new OS thread|too many open files|resource temporarily unavailable)/i.test(
          text,
        )
      )
        classification = "resource-exhaustion";
      else if (/panic: runtime error: index out of range/.test(text))
        classification = "go-panic-index";
      else if (
        /panic: runtime error: invalid memory address or nil pointer dereference/.test(
          text,
        )
      )
        classification = "go-panic-nil-pointer";
      else if (/panic:/.test(text)) classification = "go-panic";
      else if (/fatal error:/.test(text)) classification = "go-fatal";
      else if (signal === "SIGKILL") classification = "killed-unknown-cause";
      return {
        code: Number.isSafeInteger(code) ? code : null,
        signal: [
          "SIGKILL",
          "SIGTERM",
          "SIGINT",
          "SIGABRT",
          "SIGSEGV",
          "SIGBUS",
          "SIGILL",
          "SIGPIPE",
          "SIGQUIT",
        ].includes(signal)
          ? signal
          : null,
        classification,
      };
    },
  };
}
