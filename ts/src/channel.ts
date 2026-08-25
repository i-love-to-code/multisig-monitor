import type { DisplayConfig } from "./config.js";
import type { DetectedOperation } from "./squads/index.js";

export interface NotificationChannel {
  readonly name: string;
  sendBatchNotification(
    ops: readonly DetectedOperation[],
    display: DisplayConfig,
  ): Promise<void>;
}

// ---------------------------------------------------------------------------
// Shared transport
// ---------------------------------------------------------------------------

const DEFAULT_RETRY_DELAY_MS = 1000;
// Cap the retry delay: this sleep happens inside the webhook request, so an
// unbounded Retry-After would stall the response to Helius
const MAX_RETRY_DELAY_MS = 10_000;

// POST a JSON body with a single retry on transient errors (429 or 5xx),
// honoring a Retry-After header or Telegram-style body parameter when present
export async function postJsonWithRetry(
  url: string,
  body: string,
  channelName: string,
): Promise<void> {
  const resp = await post(url, body);
  if (resp.ok) return;

  if (resp.status === 429 || resp.status >= 500) {
    await sleep(await retryDelayMs(resp));
    const retry = await post(url, body);
    if (!retry.ok) {
      throw new Error(`${channelName} returned status ${retry.status} after retry`);
    }
    return;
  }

  throw new Error(`${channelName} returned status ${resp.status}`);
}

function post(url: string, body: string): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

async function retryDelayMs(resp: Response): Promise<number> {
  let seconds = Number(resp.headers.get("Retry-After"));
  if (!Number.isFinite(seconds) || seconds <= 0) {
    seconds = 0;
    try {
      const parsed: unknown = JSON.parse(await resp.text());
      const fromBody = Number(
        (parsed as { parameters?: { retry_after?: number } })?.parameters?.retry_after,
      );
      if (Number.isFinite(fromBody) && fromBody > 0) seconds = fromBody;
    } catch {
      // not a JSON body; fall through to the default delay
    }
  }
  return seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_DELAY_MS) : DEFAULT_RETRY_DELAY_MS;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
