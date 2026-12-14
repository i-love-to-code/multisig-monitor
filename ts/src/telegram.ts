import { postJsonWithRetry, type NotificationChannel } from "./channel.js";
import type { DisplayConfig, Env } from "./config.js";
import type { DetectedOperation } from "./squads/index.js";
import type { SquadsOperation } from "./squads/types.js";
import {
  displayName,
  emoji,
  memberRole,
  configChangeDescription,
  permissionLabels,
  truncateAddress,
} from "./squads/types.js";

// ---------------------------------------------------------------------------
// HTML rendering (Telegram parse_mode: "HTML")
// ---------------------------------------------------------------------------

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function bold(label: string, value: string): string {
  return `<b>${escapeHtml(label)}:</b> ${value}`;
}

function formatAddress(address: string, display: DisplayConfig): string {
  if (display.truncateAddresses) {
    return `${escapeHtml(truncateAddress(address))} <code>${escapeHtml(address)}</code>`;
  }
  return `<code>${escapeHtml(address)}</code>`;
}

function formatTimestamp(blockTime: number): string {
  const date = new Date(blockTime * 1000);
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

// ---------------------------------------------------------------------------
// Message building
// ---------------------------------------------------------------------------

export function buildMessage(op: DetectedOperation, display: DisplayConfig): string {
  const vaultName = display.multisigNames?.get(op.multisig);
  const lines: string[] = [
    `<b>${escapeHtml(`${emoji(op.operation)} ${displayName(op.operation)}`)}</b>`,
    ...(vaultName ? [bold("Vault", escapeHtml(vaultName))] : []),
    bold("Multisig", formatAddress(op.multisig, display)),
    bold(memberRole(op.operation), formatAddress(op.member, display)),
  ];

  // Transaction and proposal addresses for correlation
  if (op.transactionAddress) {
    lines.push(bold("Transaction", formatAddress(op.transactionAddress, display)));
  }
  if (op.proposalAddress) {
    lines.push(bold("Proposal", formatAddress(op.proposalAddress, display)));
  }

  // Operation-specific details
  appendOperationDetails(lines, op.operation, display);

  // Transaction signature with Solscan link
  const sig = escapeHtml(op.signature);
  lines.push(bold("Tx", `<a href="https://solscan.io/tx/${sig}">${sig}</a>`));

  if (display.showTimestamps && op.blockTime) {
    lines.push(bold("Time", escapeHtml(formatTimestamp(op.blockTime))));
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Batch message building
// ---------------------------------------------------------------------------

const MAX_CHARS_PER_MESSAGE = 4096;
const OPERATION_SEPARATOR = "\n\n";
const TRUNCATION_MARKER = "\n…";

// Drop trailing lines until the text fits; every rendered line closes its own
// HTML tags, so cutting at a newline never leaves an unclosed tag
function truncateToLimit(text: string): string {
  if (text.length <= MAX_CHARS_PER_MESSAGE) return text;
  const cut = text.lastIndexOf("\n", MAX_CHARS_PER_MESSAGE - TRUNCATION_MARKER.length);
  return text.slice(0, cut) + TRUNCATION_MARKER;
}

export function buildBatchMessages(
  ops: readonly DetectedOperation[],
  display: DisplayConfig,
): string[] {
  if (ops.length === 0) return [];

  const messages: string[] = [];
  let current = "";
  for (const op of ops) {
    const text = truncateToLimit(buildMessage(op, display));
    if (current === "") {
      current = text;
    } else if (current.length + OPERATION_SEPARATOR.length + text.length <= MAX_CHARS_PER_MESSAGE) {
      current += OPERATION_SEPARATOR + text;
    } else {
      messages.push(current);
      current = text;
    }
  }
  messages.push(current);
  return messages;
}

function appendOperationDetails(
  lines: string[],
  operation: SquadsOperation,
  display: DisplayConfig,
): void {
  switch (operation.kind) {
    case "config_transaction_create": {
      if (operation.actions.length > 0) {
        const actionLines = operation.actions.map(
          (a) => `• ${escapeHtml(configChangeDescription(a))}`,
        );
        lines.push(`<b>Config Actions:</b>\n${actionLines.join("\n")}`);
      }
      break;
    }

    case "multisig_create": {
      const memberLines = operation.members.map(
        (m) =>
          `• ${formatAddress(m.key, display)} (${escapeHtml(permissionLabels(m.permissions).join(", "))})`,
      );
      const authority = operation.configAuthority
        ? formatAddress(operation.configAuthority, display)
        : "None (autonomous)";
      lines.push(bold("Threshold", escapeHtml(String(operation.threshold))));
      lines.push(bold("Config Authority", authority));
      lines.push(`<b>Members:</b>\n${memberLines.join("\n")}`);
      break;
    }

    case "multisig_add_member": {
      const perms = permissionLabels(operation.newMember.permissions).join(", ");
      lines.push(bold("New Member", formatAddress(operation.newMember.key, display)));
      lines.push(bold("Permissions", escapeHtml(perms)));
      break;
    }

    case "multisig_remove_member":
      lines.push(bold("Removed Member", formatAddress(operation.oldMember, display)));
      break;

    case "multisig_change_threshold":
      lines.push(bold("New Threshold", escapeHtml(String(operation.newThreshold))));
      break;

    case "multisig_set_time_lock":
      lines.push(bold("Time Lock", escapeHtml(`${operation.timeLock}s`)));
      break;

    case "multisig_set_config_authority":
      lines.push(
        bold("New Config Authority", formatAddress(operation.configAuthority, display)),
      );
      break;

    case "multisig_set_rent_collector": {
      const value = operation.rentCollector
        ? formatAddress(operation.rentCollector, display)
        : "None (removed)";
      lines.push(bold("Rent Collector", value));
      break;
    }

    case "multisig_add_spending_limit":
      lines.push(bold("Amount", escapeHtml(String(operation.amount))));
      lines.push(bold("Mint", formatAddress(operation.mint, display)));
      lines.push(bold("Vault", escapeHtml(String(operation.vaultIndex))));
      break;

    case "spending_limit_use":
      lines.push(
        bold(
          "Amount",
          escapeHtml(`${operation.amount} (decimals: ${operation.decimals})`),
        ),
      );
      break;

    case "proposal_create":
      if (operation.draft) {
        lines.push(bold("Status", "Draft"));
      }
      break;

    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Channel
// ---------------------------------------------------------------------------

export interface TelegramConfig {
  readonly botToken: string;
  readonly chatId: string;
}

export function fromEnv(env: Env): NotificationChannel | undefined {
  const botToken = env.TELEGRAM_BOT_TOKEN || undefined;
  const chatId = env.TELEGRAM_CHAT_ID || undefined;
  if (!botToken && !chatId) return undefined;
  if (!botToken || !chatId) {
    throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set together");
  }

  const config: TelegramConfig = { botToken, chatId };
  return {
    name: "telegram",
    sendBatchNotification: (ops, display) =>
      sendBatchNotification(ops, config, display),
  };
}

// ---------------------------------------------------------------------------
// Send notification
// ---------------------------------------------------------------------------

export async function sendBatchNotification(
  ops: readonly DetectedOperation[],
  telegram: TelegramConfig,
  display: DisplayConfig,
): Promise<void> {
  const messages = buildBatchMessages(ops, display);
  const url = `https://api.telegram.org/bot${telegram.botToken}/sendMessage`;

  for (const text of messages) {
    const body = JSON.stringify({
      chat_id: telegram.chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
    await postJsonWithRetry(url, body, "telegram");
  }
}

