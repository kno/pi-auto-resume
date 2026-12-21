/**
 * Pure rate-limit helpers for the auto-resume extension: backoff schedules,
 * Retry-After parsing, countdown formatting and the wait controller.
 *
 * No dependency on Pi: everything time-related is injectable so it can be
 * tested without real waiting.
 */

export type BackoffMode = "exponential" | "fibonacci";

export interface DelayConfig {
  /** Defaults to "exponential" when missing or unknown. */
  backoff?: BackoffMode;
  baseDelayMs: number;
  maxDelayMs: number;
}

/** F(1)=1, F(2)=1, F(3)=2, F(4)=3, F(5)=5, ... (1-based). */
export function fibonacci(n: number): number {
  let a = 1;
  let b = 1;
  for (let i = 3; i <= n; i++) {
    [a, b] = [b, a + b];
  }
  return n <= 2 ? 1 : b;
}

/** Delay for the given 1-based attempt, capped by `maxDelayMs`. */
export function computeDelay(attempt: number, config: DelayConfig): number {
  const factor =
    config.backoff === "fibonacci" ? fibonacci(attempt) : Math.pow(2, attempt - 1);
  return Math.min(config.baseDelayMs * factor, config.maxDelayMs);
}

/**
 * Parse a Retry-After header value (delta-seconds or HTTP-date) into
 * milliseconds from `nowMs`. Returns null when missing or unparsable.
 */
export function parseRetryAfter(value: string | undefined | null, nowMs: number): number | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (text === "") return null;

  if (/^\d+(\.\d+)?$/.test(text)) {
    return Math.round(parseFloat(text) * 1000);
  }

  // Negative or otherwise numeric-only values are invalid (Date.parse would misread them as years).
  if (/^[-+]?\d+(\.\d+)?$/.test(text)) return null;

  const date = Date.parse(text);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - nowMs);
}

/** Wait the longer of what the provider asked and what the backoff computed. */
export function resolveDelay(retryAfterMs: number | null, computedMs: number): number {
  return retryAfterMs === null ? computedMs : Math.max(retryAfterMs, computedMs);
}

/** "42s", "1m 42s", "1h 5m". Rounds up so the countdown never shows 0s early. */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** Local wall-clock time as HH:MM:SS. */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export interface StatusInfo {
  attempt: number;
  maxRetries: number;
  remainingMs: number;
  resumeAtMs: number;
}

export function formatStatus(info: StatusInfo): string {
  return (
    `⏳ rate limit · retry ${info.attempt}/${info.maxRetries} ` +
    `in ${formatRemaining(info.remainingMs)} · resumes at ${formatClock(info.resumeAtMs)}`
  );
}

export type WaitOutcome = "elapsed" | "retry-now" | "cancel" | "aborted";

export interface RateLimitWaitOptions {
  delayMs: number;
  /** 1-based retry number, only used for the status text. */
  attempt: number;
  maxRetries: number;
  /** Called with the status line, and with `undefined` when the wait ends. */
  setStatus: (text: string | undefined) => void;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  /** Ends the wait with "aborted" when it fires (e.g. Esc / agent abort). */
  signal?: AbortSignal;
  /** Status refresh interval (default 1000ms). */
  tickMs?: number;
}

export interface RateLimitWait {
  /** Resolves once, with the reason the wait ended. */
  result: Promise<WaitOutcome>;
  /** Ends the wait early; the first outcome wins, later calls are no-ops. */
  end: (outcome: Exclude<WaitOutcome, "elapsed">) => void;
  resumeAtMs: number;
  remainingMs: () => number;
  readonly active: boolean;
}

export function startRateLimitWait(options: RateLimitWaitOptions): RateLimitWait {
  const now = options.now ?? (() => Date.now());
  const schedule = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = options.clearTimeout ?? ((h) => clearTimeout(h as never));
  const tickMs = options.tickMs ?? 1000;
  const resumeAtMs = now() + options.delayMs;

  let active = true;
  let timer: unknown;
  let resolve!: (outcome: WaitOutcome) => void;
  const result = new Promise<WaitOutcome>((r) => {
    resolve = r;
  });

  const remainingMs = () => Math.max(0, resumeAtMs - now());

  const onAbort = () => finish("aborted");

  function finish(outcome: WaitOutcome) {
    if (!active) return;
    active = false;
    if (timer !== undefined) cancelTimer(timer);
    timer = undefined;
    options.signal?.removeEventListener("abort", onAbort);
    options.setStatus(undefined);
    resolve(outcome);
  }

  function tick() {
    timer = undefined;
    const remaining = remainingMs();
    if (remaining <= 0) {
      finish("elapsed");
      return;
    }
    options.setStatus(
      formatStatus({
        attempt: options.attempt,
        maxRetries: options.maxRetries,
        remainingMs: remaining,
        resumeAtMs,
      }),
    );
    timer = schedule(tick, Math.min(tickMs, remaining));
  }

  if (options.signal?.aborted) {
    finish("aborted");
  } else {
    options.signal?.addEventListener("abort", onAbort, { once: true });
    tick();
  }

  return {
    result,
    end: (outcome) => finish(outcome),
    resumeAtMs,
    remainingMs,
    get active() {
      return active;
    },
  };
}
