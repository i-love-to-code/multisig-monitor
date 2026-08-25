import { loadConfig, type Config, type Env } from "./config.js";
import { logError, logInfo, setLogLevel } from "./log.js";
import { extractOperations, type DetectedOperation } from "./squads/index.js";
import { parsePayload, validateAuth } from "./webhook.js";

export async function handleWebhook(
  request: Request,
  env: Env,
): Promise<Response> {
  let appConfig;
  try {
    appConfig = loadConfig(env);
    setLogLevel(appConfig.logLevel);
  } catch (e) {
    logError("config load failed", { error: String(e) });
    return new Response("internal error", { status: 500 });
  }

  const authHeader = request.headers.get("Authorization");
  if (!validateAuth(authHeader, appConfig.heliusAuthToken)) {
    return new Response("unauthorized", { status: 401 });
  }

  const MAX_BODY_SIZE = 5 * 1024 * 1024; // 5 MB
  const contentLength = request.headers.get("content-length");
  if (contentLength && parseInt(contentLength, 10) > MAX_BODY_SIZE) {
    return new Response("payload too large", { status: 413 });
  }

  let body: string;
  try {
    body = await request.text();
  } catch {
    return new Response("bad request", { status: 400 });
  }

  if (body.length > MAX_BODY_SIZE) {
    return new Response("payload too large", { status: 413 });
  }

  let transactions;
  try {
    transactions = parsePayload(body);
  } catch (e) {
    logError("payload parse failed", { error: String(e) });
    return new Response("bad request", { status: 400 });
  }

  const operations = await extractOperations(
    transactions,
    [...appConfig.multisigAddresses],
    appConfig.filter,
  );

  // Dedup by signature (Helius can include duplicates in one batch)
  const seen = new Set<string>();
  const deduped = operations.filter((op) => {
    if (seen.has(op.signature)) return false;
    seen.add(op.signature);
    return true;
  });

  logInfo("webhook processed", {
    transactions: transactions.length,
    operations: operations.length,
    deduped: deduped.length,
  });

  await dispatchNotifications(deduped, appConfig);

  return new Response("ok");
}

export async function dispatchNotifications(
  ops: readonly DetectedOperation[],
  config: Config,
): Promise<void> {
  if (ops.length === 0) return;

  const results = await Promise.allSettled(
    config.channels.map((channel) =>
      channel.sendBatchNotification(ops, config.display),
    ),
  );
  results.forEach((result, i) => {
    if (result.status === "rejected") {
      logError("notification failed", {
        channel: config.channels[i]?.name,
        error: String(result.reason),
      });
    }
  });
}

export function handleHealth(env: Env): Response {
  try {
    loadConfig(env);
    return new Response(JSON.stringify({ status: "ok" }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (e) {
    return new Response(
      JSON.stringify({ status: "error", message: String(e) }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
}
