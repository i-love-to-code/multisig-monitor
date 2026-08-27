use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogLevel {
    Error,
    Info,
    Debug,
}

impl LogLevel {
    fn ordinal(self) -> u8 {
        match self {
            Self::Error => 0,
            Self::Info => 1,
            Self::Debug => 2,
        }
    }
}

pub fn parse_log_level(value: &str) -> LogLevel {
    match value.to_lowercase().as_str() {
        "info" => LogLevel::Info,
        "debug" => LogLevel::Debug,
        _ => LogLevel::Error,
    }
}

#[derive(Serialize)]
struct LogEntry<'a> {
    level: &'a str,
    msg: &'a str,
    #[serde(flatten)]
    fields: Option<serde_json::Value>,
}

fn should_log(level: LogLevel, current: LogLevel) -> bool {
    level.ordinal() <= current.ordinal()
}

fn level_str(level: LogLevel) -> &'static str {
    match level {
        LogLevel::Error => "error",
        LogLevel::Info => "info",
        LogLevel::Debug => "debug",
    }
}

pub fn log_json(
    level: LogLevel,
    current: LogLevel,
    msg: &str,
    fields: Option<serde_json::Value>,
) -> Option<String> {
    if !should_log(level, current) {
        return None;
    }
    let entry = LogEntry {
        level: level_str(level),
        msg,
        fields,
    };
    serde_json::to_string(&entry).ok()
}

#[derive(Debug, Clone, Default)]
pub struct DisplayConfig {
    pub show_permissions: bool,
    pub show_timestamps: bool,
    pub truncate_addresses: bool,
}

pub fn parse_bool(value: &str) -> bool {
    value.eq_ignore_ascii_case("true")
}

/// Formats a Unix timestamp as a "YYYY-MM-DD HH:MM UTC" string.
pub fn format_timestamp(block_time: i64) -> String {
    let total_secs = block_time;
    let secs_of_day = ((total_secs % 86400) + 86400) % 86400;
    let hh = secs_of_day / 3600;
    let mm = (secs_of_day % 3600) / 60;

    // Civil date from Unix days using the algorithm from Howard Hinnant
    let days = total_secs.div_euclid(86400) + 719468;
    let era = days.div_euclid(146097);
    let doe = days - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02} UTC")
}
