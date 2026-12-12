// Leave five seconds before the production container's 45-second stop deadline.
export const shutdownDeadlineMs = 40_000;

export function installShutdown(app: { close(): Promise<unknown> }) {
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    // Keep this timer referenced: even a stalled close hook must end the process.
    const deadline = setTimeout(() => {
      console.error("Meeting API shutdown deadline exceeded");
      process.exit(1);
    }, shutdownDeadlineMs);
    void Promise.resolve()
      .then(() => app.close())
      .then(() => {
        clearTimeout(deadline);
        process.exit(0);
      })
      .catch((error: unknown) => {
        console.error("Meeting API shutdown failed", error);
        process.exit(1);
      });
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, shutdown);
}
