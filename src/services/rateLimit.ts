/** GitHub's hourly quota resets within an hour. Never wait longer than that for one reply. */
const MAX_WAIT_MS = 61 * 60_000;
const DEFAULT_WAIT_MS = 60_000;

/** How long GitHub asks us to wait, or null when this reply is not a rate limit. */
export function rateLimitDelay(res: Response, body: string): number | null {
  const remaining = res.headers.get('x-ratelimit-remaining');
  if (res.ok) {
    // GraphQL reports an exhausted quota with HTTP 200.
    if (!/"type"\s*:\s*"RATE_LIMITED"/.test(body)) return null;
  } else {
    const limited =
      /rate limit/i.test(body) || (res.status === 403 && remaining === '0') || res.status === 429;
    if (!limited) return null;
  }
  const retryAfter = Number(res.headers.get('retry-after') ?? NaN);
  if (Number.isFinite(retryAfter)) return Math.min(retryAfter * 1000, MAX_WAIT_MS);
  const reset = Number(res.headers.get('x-ratelimit-reset') ?? NaN);
  if (remaining === '0' && Number.isFinite(reset)) {
    return Math.min(Math.max(0, reset * 1000 - Date.now()) + 1000, MAX_WAIT_MS);
  }
  return DEFAULT_WAIT_MS;
}

let listener: ((until: Date | null) => void) | null = null;

/** Called with the resume time when a wait starts, and with null when it ends. */
export function onRateLimitWait(callback: (until: Date | null) => void): void {
  listener = callback;
}

export async function waitOutRateLimit(
  ms: number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (ms >= 10_000) {
    console.error(`[git-unas] GitHub request limit reached, waiting ${Math.ceil(ms / 1000)}s`);
  }
  listener?.(new Date(Date.now() + ms));
  try {
    await sleep(ms);
  } finally {
    listener?.(null);
  }
}
