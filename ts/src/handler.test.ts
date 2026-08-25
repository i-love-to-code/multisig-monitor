import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchNotifications } from "./handler.js";
import { loadConfig, type Env } from "./config.js";
import type { DetectedOperation } from "./squads/index.js";

const baseEnv: Env = {
  MULTISIG_ADDRESSES: "SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc",
  HELIUS_AUTH_TOKEN: "whsec_test",
};

const SLACK_URL = "https://hooks.slack.com/services/T/B/X";
const TELEGRAM_URL = "https://api.telegram.org/bot123456:ABC-DEF/sendMessage";

function makeOp(multisig: string): DetectedOperation {
  return {
    signature:
      "5nNtjezQMYBHvgSQmoRmJPiXGsPAWmJPoGSa64xanqrauogiVzFyGQhKeFataHGXq51jR2hjbzNTkPUpP787HAmL",
    multisig,
    member: "9xKzmR2pLn4sHj7wBcDfAe8qYt6vXkZ3nPo1uWr5mQjS",
    transactionAddress: null,
    proposalAddress: null,
    operation: { kind: "proposal_approve" },
    blockTime: null,
  };
}

function stubFetch(
  respond: (url: string) => Response = () => new Response("ok", { status: 200 }),
): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(url);
    return respond(url);
  });
  return calls;
}

describe("dispatchNotifications", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends to both slack and telegram when both are configured", async () => {
    const config = loadConfig({
      ...baseEnv,
      SLACK_WEBHOOK_URL: SLACK_URL,
      TELEGRAM_BOT_TOKEN: "123456:ABC-DEF",
      TELEGRAM_CHAT_ID: "-1001234567890",
    });
    const calls = stubFetch();

    await dispatchNotifications([makeOp("SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc")], config);

    expect(calls).toContain(SLACK_URL);
    expect(calls).toContain(TELEGRAM_URL);
  });

  it("sends only to telegram when slack is not configured", async () => {
    const config = loadConfig({
      ...baseEnv,
      TELEGRAM_BOT_TOKEN: "123456:ABC-DEF",
      TELEGRAM_CHAT_ID: "-1001234567890",
    });
    const calls = stubFetch();

    await dispatchNotifications([makeOp("SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc")], config);

    expect(calls).toEqual([TELEGRAM_URL]);
  });

  it("groups slack sends by route while telegram gets the full batch once", async () => {
    const config = loadConfig({
      ...baseEnv,
      MULTISIG_ADDRESSES:
        "SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc,9xKzmR2pLn4sHj7wBcDfAe8qYt6vXkZ3nPo1uWr5mQjS",
      SLACK_WEBHOOK_URL: SLACK_URL,
      MULTISIG_ROUTES:
        "9xKzmR2pLn4sHj7wBcDfAe8qYt6vXkZ3nPo1uWr5mQjS:https://hooks.slack.com/services/T/B/ROUTED",
      TELEGRAM_BOT_TOKEN: "123456:ABC-DEF",
      TELEGRAM_CHAT_ID: "-1001234567890",
    });
    const calls = stubFetch();

    await dispatchNotifications(
      [
        makeOp("SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc"),
        makeOp("9xKzmR2pLn4sHj7wBcDfAe8qYt6vXkZ3nPo1uWr5mQjS"),
      ],
      config,
    );

    expect(calls.filter((u) => u === SLACK_URL)).toHaveLength(1);
    expect(
      calls.filter((u) => u === "https://hooks.slack.com/services/T/B/ROUTED"),
    ).toHaveLength(1);
    expect(calls.filter((u) => u === TELEGRAM_URL)).toHaveLength(1);
  });

  it("still sends to telegram when the slack send fails", async () => {
    const config = loadConfig({
      ...baseEnv,
      SLACK_WEBHOOK_URL: SLACK_URL,
      TELEGRAM_BOT_TOKEN: "123456:ABC-DEF",
      TELEGRAM_CHAT_ID: "-1001234567890",
    });
    const calls = stubFetch((url) =>
      url === SLACK_URL
        ? new Response("bad", { status: 400 })
        : new Response("ok", { status: 200 }),
    );

    await dispatchNotifications([makeOp("SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc")], config);

    expect(calls).toContain(TELEGRAM_URL);
  });
});
