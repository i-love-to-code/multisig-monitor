import type { NotificationChannel } from "./channel.js";
import { NotificationFilter, parseCommaList, validateFilter } from "./filter.js";
import { type LogLevel, parseLogLevel } from "./log.js";
import * as slack from "./slack.js";
import * as telegram from "./telegram.js";

export interface DisplayConfig {
  readonly showPermissions: boolean;
  readonly showTimestamps: boolean;
  readonly truncateAddresses: boolean;
  // Human-readable names keyed by multisig address, shown as a "Vault" line
  readonly multisigNames?: ReadonlyMap<string, string>;
}

export interface Config {
  readonly multisigAddresses: readonly string[];
  readonly heliusAuthToken: string;
  readonly channels: readonly NotificationChannel[];
  readonly filter: NotificationFilter;
  readonly display: DisplayConfig;
  readonly logLevel: LogLevel;
}

export interface Env {
  readonly MULTISIG_ADDRESSES?: string;
  readonly HELIUS_AUTH_TOKEN?: string;
  readonly SLACK_WEBHOOK_URL?: string;
  readonly TELEGRAM_BOT_TOKEN?: string;
  readonly TELEGRAM_CHAT_ID?: string;
  readonly INSTRUCTION_TYPES?: string;
  readonly CONFIG_TYPES?: string;
  readonly SHOW_PERMISSIONS?: string;
  readonly SHOW_TIMESTAMPS?: string;
  readonly TRUNCATE_ADDRESSES?: string;
  readonly LOG_LEVEL?: string;
  readonly MULTISIG_ROUTES?: string;
}

// Each channel module owns parsing and validating its portion of the env; a
// factory returns undefined when its channel is not configured
const channelFactories = [slack.fromEnv, telegram.fromEnv];

// Entries are ADDRESS or ADDRESS=Name, separated by commas, or one per line
// (which lets names contain commas)
function parseMultisigs(raw: string): { addresses: string[]; names: Map<string, string> } {
  const addresses: string[] = [];
  const names = new Map<string, string>();
  const trimmed = raw.trim();
  for (const entry of trimmed.split(trimmed.includes("\n") ? "\n" : ",")) {
    const sep = entry.indexOf("=");
    const address = (sep === -1 ? entry : entry.slice(0, sep)).trim();
    if (!address) continue;
    addresses.push(address);
    const name = sep === -1 ? "" : entry.slice(sep + 1).trim();
    if (name) names.set(address, name);
  }
  return { addresses, names };
}

function parseBool(value: string | undefined): boolean {
  return value?.toLowerCase() === "true";
}

export function loadConfig(env: Env): Config {
  const { addresses: multisigAddresses, names: multisigNames } = parseMultisigs(
    env.MULTISIG_ADDRESSES ?? "",
  );
  if (multisigAddresses.length === 0) {
    throw new Error("MULTISIG_ADDRESSES is required");
  }

  const heliusAuthToken = env.HELIUS_AUTH_TOKEN;
  if (!heliusAuthToken) {
    throw new Error("HELIUS_AUTH_TOKEN is required");
  }

  const channels = channelFactories
    .map((fromEnv) => fromEnv(env))
    .filter((channel) => channel !== undefined);
  if (channels.length === 0) {
    throw new Error(
      "at least one notification channel is required: set SLACK_WEBHOOK_URL or TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID",
    );
  }

  const filter: NotificationFilter = {
    instructionTypes: parseCommaList(env.INSTRUCTION_TYPES ?? ""),
    configTypes: parseCommaList(env.CONFIG_TYPES ?? ""),
  };
  validateFilter(filter);

  const display: DisplayConfig = {
    showPermissions: parseBool(env.SHOW_PERMISSIONS),
    showTimestamps: parseBool(env.SHOW_TIMESTAMPS),
    truncateAddresses: parseBool(env.TRUNCATE_ADDRESSES),
    multisigNames,
  };

  const logLevel = parseLogLevel(env.LOG_LEVEL);

  return { multisigAddresses, heliusAuthToken, channels, filter, display, logLevel };
}
