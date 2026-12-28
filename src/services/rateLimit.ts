/** GitHub's hourly quota resets within an hour. Never wait longer than that for one reply. */
const MAX_WAIT_MS = 61 * 60_000;
const DEFAULT_WAIT_MS = 60_000;
const MAX_DEFAULT_WAIT_MS = 15 * 60_000;
/** Stop once one request has waited this long: two full hourly resets, and some. */
export const MAX_TOTAL_WAIT_MS = 130 * 60_000;

/**
 * How long GitHub asks us to wait, or null when this reply is not a rate limit.
 * When GitHub gives no time, each further wait for the same request is longer.
 */
export function rateLimitDelay(res: Response, body: string, earlierWaits = 0): number | null {
  const remaining = res.headers.get('x-ratelimit-remaining');
  let exhausted = remaining === '0';
  if (res.ok) {
    // GraphQL reports an exhausted quota with HTTP 200. A query can cost 50 points or
    // more, so it is refused while a few are still left.
    if (!/"type"\s*:\s*"RATE_LIMITED"/.test(body)) return null;
    exhausted = true;
  } else {
    const limited =
      /rate limit/i.test(body) || (res.status === 403 && remaining === '0') || res.status === 429;
    if (!limited) return null;
  }
  const retryAfter = Number(res.headers.get('retry-after') ?? NaN);
  if (Number.isFinite(retryAfter)) return Math.min(retryAfter * 1000, MAX_WAIT_MS);
  const reset = Number(res.headers.get('x-ratelimit-reset') ?? NaN);
  if (exhausted && Number.isFinite(reset)) {
    return Math.min(Math.max(0, reset * 1000 - Date.now()) + 1000, MAX_WAIT_MS);
  }
  return Math.min(DEFAULT_WAIT_MS * 2 ** earlierWaits, MAX_DEFAULT_WAIT_MS);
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
