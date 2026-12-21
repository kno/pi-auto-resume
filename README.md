# Pi Auto-Resume Extension

A [Pi coding agent](https://pi.dev) extension that automatically resumes when responses are interrupted by token limits, rate limits, or provider plan exhaustion.

## The Problem

When working with AI coding assistants, your workflow gets interrupted by:

1. **Token limits** - Response truncated mid-generation because it hit `max_tokens`
2. **Rate limits** - HTTP 429 errors when you exceed API rate limits (Claude Pro, OpenAI, etc.)
3. **Plan limits** - Quota/billing exhaustion on subscription plans (Claude Max, OpenCode, etc.)
4. **Incomplete tool calls** - Output cut off mid-tool-call, leaving broken JSON

These interruptions break your flow and require manual intervention to continue.

## The Solution

This extension handles all these cases automatically:

- **Token truncation** → Sends continuation prompt to finish the response
- **Rate limits (429)** → Waits (exponential or Fibonacci backoff, honouring `Retry-After`) with a live countdown, then retries
- **Plan/quota errors** → Notifies user to upgrade or switch provider
- **Incomplete tool calls** → Prompts model to complete the tool call

## Features

| Feature | Description |
|---------|-------------|
| **Token limit detection** | Detects `stopReason: "length"` (max_tokens hit) |
| **Rate limit handling** | Detects HTTP 429 and rate limit error messages |
| **Plan limit detection** | Detects billing/quota exhaustion errors |
| **Incomplete tool call detection** | Detects cut-off tool calls with empty arguments |
| **Configurable backoff** | `exponential` (default: 1m, 2m, 4m...) or `fibonacci` (1, 1, 2, 3, 5, 8... × base delay) |
| **Retry-after support** | Waits the longer of the `Retry-After` header and the computed backoff |
| **Live countdown** | Status line shows the retries, time left and resume clock time while waiting |
| **Retry now / cancel** | `/auto-resume retry-now` and `/auto-resume cancel` (or Esc) end a wait early |
| **Configurable limits** | Max resumes, delays, and retry counts are configurable |
| **System prompt guidance** | Tells the model how to handle continuation gracefully |
| **Manual control** | `/auto-resume` command for status, enable/disable, reset, retry-now, cancel |

## Installation

### One-liner install (easiest)

**Linux/macOS:**
```bash
curl -fsSL https://raw.githubusercontent.com/kasaiarashi/pi-auto-resume/master/install.sh | bash
```

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/kasaiarashi/pi-auto-resume/master/install.ps1 | iex
```

**Windows (batch):** Download and run `install.bat` from [Releases](https://github.com/kasaiarashi/pi-auto-resume/releases)

### Pi package install

```bash
pi install git:github.com/kasaiarashi/pi-auto-resume
```

### Manual install

Copy the package as one folder (Pi loads every top-level `.ts` in `extensions/` as an
extension, so `rate-limit.ts` must not be copied there on its own):

```bash
mkdir -p ~/.pi/agent/extensions/pi-auto-resume
cp package.json auto-resume-on-token-limit.ts rate-limit.ts ~/.pi/agent/extensions/pi-auto-resume/
```

Pi will automatically load it on next startup.

## Configuration

Add to `~/.pi/agent/settings.json` (global) or `.pi/settings.json` (project):

```json
{
  "autoResume": {
    "enabled": true,
    "maxResumes": 5,
    "delayMs": 1000,
    "continuePrompt": "Continue from where you left off. Do not repeat what you've already written.",
    "rateLimit": {
      "enabled": true,
      "maxRetries": 3,
      "backoff": "exponential",
      "baseDelayMs": 60000,
      "maxDelayMs": 3600000
    }
  }
}
```

### Settings Reference

| Setting | Default | Description |
|---------|---------|-------------|
| `enabled` | `true` | Enable/disable auto-resume |
| `maxResumes` | `5` | Max consecutive token limit continuations |
| `delayMs` | `1000` | Delay (ms) before sending continuation message |
| `continuePrompt` | (see above) | Prompt for truncated responses |
| `rateLimit.enabled` | `true` | Enable rate limit handling |
| `rateLimit.maxRetries` | `3` | Max rate limit retry attempts |
| `rateLimit.backoff` | `"exponential"` | Backoff schedule: `"exponential"` or `"fibonacci"` |
| `rateLimit.baseDelayMs` | `60000` | Base delay (1 min) multiplied by the backoff factor |
| `rateLimit.maxDelayMs` | `3600000` | Maximum computed delay (1 hour) |

## Commands

| Command | Description |
|---------|-------------|
| `/auto-resume` or `/auto-resume status` | Show current status |
| `/auto-resume on` or `/auto-resume enable` | Enable auto-resume |
| `/auto-resume off` or `/auto-resume disable` | Disable auto-resume |
| `/auto-resume reset` | Reset all counters |
| `/auto-resume retry-now` | End the current rate limit wait and retry immediately |
| `/auto-resume cancel` | End the current rate limit wait without retrying and reset the rate limit counter |

## How It Works

### Token Limit Handling

1. **Detection**: Listens for `message_end` with `stopReason === "length"`
2. **Safety checks**: Won't exceed `maxResumes`, checks agent is idle
3. **Delay**: Waits `delayMs` for turn to settle
4. **Continuation**: Sends follow-up message via `sendUserMessage()`
5. **System prompt**: Adds guidance telling model not to repeat content

### Rate Limit Handling

1. **Detection**: HTTP 429 responses or rate limit error messages
2. **Wait**: Waits the longer of the `Retry-After` header (seconds or HTTP-date; unparsable values are ignored) and the delay computed by the configured backoff
3. **Countdown**: Shows a live status line while waiting
4. **Retry**: Sends continue message after delay
5. **Limits**: Stops after `maxRetries` attempts

#### Backoff

For attempt *n* (1-based) the computed delay is `baseDelayMs × factor(n)`, capped by `maxDelayMs`:

- `exponential` (default): `factor(n) = 2^(n-1)` → 1, 2, 4, 8...
- `fibonacci`: `factor(n) = F(n)` → 1, 1, 2, 3, 5, 8, 13, 21, 34, 55...

Example: up to 10 retries with a Fibonacci schedule starting at 5 seconds:

```json
{
  "autoResume": {
    "rateLimit": {
      "backoff": "fibonacci",
      "maxRetries": 10,
      "baseDelayMs": 5000
    }
  }
}
```

| Retry | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
|-------|---|---|---|---|---|---|---|---|---|----|
| Wait  | 5s | 5s | 10s | 15s | 25s | 40s | 65s | 105s | 170s | 275s |

Total: 715s (≈ 12 minutes). If the provider sends `Retry-After`, each wait is `max(Retry-After, computed delay)`.

#### Countdown, retry now and cancel

While waiting, the status line shows how long is left and when the retry will happen:

```
⏳ rate limit · retry 3/10 in 1m 42s · resumes at 10:31:15
```

The initial notification includes the resume time too, and `/auto-resume status` shows the remaining time. The wait can be ended early:

- `/auto-resume retry-now` retries immediately.
- `/auto-resume cancel` does not retry and resets the rate limit counter.
- Pressing Esc (agent abort, or the Esc key while waiting) cancels the wait like `/auto-resume cancel`.

The status line is cleared whenever the wait ends.

### Plan Limit Handling

1. **Detection**: Error messages matching billing/quota patterns
2. **Notification**: Alerts user to upgrade plan or switch provider
3. **No auto-retry**: These require user action

## Detected Error Patterns

### Rate Limits (auto-retry)
- Anthropic: "rate limit", "too many requests", "overloaded", "capacity"
- OpenAI: "exceeded the rate", "exceeded your quota"
- OpenCode: "plan limit", "usage limit"
- Generic: "retry after", "slow down", "temporarily unavailable"

### Plan Limits (user action required)
- "billing", "payment", "subscription"
- "quota exhausted", "plan exhausted"
- "upgrade plan", "out of credits"

### Context Overflow (Pi's built-in compaction)
- "context", "too long", "prompt is too long"
- "maximum context", "request too large"

## What About Context Overflow?

Pi already has built-in auto-compaction for context window overflow. This extension defers to Pi's built-in handling for those cases and focuses on:

1. **Output truncation** (max_tokens)
2. **Provider rate limits** (HTTP 429)
3. **Plan/quota exhaustion** (billing errors)
4. **Incomplete tool calls** (truncated JSON)

## Tests

```bash
npm test
```

Runs `rate-limit.test.ts` with Node's built-in test runner (no dependencies; Node ≥ 22.6 with `--experimental-strip-types`).

## License

MIT
