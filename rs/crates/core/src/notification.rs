use crate::{config::Config, error::MonitorError, squads::types::DetectedOperation};

/// One HTTP request a worker should send to deliver notifications.
///
/// Core builds these from each enabled channel's own config; the worker
/// binaries own the transport (Fetch on Cloudflare, reqwest on Lambda) and
/// send each request independently so one failure cannot block the rest.
#[derive(Debug, Clone)]
pub struct OutboundRequest {
    pub channel: &'static str,
    pub url: String,
    pub body: String,
}

/// Builds the outbound requests for every enabled notification channel.
pub fn build_requests(
    ops: &[DetectedOperation],
    config: &Config,
) -> Result<Vec<OutboundRequest>, MonitorError> {
    if ops.is_empty() {
        return Ok(vec![]);
    }

    let mut requests = Vec::new();

    if let Some(ref slack) = config.slack {
        // Group operations by destination webhook URL, preserving batch order
        let mut groups: Vec<(&str, Vec<DetectedOperation>)> = Vec::new();
        for op in ops {
            let url = slack
                .routes
                .get(&op.multisig)
                .map(|s| s.as_str())
                .unwrap_or(&slack.webhook_url);
            match groups.iter_mut().find(|(u, _)| *u == url) {
                Some((_, group)) => group.push(op.clone()),
                None => groups.push((url, vec![op.clone()])),
            }
        }
        for (url, group) in groups {
            for body in crate::slack::serialize_batch_payloads(&group, &config.display)? {
                requests.push(OutboundRequest {
                    channel: "slack",
                    url: url.to_string(),
                    body,
                });
            }
        }
    }

    if let Some(ref telegram) = config.telegram {
        let url = format!(
            "https://api.telegram.org/bot{}/sendMessage",
            telegram.bot_token
        );
        for body in
            crate::telegram::serialize_send_bodies(ops, &telegram.chat_id, &config.display)?
        {
            requests.push(OutboundRequest {
                channel: "telegram",
                url: url.clone(),
                body,
            });
        }
    }

    Ok(requests)
}

const DEFAULT_RETRY_DELAY_MS: u64 = 1000;
// Cap the retry delay: this sleep happens inside the webhook request, so an
// unbounded Retry-After would stall the response to Helius
const MAX_RETRY_DELAY_MS: u64 = 10_000;

/// Delay before the single retry of a transient failure, honoring a
/// Retry-After header value or a Telegram-style `parameters.retry_after`
/// body field, capped so an in-request sleep stays bounded.
pub fn retry_delay_ms(retry_after_header: Option<&str>, body: &str) -> u64 {
    let mut seconds = retry_after_header
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(0);
    if seconds == 0 {
        seconds = serde_json::from_str::<serde_json::Value>(body)
            .ok()
            .and_then(|v| v["parameters"]["retry_after"].as_u64())
            .unwrap_or(0);
    }
    if seconds == 0 {
        DEFAULT_RETRY_DELAY_MS
    } else {
        (seconds * 1000).min(MAX_RETRY_DELAY_MS)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::EnvReader;
    use crate::squads::types::SquadsOperation;
    use std::collections::HashMap;

    struct MockEnv {
        vars: HashMap<String, String>,
    }

    impl EnvReader for MockEnv {
        fn get_var(&self, name: &str) -> Result<String, MonitorError> {
            self.vars
                .get(name)
                .cloned()
                .ok_or_else(|| MonitorError::Config(format!("{name} not set")))
        }

        fn get_optional(&self, name: &str) -> Option<String> {
            self.vars.get(name).cloned()
        }
    }

    fn make_config(extra: &[(&str, &str)]) -> Config {
        let mut vars: HashMap<String, String> = [
            ("MULTISIG_ADDRESSES", "addr1,addr2"),
            ("HELIUS_AUTH_TOKEN", "tok"),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        for (k, v) in extra {
            vars.insert(k.to_string(), v.to_string());
        }
        Config::from_reader(&MockEnv { vars }).unwrap()
    }

    fn make_op(multisig: &str) -> DetectedOperation {
        DetectedOperation {
            signature: "5nNtjezQMYBHvgSQmoRmJPiXGsPAWmJPoGSa64xanqrauogiVzFyGQhKeFataHGXq51jR2hjbzNTkPUpP787HAmL".to_string(),
            multisig: multisig.to_string(),
            member: "9xKzmR2pLn4sHj7wBcDfAe8qYt6vXkZ3nPo1uWr5mQjS".to_string(),
            transaction_address: None,
            proposal_address: None,
            operation: SquadsOperation::ProposalApprove,
            block_time: None,
        }
    }

    #[test]
    fn builds_requests_for_both_channels() {
        let config = make_config(&[
            ("SLACK_WEBHOOK_URL", "https://hooks.slack.com/test"),
            ("TELEGRAM_BOT_TOKEN", "123456:ABC-DEF"),
            ("TELEGRAM_CHAT_ID", "-1001234567890"),
        ]);
        let requests = build_requests(&[make_op("addr1")], &config).unwrap();
        let urls: Vec<_> = requests.iter().map(|r| r.url.as_str()).collect();
        assert!(urls.contains(&"https://hooks.slack.com/test"));
        assert!(
            urls.contains(&"https://api.telegram.org/bot123456:ABC-DEF/sendMessage")
        );
        assert!(requests.iter().any(|r| r.channel == "slack"));
        assert!(requests.iter().any(|r| r.channel == "telegram"));
    }

    #[test]
    fn builds_only_telegram_requests_when_slack_unconfigured() {
        let config = make_config(&[
            ("TELEGRAM_BOT_TOKEN", "123456:ABC-DEF"),
            ("TELEGRAM_CHAT_ID", "-1001234567890"),
        ]);
        let requests = build_requests(&[make_op("addr1")], &config).unwrap();
        assert!(!requests.is_empty());
        assert!(requests.iter().all(|r| r.channel == "telegram"));
    }

    #[test]
    fn groups_slack_requests_per_route() {
        let config = make_config(&[
            ("SLACK_WEBHOOK_URL", "https://hooks.slack.com/default"),
            ("MULTISIG_ROUTES", "addr2:https://hooks.slack.com/routed"),
        ]);
        let requests =
            build_requests(&[make_op("addr1"), make_op("addr2")], &config).unwrap();
        let urls: Vec<_> = requests.iter().map(|r| r.url.as_str()).collect();
        assert!(urls.contains(&"https://hooks.slack.com/default"));
        assert!(urls.contains(&"https://hooks.slack.com/routed"));
        assert_eq!(requests.len(), 2);
    }

    #[test]
    fn no_requests_for_empty_ops() {
        let config = make_config(&[("SLACK_WEBHOOK_URL", "https://hooks.slack.com/test")]);
        assert!(build_requests(&[], &config).unwrap().is_empty());
    }

    #[test]
    fn retry_delay_defaults_to_one_second() {
        assert_eq!(retry_delay_ms(None, ""), 1000);
        assert_eq!(retry_delay_ms(None, "not json"), 1000);
    }

    #[test]
    fn retry_delay_honors_header() {
        assert_eq!(retry_delay_ms(Some("3"), ""), 3000);
    }

    #[test]
    fn retry_delay_honors_telegram_body_parameter() {
        assert_eq!(
            retry_delay_ms(None, r#"{"ok":false,"parameters":{"retry_after":5}}"#),
            5000
        );
    }

    #[test]
    fn retry_delay_is_capped() {
        assert_eq!(retry_delay_ms(Some("60"), ""), 10_000);
    }
}
