import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  fibonacci,
  computeDelay,
  parseRetryAfter,
  resolveDelay,
  formatRemaining,
  formatClock,
  formatStatus,
  startRateLimitWait,
} from "./rate-limit.ts";
import autoResume from "./auto-resume-on-token-limit.ts";

/** Deterministic clock + timer scheduler: no real waiting. */
function fakeClock(start = 1_000_000) {
  let t = start;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => t,
    setTimeout: (fn: () => void, ms: number) => {
      const id = ++seq;
      timers.set(id, { at: t + ms, fn });
      return id;
    },
    clearTimeout: (id: unknown) => {
      timers.delete(id as number);
    },
    pending: () => timers.size,
    advance(ms: number) {
      const target = t + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of timers) {
          if (entry[1].at <= target && (!next || entry[1].at < next[1].at)) next = entry;
        }
        if (!next) break;
        timers.delete(next[0]);
        t = Math.max(t, next[1].at);
        next[1].fn();
      }
      t = target;
    },
  };
}

const BASE = 5000;
const MAX = 3_600_000;

describe("fibonacci", () => {
  it("returns 1,1,2,3,5,8,13,21,34,55 for n=1..10", () => {
    assert.deepEqual(
      Array.from({ length: 10 }, (_, i) => fibonacci(i + 1)),
      [1, 1, 2, 3, 5, 8, 13, 21, 34, 55],
    );
  });
});

describe("computeDelay", () => {
  it("fibonacci schedule for attempts 1-10 with base 5000", () => {
    const delays = Array.from({ length: 10 }, (_, i) =>
      computeDelay(i + 1, { backoff: "fibonacci", baseDelayMs: BASE, maxDelayMs: MAX }),
    );
    assert.deepEqual(delays, [5, 5, 10, 15, 25, 40, 65, 105, 170, 275].map((s) => s * 1000));
    assert.equal(delays.reduce((a, b) => a + b, 0), 715_000); // ≈ 12 min
  });

  it("caps fibonacci by maxDelayMs", () => {
    const delays = Array.from({ length: 10 }, (_, i) =>
      computeDelay(i + 1, { backoff: "fibonacci", baseDelayMs: BASE, maxDelayMs: 60_000 }),
    );
    assert.deepEqual(delays, [5, 5, 10, 15, 25, 40, 60, 60, 60, 60].map((s) => s * 1000));
  });

  it("keeps exponential behaviour unchanged (base * 2^(n-1), capped)", () => {
    const cfg = { backoff: "exponential" as const, baseDelayMs: 60_000, maxDelayMs: 3_600_000 };
    assert.equal(computeDelay(1, cfg), 60_000);
    assert.equal(computeDelay(2, cfg), 120_000);
    assert.equal(computeDelay(3, cfg), 240_000);
    assert.equal(computeDelay(10, cfg), 3_600_000);
  });

  it("treats a missing/unknown backoff as exponential", () => {
    assert.equal(computeDelay(3, { baseDelayMs: 1000, maxDelayMs: MAX }), 4000);
    assert.equal(
      computeDelay(3, { backoff: "nope" as never, baseDelayMs: 1000, maxDelayMs: MAX }),
      4000,
    );
  });
});

describe("parseRetryAfter", () => {
  const now = Date.parse("2026-01-01T10:00:00Z");

  it("parses delta-seconds", () => {
    assert.equal(parseRetryAfter("120", now), 120_000);
    assert.equal(parseRetryAfter(" 7 ", now), 7000);
  });

  it("parses the HTTP-date form relative to now", () => {
    assert.equal(parseRetryAfter("Thu, 01 Jan 2026 10:01:30 GMT", now), 90_000);
  });

  it("clamps a past HTTP-date to 0", () => {
    assert.equal(parseRetryAfter("Thu, 01 Jan 2026 09:00:00 GMT", now), 0);
  });

  it("returns null for unparsable / missing / negative values", () => {
    assert.equal(parseRetryAfter(undefined, now), null);
    assert.equal(parseRetryAfter("", now), null);
    assert.equal(parseRetryAfter("soon", now), null);
    assert.equal(parseRetryAfter("-5", now), null);
  });
});

describe("resolveDelay", () => {
  it("uses Retry-After when larger than the computed delay", () => {
    assert.equal(resolveDelay(120_000, 5000), 120_000);
  });
  it("uses the computed delay when Retry-After is smaller", () => {
    assert.equal(resolveDelay(1000, 25_000), 25_000);
  });
  it("uses the computed delay when Retry-After is null", () => {
    assert.equal(resolveDelay(null, 25_000), 25_000);
  });
});

describe("formatting", () => {
  it("formatRemaining", () => {
    assert.equal(formatRemaining(0), "0s");
    assert.equal(formatRemaining(1), "1s"); // rounds up
    assert.equal(formatRemaining(42_000), "42s");
    assert.equal(formatRemaining(102_000), "1m 42s");
    assert.equal(formatRemaining(120_000), "2m 0s");
    assert.equal(formatRemaining(3_900_000), "1h 5m");
    assert.equal(formatRemaining(-500), "0s");
  });

  it("formatClock renders local HH:MM:SS, zero padded", () => {
    assert.equal(formatClock(new Date(2026, 0, 1, 10, 31, 15).getTime()), "10:31:15");
    assert.equal(formatClock(new Date(2026, 0, 1, 7, 5, 9).getTime()), "07:05:09");
  });

  it("formatStatus shows attempt, remaining time and resume time", () => {
    const resumeAt = new Date(2026, 0, 1, 10, 31, 15).getTime();
    assert.equal(
      formatStatus({ attempt: 3, maxRetries: 10, remainingMs: 102_000, resumeAtMs: resumeAt }),
      "⏳ rate limit · retry 3/10 in 1m 42s · resumes at 10:31:15",
    );
  });
});

describe("startRateLimitWait", () => {
  function setup(delayMs: number, extra: Record<string, unknown> = {}) {
    const clock = fakeClock();
    const statuses: (string | undefined)[] = [];
    const wait = startRateLimitWait({
      delayMs,
      attempt: 2,
      maxRetries: 10,
      setStatus: (s) => statuses.push(s),
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      ...extra,
    });
    return { clock, statuses, wait };
  }

  it("exposes the resume time and remaining time", () => {
    const { clock, wait } = setup(5000);
    assert.equal(wait.resumeAtMs, clock.now() + 5000);
    assert.equal(wait.remainingMs(), 5000);
    clock.advance(2000);
    assert.equal(wait.remainingMs(), 3000);
  });

  it("resolves 'elapsed' after the delay, updating the status each second and clearing it", async () => {
    const { clock, statuses, wait } = setup(5000);
    // Shown immediately
    assert.match(statuses[0]!, /retry 2\/10 in 5s/);
    clock.advance(1000);
    assert.match(statuses.at(-1)!, /in 4s/);
    clock.advance(1000);
    assert.match(statuses.at(-1)!, /in 3s/);
    clock.advance(1000);
    clock.advance(1000);
    assert.match(statuses.at(-1)!, /in 1s/);
    assert.equal(wait.active, true);
    clock.advance(1000);
    assert.equal(await wait.result, "elapsed");
    assert.equal(wait.active, false);
    assert.equal(statuses.at(-1), undefined);
    // initial + 4 ticks + clear
    assert.equal(statuses.length, 6);
    assert.equal(clock.pending(), 0);
  });

  it("resolves 'retry-now' early and clears the status", async () => {
    const { clock, statuses, wait } = setup(60_000);
    clock.advance(3000);
    wait.end("retry-now");
    assert.equal(await wait.result, "retry-now");
    assert.equal(statuses.at(-1), undefined);
    assert.equal(clock.pending(), 0);
  });

  it("resolves 'cancel' early and clears the status", async () => {
    const { clock, statuses, wait } = setup(60_000);
    clock.advance(3000);
    wait.end("cancel");
    assert.equal(await wait.result, "cancel");
    assert.equal(statuses.at(-1), undefined);
    assert.equal(clock.pending(), 0);
  });

  it("the first outcome wins and end() is idempotent", async () => {
    const { clock, statuses, wait } = setup(5000);
    wait.end("cancel");
    wait.end("retry-now");
    clock.advance(10_000);
    assert.equal(await wait.result, "cancel");
    assert.equal(statuses.filter((s) => s === undefined).length, 1);
  });

  it("resolves 'aborted' when the abort signal fires and clears the status", async () => {
    const ac = new AbortController();
    const { clock, statuses, wait } = setup(60_000, { signal: ac.signal });
    clock.advance(2000);
    ac.abort();
    assert.equal(await wait.result, "aborted");
    assert.equal(statuses.at(-1), undefined);
    assert.equal(clock.pending(), 0);
  });

  it("resolves 'aborted' immediately if the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const { clock, statuses, wait } = setup(60_000, { signal: ac.signal });
    assert.equal(await wait.result, "aborted");
    assert.equal(statuses.at(-1), undefined);
    assert.equal(clock.pending(), 0);
  });

  it("resolves 'elapsed' immediately for a zero delay", async () => {
    const { statuses, wait } = setup(0);
    assert.equal(await wait.result, "elapsed");
    assert.equal(statuses.at(-1), undefined);
  });

  it("survives a clock jump (e.g. machine sleep): elapses based on now(), not tick count", async () => {
    const { clock, wait } = setup(10_000);
    clock.advance(30_000);
    assert.equal(await wait.result, "elapsed");
  });
});

describe("extension integration (shared wait, commands, Esc)", () => {
  function load() {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    autoResume({
      on: (name: string, h: any) => handlers.set(name, h),
      registerCommand: (name: string, def: any) => commands.set(name, def),
    } as never);

    const statuses: (string | undefined)[] = [];
    const notifications: string[] = [];
    const sent: string[] = [];
    const termHandlers: ((data: string) => unknown)[] = [];
    let unsubscribed = 0;
    const ctx = {
      hasUI: true,
      signal: undefined as AbortSignal | undefined,
      isIdle: () => true,
      sendUserMessage: async (msg: string) => {
        sent.push(msg);
      },
      ui: {
        notify: (m: string) => notifications.push(m),
        setStatus: (_k: string, s: string | undefined) => statuses.push(s),
        onTerminalInput: (h: (data: string) => unknown) => {
          termHandlers.push(h);
          return () => {
            unsubscribed++;
          };
        },
      },
    };
    const command = async (args: string) => {
      const out: string[] = [];
      await commands.get("auto-resume")!.handler(args, {
        ui: { notify: (m: string) => out.push(m) },
      });
      return out.join("\n");
    };
    const tick = () => new Promise((r) => setImmediate(r));
    return { handlers, ctx, statuses, notifications, sent, termHandlers, command, tick, unsub: () => unsubscribed };
  }

  const rateLimited = (retryAfter?: string) => ({
    status: 429,
    headers: retryAfter ? { "retry-after": retryAfter } : {},
  });

  it("429: shows countdown + resume time, /auto-resume retry-now resumes immediately", async () => {
    const t = load();
    const done = t.handlers.get("after_provider_response")!(rateLimited("120"), t.ctx);
    await t.tick();
    assert.match(t.statuses.at(-1)!, /retry 1\/3 in 2m 0s · resumes at \d\d:\d\d:\d\d/);
    assert.match(t.notifications[0]!, /resumes at \d\d:\d\d:\d\d/);
    assert.match(await t.command("status"), /Backoff: exponential/);
    assert.match(await t.command("status"), /Waiting for rate limit: .*left/);
    assert.deepEqual(t.sent, []);

    assert.match(await t.command("retry-now"), /[Rr]etrying now/);
    await done;
    assert.equal(t.statuses.at(-1), undefined);
    assert.equal(t.sent.length, 1);
    assert.equal(t.unsub(), 1);
    assert.doesNotMatch(await t.command("status"), /Waiting for rate limit/);
  });

  it("429: /auto-resume cancel does not retry and resets the rate-limit counter", async () => {
    const t = load();
    const done = t.handlers.get("after_provider_response")!(rateLimited("120"), t.ctx);
    await t.tick();
    assert.match(await t.command("status"), /Rate limit retries: 1\/3/);
    assert.match(await t.command("cancel"), /[Cc]ancel/);
    await done;
    assert.equal(t.statuses.at(-1), undefined);
    assert.deepEqual(t.sent, []);
    assert.match(await t.command("status"), /Rate limit retries: 0\/3/);
  });

  it("retry-now / cancel with nothing pending say so", async () => {
    const t = load();
    assert.match(await t.command("retry-now"), /No rate limit wait/i);
    assert.match(await t.command("cancel"), /No rate limit wait/i);
  });

  it("429: Esc (raw terminal input) cancels the wait without consuming the key", async () => {
    const t = load();
    const done = t.handlers.get("after_provider_response")!(rateLimited("120"), t.ctx);
    await t.tick();
    assert.equal(t.termHandlers.length, 1);
    assert.equal(t.termHandlers[0]!("x"), undefined); // other keys ignored
    assert.equal(t.statuses.at(-1) !== undefined, true);
    const ret = t.termHandlers[0]!("\x1b") as { consume?: boolean } | undefined;
    assert.notEqual(ret?.consume, true);
    await done;
    assert.equal(t.statuses.at(-1), undefined);
    assert.deepEqual(t.sent, []);
  });

  it("429: Esc sent with the Kitty keyboard protocol also cancels the wait", async () => {
    const t = load();
    const done = t.handlers.get("after_provider_response")!(rateLimited("120"), t.ctx);
    await t.tick();
    const ret = t.termHandlers[0]!("\x1b[27u") as { consume?: boolean } | undefined;
    assert.notEqual(ret?.consume, true);
    await done;
    assert.equal(t.statuses.at(-1), undefined);
    assert.deepEqual(t.sent, []);
  });

  it("session_shutdown ends a pending wait and clears the status without retrying", async () => {
    const t = load();
    const done = t.handlers.get("after_provider_response")!(rateLimited("120"), t.ctx);
    await t.tick();
    assert.equal(t.statuses.at(-1) !== undefined, true);
    const notesBefore = t.notifications.length;
    await t.handlers.get("session_shutdown")!({}, t.ctx);
    await done;
    assert.equal(t.statuses.at(-1), undefined);
    assert.deepEqual(t.sent, []);
    assert.equal(t.notifications.length, notesBefore, "no notification on the stale context");
  });

  it("429: aborting ctx.signal cancels the wait", async () => {
    const t = load();
    const ac = new AbortController();
    t.ctx.signal = ac.signal;
    const done = t.handlers.get("after_provider_response")!(rateLimited("120"), t.ctx);
    await t.tick();
    ac.abort();
    await done;
    assert.equal(t.statuses.at(-1), undefined);
    assert.deepEqual(t.sent, []);
  });

  it("message_end rate-limit path uses the same shared wait", async () => {
    const t = load();
    const done = t.handlers.get("message_end")!(
      {
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "rate limit exceeded",
          content: [],
        },
      },
      t.ctx,
    );
    await t.tick();
    assert.match(t.statuses.at(-1)!, /retry 1\/3 in 1m 0s/);
    await t.command("retry-now");
    await done;
    assert.equal(t.statuses.at(-1), undefined);
    assert.equal(t.sent.length, 1);
  });

  it("status shows backoff mode", async () => {
    const t = load();
    assert.match(await t.command("status"), /Backoff: exponential/);
  });
});
