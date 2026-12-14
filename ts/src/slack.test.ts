import { afterEach, describe, it, expect, vi } from "vitest";
import { buildPayload, buildBatchPayload, fromEnv } from "./slack.js";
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

describe("slack payload", () => {
  it("shows full addresses for proposal_approve", () => {
    const op = makeOp({ kind: "proposal_approve" });
    const json = JSON.stringify(buildPayload(op, defaultDisplay));
    expect(json).toContain("SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc");
    expect(json).toContain("9xKzmR2pLn4sHj7wBcDfAe8qYt6vXkZ3nPo1uWr5mQjS");
    expect(json).toContain("*Multisig:* `SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc`");
    expect(json).toContain("*Approver:* `9xKzmR2pLn4sHj7wBcDfAe8qYt6vXkZ3nPo1uWr5mQjS`");
    expect(json).toContain("solscan.io");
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
    const json = JSON.stringify(buildPayload(op, defaultDisplay));
    expect(json).toContain("Config Transaction Created");
    expect(json).toContain("HjK4NewMember567890abcdefghijklmnopqrstuv12");
    expect(json).toContain("Change threshold to 3");
  });

  it("shows direct member added with permissions", () => {
    const op = makeOp({
      kind: "multisig_add_member",
      newMember: {
        key: "NewKeyABCDEF1234567890abcdefghijklmnopqrstuv",
        permissions: { mask: 0x07 },
      },
    });
    const json = JSON.stringify(buildPayload(op, defaultDisplay));
    expect(json).toContain("Direct: Member Added");
    expect(json).toContain("Config Authority");
    expect(json).toContain("Initiate, Vote, Execute");
  });

  it("includes transaction and proposal addresses", () => {
    const op: DetectedOperation = {
      ...makeOp({ kind: "vault_transaction_execute" }),
      transactionAddress: "TxAddr1234567890abcdefghijklmnopqrstuvwxyz12",
      proposalAddress: "PropAddr567890abcdefghijklmnopqrstuvwxyz1234",
    };
    const json = JSON.stringify(buildPayload(op, defaultDisplay));
    expect(json).toContain("TxAddr1234567890abcdefghijklmnopqrstuvwxyz12");
    expect(json).toContain("PropAddr567890abcdefghijklmnopqrstuvwxyz1234");
  });

  it("shows full signature in solscan link", () => {
    const op = makeOp({ kind: "proposal_approve" });
    const json = JSON.stringify(buildPayload(op, defaultDisplay));
    const sig =
      "5nNtjezQMYBHvgSQmoRmJPiXGsPAWmJPoGSa64xanqrauogiVzFyGQhKeFataHGXq51jR2hjbzNTkPUpP787HAmL";
    expect(json).toContain(`solscan.io/tx/${sig}|${sig}`);
  });

  it("truncates addresses when configured", () => {
    const display: DisplayConfig = { ...defaultDisplay, truncateAddresses: true };
    const op = makeOp({ kind: "proposal_approve" });
    const payload = buildPayload(op, display);
    const json = JSON.stringify(payload);
    // Truncated form present in display text
    expect(json).toContain("SMPL...EjXc");
    // Full address still present in code block
    expect(json).toContain("SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc");
  });

  it("shows timestamp when configured and blockTime present", () => {
    const display: DisplayConfig = { ...defaultDisplay, showTimestamps: true };
    const op: DetectedOperation = { ...makeOp({ kind: "proposal_approve" }), blockTime: 1712150400 };
    const payload = buildPayload(op, display);
    const json = JSON.stringify(payload);
    expect(json).toContain("*Time:*");
    expect(json).toContain("UTC");
  });

  it("buildBatchPayload combines multiple operations", () => {
    const op1 = makeOp({ kind: "proposal_approve" });
    const op2 = makeOp({ kind: "proposal_reject" });
    const payloads = buildBatchPayload([op1, op2], defaultDisplay);
    expect(payloads).toHaveLength(1);
    const json = JSON.stringify(payloads[0]);
    expect(json).toContain("Proposal Approved");
    expect(json).toContain("Proposal Rejected");
  });

  it("buildBatchPayload returns empty array for no operations", () => {
    expect(buildBatchPayload([], defaultDisplay)).toHaveLength(0);
  });
});

describe("slack channel", () => {
  const SLACK_URL = "https://hooks.slack.com/services/T/B/X";
  const ROUTED_URL = "https://hooks.slack.com/services/T/B/ROUTED";

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(): string[] {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      return new Response("ok", { status: 200 });
    });
    return calls;
  }

  it("fromEnv returns undefined when slack is not configured", () => {
    expect(fromEnv({})).toBeUndefined();
  });

  it("fromEnv returns a channel named slack when a webhook url is set", () => {
    const channel = fromEnv({ SLACK_WEBHOOK_URL: SLACK_URL });
    expect(channel?.name).toBe("slack");
  });

  it("fromEnv throws when routes are set without a default webhook url", () => {
    expect(() =>
      fromEnv({
        MULTISIG_ROUTES: `SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc:${ROUTED_URL}`,
      }),
    ).toThrow("MULTISIG_ROUTES requires SLACK_WEBHOOK_URL to be set");
  });

  it("sends the batch to the default webhook url", async () => {
    const calls = stubFetch();
    const channel = fromEnv({ SLACK_WEBHOOK_URL: SLACK_URL });

    await channel?.sendBatchNotification(
      [makeOp({ kind: "proposal_approve" })],
      defaultDisplay,
    );

    expect(calls).toEqual([SLACK_URL]);
  });

  it("still sends remaining route groups when one destination fails", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      return url === ROUTED_URL
        ? new Response("gone", { status: 400 })
        : new Response("ok", { status: 200 });
    });
    const channel = fromEnv({
      SLACK_WEBHOOK_URL: SLACK_URL,
      MULTISIG_ROUTES: `RoutedMsig1234567890abcdefghijklmnopqrstuv12:${ROUTED_URL}`,
    });

    await expect(
      channel?.sendBatchNotification(
        [
          {
            ...makeOp({ kind: "proposal_reject" }),
            multisig: "RoutedMsig1234567890abcdefghijklmnopqrstuv12",
          },
          makeOp({ kind: "proposal_approve" }),
        ],
        defaultDisplay,
      ),
    ).rejects.toThrow("slack returned status 400");

    // The default-URL group must still have been sent despite the routed failure
    expect(calls.filter((u) => u === SLACK_URL)).toHaveLength(1);
  });

  it("groups operations per routed url with fallback to the default", async () => {
    const calls = stubFetch();
    const channel = fromEnv({
      SLACK_WEBHOOK_URL: SLACK_URL,
      MULTISIG_ROUTES: `RoutedMsig1234567890abcdefghijklmnopqrstuv12:${ROUTED_URL}`,
    });

    await channel?.sendBatchNotification(
      [
        makeOp({ kind: "proposal_approve" }),
        {
          ...makeOp({ kind: "proposal_reject" }),
          multisig: "RoutedMsig1234567890abcdefghijklmnopqrstuv12",
        },
      ],
      defaultDisplay,
    );

    expect(calls.filter((u) => u === SLACK_URL)).toHaveLength(1);
    expect(calls.filter((u) => u === ROUTED_URL)).toHaveLength(1);
  });

});

describe("slack vault name", () => {
  const multisig = "SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc";

  it("adds a Vault line above Multisig when the multisig is named", () => {
    const display: DisplayConfig = {
      ...defaultDisplay,
      multisigNames: new Map([[multisig, "Treasury"]]),
    };
    const json = JSON.stringify(buildPayload(makeOp({ kind: "proposal_approve" }), display));
    expect(json).toContain("*Vault:* Treasury\\n*Multisig:*");
  });

  it("omits the Vault line for an unnamed multisig", () => {
    const json = JSON.stringify(buildPayload(makeOp({ kind: "proposal_approve" }), defaultDisplay));
    expect(json).not.toContain("*Vault:*");
  });
});
