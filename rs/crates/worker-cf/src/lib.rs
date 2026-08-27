mod config;

use std::collections::HashSet;
use std::time::Duration;

use futures::future;
use multisig_monitor_core::{
    error::MonitorError,
    log::{LogLevel, log_json},
    notification::{self, OutboundRequest},
    squads, webhook,
};
use worker::*;

#[event(fetch)]
async fn main(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    console_error_panic_hook::set_once();

    Router::new()
        .post_async("/webhook", handle_webhook)
        .get_async("/health", |_, ctx| async move {
            match config::from_env(&ctx.env) {
                Ok(_) => Response::from_json(&serde_json::json!({ "status": "ok" })),
                Err(e) => {
                    let body = serde_json::json!({ "status": "error", "message": e.to_string() });
                    Ok(Response::from_json(&body)?.with_status(500))
                }
            }
        })
        .run(req, env)
        .await
}

async fn handle_webhook(mut req: Request, ctx: RouteContext<()>) -> Result<Response> {
    let config = config::from_env(&ctx.env).map_err(to_worker_err)?;

    let auth_header = req.headers().get("Authorization").ok().flatten();
    if webhook::validate_auth(auth_header.as_deref(), &config.helius_auth_token).is_err() {
        return Response::error("unauthorized", 401);
    }

    const MAX_BODY_SIZE: usize = 5 * 1024 * 1024; // 5 MB
    if let Some(cl) = req.headers().get("content-length").ok().flatten()
        && cl.parse::<usize>().unwrap_or(0) > MAX_BODY_SIZE
    {
        return Response::error("payload too large", 413);
    }

    let body = req.text().await?;
    if body.len() > MAX_BODY_SIZE {
        return Response::error("payload too large", 413);
    }
    let transactions = webhook::parse_payload(&body).map_err(to_worker_err)?;
    let operations =
        squads::extract_operations(&transactions, &config.multisig_addresses, &config.filter);

    // Dedup by signature
    let mut seen = HashSet::new();
    let deduped: Vec<_> = operations
        .into_iter()
        .filter(|op| seen.insert(op.signature.clone()))
        .collect();

    if let Some(json) = log_json(
        LogLevel::Info,
        config.log_level,
        "webhook processed",
        Some(serde_json::json!({
            "transactions": transactions.len(),
            "operations": deduped.len(),
        })),
    ) {
        console_log!("{json}");
    }

    // Build every enabled channel's requests and send them independently
    let requests = notification::build_requests(&deduped, &config).map_err(to_worker_err)?;
    let send_futures = requests.into_iter().map(|request| async move {
        let channel = request.channel;
        (channel, send_request(request).await)
    });
    let results = future::join_all(send_futures).await;
    for (channel, result) in results {
        if let Err(e) = result
            && let Some(json) = log_json(
                LogLevel::Error,
                config.log_level,
                "notification failed",
                Some(serde_json::json!({ "channel": channel, "error": e.to_string() })),
            )
        {
            console_error!("{json}");
        }
    }

    Response::ok("ok")
}

async fn post_json(url: &str, body: &str) -> std::result::Result<Response, MonitorError> {
    let headers = Headers::new();
    headers
        .set("Content-Type", "application/json")
        .map_err(|e| MonitorError::Platform(e.to_string()))?;
    let req = Request::new_with_init(
        url,
        RequestInit::new()
            .with_method(Method::Post)
            .with_headers(headers)
            .with_body(Some(wasm_bindgen::JsValue::from_str(body))),
    )
    .map_err(|e| MonitorError::Platform(e.to_string()))?;
    Fetch::Request(req)
        .send()
        .await
        .map_err(|e| MonitorError::Platform(e.to_string()))
}

// POST with a single retry on transient errors, honoring Retry-After
async fn send_request(request: OutboundRequest) -> std::result::Result<(), MonitorError> {
    let mut resp = post_json(&request.url, &request.body).await?;
    let status = resp.status_code();
    if (200..300).contains(&status) {
        return Ok(());
    }

    if status == 429 || status >= 500 {
        let retry_after = resp.headers().get("Retry-After").ok().flatten();
        let resp_body = resp.text().await.unwrap_or_default();
        let delay = notification::retry_delay_ms(retry_after.as_deref(), &resp_body);
        Delay::from(Duration::from_millis(delay)).await;

        let retry = post_json(&request.url, &request.body).await?;
        let retry_status = retry.status_code();
        if !(200..300).contains(&retry_status) {
            return Err(MonitorError::ChannelSend {
                channel: request.channel.to_string(),
                status: retry_status,
            });
        }
        return Ok(());
    }

    Err(MonitorError::ChannelSend {
        channel: request.channel.to_string(),
        status,
    })
}

fn to_worker_err(e: MonitorError) -> Error {
    Error::RustError(e.to_string())
}
