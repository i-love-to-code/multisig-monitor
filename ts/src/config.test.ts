import { describe, expect, it } from "vitest";
import { loadConfig, type Env } from "./config.js";

const baseEnv: Env = {
  MULTISIG_ADDRESSES: "SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc",
  HELIUS_AUTH_TOKEN: "whsec_test",
};

describe("config notification channels", () => {
  it("enables the slack channel when a webhook url is set", () => {
    const config = loadConfig({
      ...baseEnv,
      SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T/B/X",
    });
    expect(config.channels.map((c) => c.name)).toEqual(["slack"]);
  });

  it("throws when routes are set without a default slack webhook url", () => {
    expect(() =>
      loadConfig({
        ...baseEnv,
        MULTISIG_ROUTES:
          "SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc:https://hooks.slack.com/services/T/B/ROUTED",
      }),
    ).toThrow("MULTISIG_ROUTES requires SLACK_WEBHOOK_URL to be set");
  });

  it("enables the telegram channel when fully configured", () => {
    const config = loadConfig({
      ...baseEnv,
      TELEGRAM_BOT_TOKEN: "123456:ABC-DEF",
      TELEGRAM_CHAT_ID: "-1001234567890",
    });
    expect(config.channels.map((c) => c.name)).toEqual(["telegram"]);
  });

  it("enables both channels when both are configured", () => {
    const config = loadConfig({
      ...baseEnv,
      SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T/B/X",
      TELEGRAM_BOT_TOKEN: "123456:ABC-DEF",
      TELEGRAM_CHAT_ID: "-1001234567890",
    });
    expect(config.channels.map((c) => c.name)).toEqual(["slack", "telegram"]);
  });

  it("throws when no notification channel is configured", () => {
    expect(() => loadConfig(baseEnv)).toThrow(
      "at least one notification channel is required: set SLACK_WEBHOOK_URL or TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID",
    );
  });

  it("surfaces a channel's own validation error", () => {
    expect(() =>
      loadConfig({ ...baseEnv, TELEGRAM_BOT_TOKEN: "123456:ABC-DEF" }),
    ).toThrow("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set together");
  });
});
