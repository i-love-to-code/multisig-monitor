use crate::error::MonitorError;
use crate::filter::{NotificationFilter, parse_comma_list};
use crate::log::{DisplayConfig, LogLevel, parse_bool, parse_log_level};
use crate::slack::SlackConfig;
use crate::telegram::TelegramConfig;

/// Abstraction over platform-specific environment variable access.
///
/// Cloudflare Workers use `worker::Env::var()` / `secret()`, while Lambda
/// and other native targets use `std::env::var()`. Implementing this trait
/// for each platform lets `Config::from_reader` contain the shared parsing
/// logic exactly once.
pub trait EnvReader {
    fn get_var(&self, name: &str) -> Result<String, MonitorError>;
    fn get_optional(&self, name: &str) -> Option<String>;
}

#[derive(Debug, Clone)]
pub struct Config {
    pub multisig_addresses: Vec<String>,
    pub helius_auth_token: String,
    pub slack: Option<SlackConfig>,
    pub telegram: Option<TelegramConfig>,
    pub filter: NotificationFilter,
    pub display: DisplayConfig,
    pub log_level: LogLevel,
}

impl Config {
    pub fn from_reader(reader: &impl EnvReader) -> Result<Self, MonitorError> {
        let addresses_raw = reader.get_var("MULTISIG_ADDRESSES")?;
        let multisig_addresses = parse_comma_list(&addresses_raw);
        if multisig_addresses.is_empty() {
            return Err(MonitorError::Config(
                "MULTISIG_ADDRESSES is required".to_string(),
            ));
        }

        let helius_auth_token = reader.get_var("HELIUS_AUTH_TOKEN")?;

        // Each channel parses and validates its own portion of the env; None
        // means that channel is not configured
        let slack = SlackConfig::from_reader(reader)?;
        let telegram = TelegramConfig::from_reader(reader)?;
        if slack.is_none() && telegram.is_none() {
            return Err(MonitorError::Config(
                "at least one notification channel is required: set SLACK_WEBHOOK_URL or TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID"
                    .to_string(),
            ));
        }

        let instruction_types = reader
            .get_optional("INSTRUCTION_TYPES")
            .map(|v| parse_comma_list(&v))
            .unwrap_or_default();

        let config_types = reader
            .get_optional("CONFIG_TYPES")
            .map(|v| parse_comma_list(&v))
            .unwrap_or_default();

        let filter = NotificationFilter {
            instruction_types,
            config_types,
        };
        filter.validate()?;

        let display = DisplayConfig {
            show_permissions: reader
                .get_optional("SHOW_PERMISSIONS")
                .map(|v| parse_bool(&v))
                .unwrap_or(false),
            show_timestamps: reader
                .get_optional("SHOW_TIMESTAMPS")
                .map(|v| parse_bool(&v))
                .unwrap_or(false),
            truncate_addresses: reader
                .get_optional("TRUNCATE_ADDRESSES")
                .map(|v| parse_bool(&v))
                .unwrap_or(false),
        };

        let log_level = reader
            .get_optional("LOG_LEVEL")
            .map(|v| parse_log_level(&v))
            .unwrap_or(LogLevel::Error);

        Ok(Config {
            multisig_addresses,
            helius_auth_token,
            slack,
            telegram,
            filter,
            display,
            log_level,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    struct MockEnv {
        vars: HashMap<String, String>,
    }

    impl MockEnv {
        fn new(vars: &[(&str, &str)]) -> Self {
            Self {
                vars: vars
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect(),
            }
        }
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

    fn minimal_env() -> MockEnv {
        MockEnv::new(&[
            ("MULTISIG_ADDRESSES", "addr1,addr2"),
            ("HELIUS_AUTH_TOKEN", "token123"),
            ("SLACK_WEBHOOK_URL", "https://hooks.slack.com/test"),
        ])
    }

    #[test]
    fn from_reader_minimal_config() {
        let env = minimal_env();
        let config = Config::from_reader(&env).unwrap();
        assert_eq!(config.multisig_addresses, vec!["addr1", "addr2"]);
        assert_eq!(config.helius_auth_token, "token123");
        assert_eq!(config.log_level, LogLevel::Error);
        assert!(!config.display.show_permissions);
        let slack = config.slack.expect("slack channel enabled");
        assert_eq!(slack.webhook_url, "https://hooks.slack.com/test");
        assert!(slack.routes.is_empty());
        assert!(config.telegram.is_none());
    }

    #[test]
    fn from_reader_with_optional_fields() {
        let env = MockEnv::new(&[
            ("MULTISIG_ADDRESSES", "addr1"),
            ("HELIUS_AUTH_TOKEN", "tok"),
            ("SLACK_WEBHOOK_URL", "https://hooks.slack.com/test"),
            ("SHOW_PERMISSIONS", "true"),
            ("LOG_LEVEL", "debug"),
            ("MULTISIG_ROUTES", "addr1:https://other.slack.com/hook"),
        ]);
        let config = Config::from_reader(&env).unwrap();
        assert!(config.display.show_permissions);
        assert_eq!(config.log_level, LogLevel::Debug);
        let slack = config.slack.expect("slack channel enabled");
        assert_eq!(slack.routes["addr1"], "https://other.slack.com/hook");
        assert_eq!(slack.webhook_url, "https://hooks.slack.com/test");
    }

    #[test]
    fn from_reader_telegram_only() {
        let env = MockEnv::new(&[
            ("MULTISIG_ADDRESSES", "addr1"),
            ("HELIUS_AUTH_TOKEN", "tok"),
            ("TELEGRAM_BOT_TOKEN", "123456:ABC-DEF"),
            ("TELEGRAM_CHAT_ID", "-1001234567890"),
        ]);
        let config = Config::from_reader(&env).unwrap();
        assert!(config.slack.is_none());
        let telegram = config.telegram.expect("telegram channel enabled");
        assert_eq!(telegram.bot_token, "123456:ABC-DEF");
        assert_eq!(telegram.chat_id, "-1001234567890");
    }

    #[test]
    fn from_reader_both_channels() {
        let env = MockEnv::new(&[
            ("MULTISIG_ADDRESSES", "addr1"),
            ("HELIUS_AUTH_TOKEN", "tok"),
            ("SLACK_WEBHOOK_URL", "https://hooks.slack.com/test"),
            ("TELEGRAM_BOT_TOKEN", "123456:ABC-DEF"),
            ("TELEGRAM_CHAT_ID", "-1001234567890"),
        ]);
        let config = Config::from_reader(&env).unwrap();
        assert!(config.slack.is_some());
        assert!(config.telegram.is_some());
    }

    #[test]
    fn from_reader_no_channel_errors() {
        let env = MockEnv::new(&[
            ("MULTISIG_ADDRESSES", "addr1"),
            ("HELIUS_AUTH_TOKEN", "tok"),
        ]);
        let err = Config::from_reader(&env).unwrap_err();
        assert!(err.to_string().contains("at least one notification channel"));
    }

    #[test]
    fn from_reader_half_telegram_errors() {
        let env = MockEnv::new(&[
            ("MULTISIG_ADDRESSES", "addr1"),
            ("HELIUS_AUTH_TOKEN", "tok"),
            ("TELEGRAM_BOT_TOKEN", "123456:ABC-DEF"),
        ]);
        let err = Config::from_reader(&env).unwrap_err();
        assert!(
            err.to_string()
                .contains("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set together")
        );
    }

    #[test]
    fn from_reader_routes_without_slack_url_errors() {
        let env = MockEnv::new(&[
            ("MULTISIG_ADDRESSES", "addr1"),
            ("HELIUS_AUTH_TOKEN", "tok"),
            ("TELEGRAM_BOT_TOKEN", "123456:ABC-DEF"),
            ("TELEGRAM_CHAT_ID", "-1001234567890"),
            ("MULTISIG_ROUTES", "addr1:https://other.slack.com/hook"),
        ]);
        let err = Config::from_reader(&env).unwrap_err();
        assert!(
            err.to_string()
                .contains("MULTISIG_ROUTES requires SLACK_WEBHOOK_URL to be set")
        );
    }

    #[test]
    fn from_reader_empty_strings_are_unset() {
        let env = MockEnv::new(&[
            ("MULTISIG_ADDRESSES", "addr1"),
            ("HELIUS_AUTH_TOKEN", "tok"),
            ("SLACK_WEBHOOK_URL", "https://hooks.slack.com/test"),
            ("TELEGRAM_BOT_TOKEN", ""),
            ("TELEGRAM_CHAT_ID", ""),
        ]);
        let config = Config::from_reader(&env).unwrap();
        assert!(config.telegram.is_none());
    }

    #[test]
    fn from_reader_missing_required_field() {
        let env = MockEnv::new(&[("MULTISIG_ADDRESSES", "addr1")]);
        let err = Config::from_reader(&env).unwrap_err();
        assert!(err.to_string().contains("HELIUS_AUTH_TOKEN"));
    }

    #[test]
    fn from_reader_empty_addresses() {
        let env = MockEnv::new(&[
            ("MULTISIG_ADDRESSES", ""),
            ("HELIUS_AUTH_TOKEN", "tok"),
            ("SLACK_WEBHOOK_URL", "url"),
        ]);
        let err = Config::from_reader(&env).unwrap_err();
        assert!(err.to_string().contains("MULTISIG_ADDRESSES is required"));
    }

}
