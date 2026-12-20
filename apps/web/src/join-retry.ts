import { ApiError, ApiTransportError } from "./api";

export const JOIN_ATTEMPTS = 4;
const MAX_DELAY_MS = 5000;
const MAX_WAIT_MS = 10000;
export type JoinRetry = { delayMs: number; attempt: number; attempts: number };

export function joinRetryDelay(
  error: unknown,
  retries: number,
  random = Math.random,
): number | undefined {
  if (
    !(error instanceof ApiError) ||
    error.status !== 429 ||
    retries >= JOIN_ATTEMPTS - 1
  )
    return undefined;
  const base = 750 * 2 ** retries;
  const jitter = Math.min(1, Math.max(0, random()));
  const delay = Math.ceil(
    Math.max(base, error.retryAfterMs ?? 0) + jitter * base,
  );
  return delay <= MAX_DELAY_MS ? delay : undefined;
}

export function waitForJoinRetry(
  delayMs: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", abort, { once: true });
  });
}

// Requesting another short-lived token for an admitted participant never
// joins them twice. Limit recovery to this read-only operation.
export async function retryMediaGrant<T>(
  request: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  wait = waitForJoinRetry,
  random = Math.random,
): Promise<T> {
  for (let retry = 0; ; retry++) {
    signal.throwIfAborted();
    try {
      const result = await request(signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      if (retry >= 2) throw error;
      const transient = error instanceof ApiError
        ? [429, 502, 503, 504].includes(error.status)
        : error instanceof TypeError || error instanceof ApiTransportError;
      if (!transient) throw error;
      const base = 500 * 2 ** retry;
      const retryAfter = error instanceof ApiError ? error.retryAfterMs ?? 0 : 0;
      if (retryAfter > MAX_DELAY_MS) throw error;
      await wait(Math.max(retryAfter, Math.ceil(base * (1 + random()))), signal);
    }
  }
}

// Retry only explicit throttling. A failed network request may already have
// created a session, so uncertainty never triggers another password attempt.
export async function retryGuestJoin<T>(
  request: (signal: AbortSignal) => Promise<T>,
  {
    signal,
    onRetry,
    random = Math.random,
    wait = waitForJoinRetry,
  }: {
    signal: AbortSignal;
    onRetry: (retry: JoinRetry) => void;
    random?: () => number;
    wait?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  },
): Promise<T> {
  let waited = 0;
  for (let retries = 0; ; retries++) {
    signal.throwIfAborted();
    try {
      const result = await request(signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      const delayMs = joinRetryDelay(error, retries, random);
      if (delayMs === undefined || waited + delayMs > MAX_WAIT_MS) throw error;
      waited += delayMs;
      onRetry({ delayMs, attempt: retries + 2, attempts: JOIN_ATTEMPTS });
      await wait(delayMs, signal);
    }
  }
}
