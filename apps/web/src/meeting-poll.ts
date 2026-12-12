import {
  api,
  ApiError,
  meetingPath,
  messageOf,
  type Config,
  type MeetingState,
} from "./api";
import { scheduledMeetingPending } from "./scheduled-status";

type PollEnvironment = {
  visibility: Pick<
    Document,
    "visibilityState" | "addEventListener" | "removeEventListener"
  >;
  connection: Pick<Window, "addEventListener" | "removeEventListener">;
};

export function observeMeetingPoll(
  code: string,
  config: Config,
  callbacks: {
    state: (state: MeetingState) => void;
    needsJoin: () => void;
    error: (message: string) => void;
    available: () => void;
  },
  environment: PollEnvironment = { visibility: document, connection: window },
) {
  let controller: AbortController | undefined;
  let stopped = false;
  let timeout: ReturnType<typeof setTimeout>;
  async function poll() {
    if (stopped) return;
    clearTimeout(timeout);
    controller?.abort();
    const request = new AbortController();
    controller = request;
    let nextPollMs = 2000;
    try {
      const data = await api<MeetingState>(
        meetingPath(code, "/state"),
        undefined,
        undefined,
        request.signal,
      );
      if (request.signal.aborted) return;
      callbacks.available();
      callbacks.state(data);
      callbacks.error("");
    } catch (error) {
      if (request.signal.aborted) return;
      if (
        error instanceof ApiError &&
        (error.status === 401 || error.status === 403)
      ) {
        callbacks.available();
        callbacks.needsJoin();
      } else {
        const pending = await scheduledMeetingPending(
          config,
          code,
          error instanceof ApiError ? error.status : 0,
          request.signal,
        );
        if (request.signal.aborted) return;
        callbacks.error(pending ? "Meeting has not started" : messageOf(error));
        if (pending) nextPollMs = 10000;
      }
    }
    if (!request.signal.aborted) timeout = setTimeout(poll, nextPollMs);
  }
  function online() {
    void poll();
  }
  function visible() {
    if (environment.visibility.visibilityState === "visible") void poll();
  }
  environment.visibility.addEventListener("visibilitychange", visible);
  environment.connection.addEventListener("online", online);
  void poll();
  return () => {
    stopped = true;
    controller?.abort();
    clearTimeout(timeout);
    environment.visibility.removeEventListener("visibilitychange", visible);
    environment.connection.removeEventListener("online", online);
  };
}
