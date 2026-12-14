import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMessage,
  buildBatchMessages,
  escapeHtml,
  fromEnv,
  sendBatchNotification,
} from "./telegram.js";
import type { DisplayConfig } from "./config.js";
import type { DetectedOperation } from "./squads/index.js";
import type { SquadsOperation } from "./squads/types.js";

const defaultDisplay: DisplayConfig = {
  showPermissions: false,
  showTimestamps: false,
  truncateAddresses: false,
};

function makeOp(operation: SquadsOperation): DetectedOperation {
  return {
    signature:
      "5nNtjezQMYBHvgSQmoRmJPiXGsPAWmJPoGSa64xanqrauogiVzFyGQhKeFataHGXq51jR2hjbzNTkPUpP787HAmL",
    multisig: "SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc",
    member: "9xKzmR2pLn4sHj7wBcDfAe8qYt6vXkZ3nPo1uWr5mQjS",
    transactionAddress: null,
    proposalAddress: null,
    operation,
    blockTime: null,
  };
}

describe("telegram message", () => {
  it("shows full addresses for proposal_approve", () => {
    const op = makeOp({ kind: "proposal_approve" });
    const text = buildMessage(op, defaultDisplay);
    expect(text).toContain("Proposal Approved");
    expect(text).toContain(
      "<b>Multisig:</b> <code>SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc</code>",
    );
    expect(text).toContain(
      "<b>Approver:</b> <code>9xKzmR2pLn4sHj7wBcDfAe8qYt6vXkZ3nPo1uWr5mQjS</code>",
    );
  });

  it("includes config actions for config_transaction_create", () => {
    const op = makeOp({
      kind: "config_transaction_create",
      actions: [
        {
          kind: "add_member",
          member: "HjK4NewMember567890abcdefghijklmnopqrstuv12",
          permissions: { mask: 0x06 },
        },
        { kind: "change_threshold", newThreshold: 3 },
      ],
    });
    const text = buildMessage(op, defaultDisplay);
    expect(text).toContain("Config Transaction Created");
    expect(text).toContain("HjK4NewMember567890abcdefghijklmnopqrstuv12");
    expect(text).toContain("Change threshold to 3");
  });

  it("includes transaction and proposal addresses", () => {
    const op: DetectedOperation = {
      ...makeOp({ kind: "vault_transaction_execute" }),
      transactionAddress: "TxAddr1234567890abcdefghijklmnopqrstuvwxyz12",
      proposalAddress: "PropAddr567890abcdefghijklmnopqrstuvwxyz1234",
    };
    const text = buildMessage(op, defaultDisplay);
    expect(text).toContain("TxAddr1234567890abcdefghijklmnopqrstuvwxyz12");
    expect(text).toContain("PropAddr567890abcdefghijklmnopqrstuvwxyz1234");
  });

  it("links the signature to solscan", () => {
    const op = makeOp({ kind: "proposal_approve" });
    const text = buildMessage(op, defaultDisplay);
    const sig =
      "5nNtjezQMYBHvgSQmoRmJPiXGsPAWmJPoGSa64xanqrauogiVzFyGQhKeFataHGXq51jR2hjbzNTkPUpP787HAmL";
    expect(text).toContain(`<a href="https://solscan.io/tx/${sig}">${sig}</a>`);
  });

  it("truncates addresses when configured", () => {
    const display: DisplayConfig = { ...defaultDisplay, truncateAddresses: true };
    const text = buildMessage(makeOp({ kind: "proposal_approve" }), display);
    expect(text).toContain("SMPL...EjXc");
    expect(text).toContain("SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc");
  });

  it("shows timestamp when configured and blockTime present", () => {
    const display: DisplayConfig = { ...defaultDisplay, showTimestamps: true };
    const op: DetectedOperation = {
      ...makeOp({ kind: "proposal_approve" }),
      blockTime: 1712150400,
    };
    const text = buildMessage(op, display);
    expect(text).toContain("<b>Time:</b>");
    expect(text).toContain("UTC");
  });

  it("escapes HTML special characters including quotes", () => {
    expect(escapeHtml('a<b>&c"d\'e')).toBe("a&lt;b&gt;&amp;c&quot;d&#39;e");
  });

  it("buildBatchMessages combines multiple operations into one message", () => {
    const op1 = makeOp({ kind: "proposal_approve" });
    const op2 = makeOp({ kind: "proposal_reject" });
    const messages = buildBatchMessages([op1, op2], defaultDisplay);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Proposal Approved");
    expect(messages[0]).toContain("Proposal Rejected");
  });

  it("buildBatchMessages splits when exceeding the 4096-char limit", () => {
    const ops = Array.from({ length: 20 }, () =>
      makeOp({ kind: "vault_transaction_execute" }),
    );
    const messages = buildBatchMessages(ops, defaultDisplay);
    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) {
      expect(message.length).toBeLessThanOrEqual(4096);
    }
    const combined = messages.join("\n");
    const occurrences = combined.match(/Vault Transaction Executed/g) ?? [];
    expect(occurrences).toHaveLength(20);
  });

  it("buildBatchMessages returns empty array for no operations", () => {
    expect(buildBatchMessages([], defaultDisplay)).toHaveLength(0);
  });

  it("truncates a single operation that alone exceeds the 4096-char limit", () => {
    const members = Array.from({ length: 60 }, (_, i) => ({
      key: `Member${String(i).padStart(2, "0")}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`,
      permissions: { mask: 0x07 },
    }));
    const op = makeOp({
      kind: "multisig_create",
      members,
      threshold: 2,
      configAuthority: null,
    });
    const messages = buildBatchMessages([op], defaultDisplay);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.length).toBeLessThanOrEqual(4096);
    expect(messages[0]).toContain("…");
  });
});

describe("telegram channel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fromEnv returns undefined when telegram is not configured", () => {
    expect(fromEnv({})).toBeUndefined();
  });

  it("fromEnv returns a channel named telegram when fully configured", () => {
    const channel = fromEnv({
      TELEGRAM_BOT_TOKEN: "123456:ABC-DEF",
      TELEGRAM_CHAT_ID: "-1001234567890",
    });
    expect(channel?.name).toBe("telegram");
  });

  it("fromEnv throws when only TELEGRAM_BOT_TOKEN is set", () => {
    expect(() => fromEnv({ TELEGRAM_BOT_TOKEN: "123456:ABC-DEF" })).toThrow(
      "TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set together",
    );
  });

  it("fromEnv throws when only TELEGRAM_CHAT_ID is set", () => {
    expect(() => fromEnv({ TELEGRAM_CHAT_ID: "-1001234567890" })).toThrow(
      "TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set together",
    );
  });

  it("the channel sends the batch to the bot endpoint", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      return new Response("ok", { status: 200 });
    });
    const channel = fromEnv({
      TELEGRAM_BOT_TOKEN: "123456:ABC-DEF",
      TELEGRAM_CHAT_ID: "-1001234567890",
    });

    await channel?.sendBatchNotification(
      [makeOp({ kind: "proposal_approve" })],
      defaultDisplay,
    );

    expect(calls).toEqual([
      "https://api.telegram.org/bot123456:ABC-DEF/sendMessage",
    ]);
  });
});

describe("telegram send", () => {
  const telegram = { botToken: "123456:ABC-DEF", chatId: "-1001234567890" };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("posts the message to the bot sendMessage endpoint", async () => {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, body: String(init.body) });
      return new Response("ok", { status: 200 });
    });

    await sendBatchNotification(
      [makeOp({ kind: "proposal_approve" })],
      telegram,
      defaultDisplay,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://api.telegram.org/bot123456:ABC-DEF/sendMessage",
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    expect(body.chat_id).toBe("-1001234567890");
    expect(body.parse_mode).toBe("HTML");
    expect(body.text).toContain("Proposal Approved");
  });

  it("sends one request per chunked message", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      return new Response("ok", { status: 200 });
    });

    const ops = Array.from({ length: 20 }, () =>
      makeOp({ kind: "vault_transaction_execute" }),
    );
    const expected = buildBatchMessages(ops, defaultDisplay).length;
    await sendBatchNotification(ops, telegram, defaultDisplay);

    expect(expected).toBeGreaterThan(1);
    expect(calls).toHaveLength(expected);
  });

  it("retries once on a server error then succeeds", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.stubGlobal("fetch", async () => {
      attempts++;
      return attempts === 1
        ? new Response("err", { status: 500 })
        : new Response("ok", { status: 200 });
    });

    const promise = sendBatchNotification(
      [makeOp({ kind: "proposal_approve" })],
      telegram,
      defaultDisplay,
    );
    await vi.advanceTimersByTimeAsync(1000);
    await promise;

    expect(attempts).toBe(2);
  });

  it("honors telegram's retry_after before retrying on 429", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.stubGlobal("fetch", async () => {
      attempts++;
      return attempts === 1
        ? new Response(
            JSON.stringify({ ok: false, parameters: { retry_after: 3 } }),
            { status: 429 },
          )
        : new Response("ok", { status: 200 });
    });

    const promise = sendBatchNotification(
      [makeOp({ kind: "proposal_approve" })],
      telegram,
      defaultDisplay,
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    await promise;
    expect(attempts).toBe(2);
  });

  it("throws on a non-transient error without retrying", async () => {
    let attempts = 0;
    vi.stubGlobal("fetch", async () => {
      attempts++;
      return new Response("bad", { status: 400 });
    });

    await expect(
      sendBatchNotification(
        [makeOp({ kind: "proposal_approve" })],
        telegram,
        defaultDisplay,
      ),
    ).rejects.toThrow("telegram returned status 400");
    expect(attempts).toBe(1);
  });
});

describe("telegram vault name", () => {
  const multisig = "SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc";

  it("adds an escaped Vault line above Multisig when the multisig is named", () => {
    const display: DisplayConfig = {
      ...defaultDisplay,
      multisigNames: new Map([[multisig, "Treasury <main>"]]),
    };
    const lines = buildMessage(makeOp({ kind: "proposal_approve" }), display).split("\n");
    expect(lines[1]).toBe("<b>Vault:</b> Treasury &lt;main&gt;");
    expect(lines[2]).toContain("<b>Multisig:</b>");
  });

  it("omits the Vault line for an unnamed multisig", () => {
    const display: DisplayConfig = {
      ...defaultDisplay,
      multisigNames: new Map([["someOtherAddress", "Other"]]),
    };
    const text = buildMessage(makeOp({ kind: "proposal_approve" }), display);
    expect(text).not.toContain("Vault:");
  });
});
