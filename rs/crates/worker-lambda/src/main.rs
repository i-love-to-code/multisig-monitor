mod config;

use std::collections::HashSet;

use futures::future;
use lambda_http::{Body, Request, Response, run, service_fn};
use multisig_monitor_core::{
    log::{LogLevel, log_json},
    notification::{self, OutboundRequest},
    squads, webhook,
};
use tokio::time::{Duration, sleep};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<(), lambda_runtime::Error> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .without_time()
        .init();

    run(service_fn(handler)).await
}

async fn handler(req: Request) -> Result<Response<Body>, lambda_runtime::Error> {
    let (parts, body) = req.into_parts();

    // Route based on path + method
    let path = parts.uri.path();
    let method = parts.method.as_str();

    match (method, path) {
        ("GET", "/health") => match config::from_env() {
            Ok(_) => Ok(Response::builder()
                .status(200)
                .header("Content-Type", "application/json")
                .body(Body::Text(r#"{"status":"ok"}"#.to_string()))?),
            Err(e) => Ok(Response::builder()
                .status(500)
                .header("Content-Type", "application/json")
                .body(Body::Text(
                    serde_json::json!({ "status": "error", "message": e.to_string() }).to_string(),
                ))?),
        },

        ("POST", "/webhook") => {
            let config = config::from_env()?;
            handle_webhook(&parts.headers, body, &config).await
        }

        _ => Ok(Response::builder()
            .status(404)
            .body(Body::Text("not found".to_string()))?),
    }
}

async fn handle_webhook(
    headers: &lambda_http::http::HeaderMap,
    body: Body,
    config: &config::Config,
) -> Result<Response<Body>, lambda_runtime::Error> {
    // Validate auth
    let auth_header = headers.get("Authorization").and_then(|v| v.to_str().ok());

    if let Err(e) = webhook::validate_auth(auth_header, &config.helius_auth_token) {
        if let Some(json) = log_json(
            LogLevel::Error,
            config.log_level,
            "auth failed",
            Some(serde_json::json!({ "error": e.to_string() })),
        ) {
            eprintln!("{json}");
        }
        return Ok(Response::builder()
            .status(401)
            .body(Body::Text("unauthorized".to_string()))?);
    }

    // Parse body
    const MAX_BODY_SIZE: usize = 5 * 1024 * 1024; // 5 MB
    let body_str = match body {
        Body::Text(s) => s,
        Body::Binary(b) => String::from_utf8(b)?,
        Body::Empty => String::new(),
    };
    if body_str.len() > MAX_BODY_SIZE {
        return Ok(Response::builder()
            .status(413)
            .body(Body::Text("payload too large".to_string()))?);
    }

    let transactions = match webhook::parse_payload(&body_str) {
        Ok(txs) => txs,
        Err(e) => {
            if let Some(json) = log_json(
                LogLevel::Error,
                config.log_level,
                "payload parse failed",
                Some(serde_json::json!({ "error": e.to_string() })),
            ) {
                eprintln!("{json}");
            }
            return Ok(Response::builder()
                .status(400)
                .body(Body::Text(format!("bad request: {e}")))?);
        }
    };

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
        println!("{json}");
    }

    // Build every enabled channel's requests and send them independently
    let requests = notification::build_requests(&deduped, config)?;
    let client = reqwest::Client::new();
    let send_futures = requests.into_iter().map(|request| {
        let client = &client;
        async move {
            let channel = request.channel;
            (channel, send_request(client, request).await)
        }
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
            eprintln!("{json}");
        }
    }

    Ok(Response::builder()
        .status(200)
        .body(Body::Text("ok".to_string()))?)
}

// POST with a single retry on transient errors, honoring Retry-After
async fn send_request(
    client: &reqwest::Client,
    request: OutboundRequest,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let resp = client
        .post(&request.url)
        .header("Content-Type", "application/json")
        .body(request.body.clone())
        .send()
        .await?;

    let status = resp.status().as_u16();
    if (200..300).contains(&status) {
        return Ok(());
    }

    if status == 429 || status >= 500 {
        let retry_after = resp
            .headers()
            .get("Retry-After")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        let resp_body = resp.text().await.unwrap_or_default();
        let delay = notification::retry_delay_ms(retry_after.as_deref(), &resp_body);
        sleep(Duration::from_millis(delay)).await;

        let retry = client
            .post(&request.url)
            .header("Content-Type", "application/json")
            .body(request.body)
            .send()
            .await?;
        let retry_status = retry.status().as_u16();
        if !(200..300).contains(&retry_status) {
            return Err(format!(
                "{} returned status {retry_status} after retry",
                request.channel
            )
            .into());
        }
        return Ok(());
    }

    Err(format!("{} returned status {status}", request.channel).into())
}
