// Retry an outbound call with exponential backoff and a time limit on each attempt. The backoff
// sleep is injected so tests run instantly; the attempt limit uses a real timer.

export type RetryOptions = {
  attempts: number; // total tries, including the first
  baseDelayMs: number; // delay before the 2nd try; doubles each time
  maxDelayMs: number;
  /** Longest one attempt may take, in ms, before it is abandoned and counted as a failure.
   *  Default 10000. */
  attemptTimeoutMs?: number;
  sleep: (ms: number) => Promise<void>;
  // Return false for errors that will never succeed on retry (a 400, a validation error).
  isRetryable?: (err: unknown) => boolean;
};

export const DEFAULT_ATTEMPT_TIMEOUT_MS = 10_000;
const MAX_TIMER_MS = 2 ** 31 - 1; // a longer setTimeout fires after 1 ms instead

/** The attempt limit to use. Throws on a value a timer can't honour. */
export function attemptTimeout(opts: Pick<RetryOptions, "attemptTimeoutMs">): number {
  const ms = opts.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  if (!Number.isInteger(ms) || ms <= 0 || ms > MAX_TIMER_MS) {
    throw new Error(`attemptTimeoutMs must be an integer from 1 to ${MAX_TIMER_MS}, got ${String(ms)}`);
  }
  return ms;
}

export class AttemptTimeout extends Error {
  constructor(ms: number) {
    super(`timed out after ${ms} ms`);
    this.name = "AttemptTimeout";
  }
}

export const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class RetriesExhausted extends Error {
  readonly attempts: number;
  readonly lastError: unknown;
  constructor(attempts: number, lastError: unknown) {
    super(`gave up after ${attempts} attempt(s): ${errorMessage(lastError)}`);
    this.name = "RetriesExhausted";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function backoffDelays(opts: Pick<RetryOptions, "attempts" | "baseDelayMs" | "maxDelayMs">): number[] {
  const delays: number[] = [];
  for (let i = 0; i < opts.attempts - 1; i++) delays.push(Math.min(opts.baseDelayMs * 2 ** i, opts.maxDelayMs));
  return delays;
}

/** Calls fn until it succeeds or the attempts run out. Each attempt gets its own signal, aborted
 *  when that attempt times out. */
export async function withRetry<T>(fn: (signal: AbortSignal) => Promise<T>, opts: RetryOptions): Promise<T> {
  const timeoutMs = attemptTimeout(opts);
  const delays = backoffDelays(opts);
  let lastError: unknown;
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    try {
      return await withTimeout(fn, timeoutMs);
    } catch (err) {
      lastError = err;
      if (opts.isRetryable && !opts.isRetryable(err)) throw new RetriesExhausted(attempt, err);
      if (attempt < opts.attempts) await opts.sleep(delays[attempt - 1]);
    }
  }
  throw new RetriesExhausted(opts.attempts, lastError);
}

// Settles by the limit even if fn ignores the signal. Such a call is abandoned, not stopped: it
// may still take effect on the other side, and its late result or error is dropped.
async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new AttemptTimeout(ms);
      reject(err); // before abort(), so the timeout is what gets reported, not the client's abort error
      controller.abort(err);
    }, ms);
  });
  try {
    return await Promise.race([fn(controller.signal), limit]);
  } finally {
    clearTimeout(timer);
  }
}
