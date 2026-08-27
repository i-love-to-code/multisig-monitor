use crate::{
    config::EnvReader,
    error::MonitorError,
    log::{DisplayConfig, format_timestamp},
    squads::types::{DetectedOperation, SquadsOperation, truncate_address},
};

/// Configuration for the Telegram notification channel, parsed and validated
/// by this module so channel knowledge stays out of the shared config.
#[derive(Debug, Clone)]
pub struct TelegramConfig {
    pub bot_token: String,
    pub chat_id: String,
}

impl TelegramConfig {
    /// Returns None when Telegram is not configured. Setting only one of the
    /// two variables is a configuration error.
    pub fn from_reader(reader: &impl EnvReader) -> Result<Option<Self>, MonitorError> {
        let bot_token = reader
            .get_optional("TELEGRAM_BOT_TOKEN")
            .filter(|v| !v.is_empty());
        let chat_id = reader
            .get_optional("TELEGRAM_CHAT_ID")
            .filter(|v| !v.is_empty());

        match (bot_token, chat_id) {
            (Some(bot_token), Some(chat_id)) => Ok(Some(Self { bot_token, chat_id })),
            (None, None) => Ok(None),
            _ => Err(MonitorError::Config(
                "TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set together".to_string(),
            )),
        }
    }
}

const MAX_CHARS_PER_MESSAGE: usize = 4096;
const OPERATION_SEPARATOR: &str = "\n\n";
const TRUNCATION_MARKER: &str = "\n…";

/// Escapes text for Telegram HTML parse mode, including attribute context.
pub fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

fn bold(label: &str, value: &str) -> String {
    format!("<b>{}:</b> {}", escape_html(label), value)
}

fn format_address(address: &str, display: &DisplayConfig) -> String {
    if display.truncate_addresses {
        format!(
            "{} <code>{}</code>",
            escape_html(&truncate_address(address)),
            escape_html(address)
        )
    } else {
        format!("<code>{}</code>", escape_html(address))
    }
}

/// Builds one HTML-formatted Telegram message for a detected operation.
pub fn build_message(op: &DetectedOperation, display: &DisplayConfig) -> String {
    let mut lines = vec![
        format!(
            "<b>{}</b>",
            escape_html(&format!(
                "{} {}",
                op.operation.emoji(),
                op.operation.display_name()
            ))
        ),
        bold("Multisig", &format_address(&op.multisig, display)),
        bold(
            op.operation.member_role(),
            &format_address(&op.member, display),
        ),
    ];

    // Transaction and proposal addresses for correlation
    if let Some(ref tx_addr) = op.transaction_address {
        lines.push(bold("Transaction", &format_address(tx_addr, display)));
    }
    if let Some(ref prop_addr) = op.proposal_address {
        lines.push(bold("Proposal", &format_address(prop_addr, display)));
    }

    // Operation-specific details
    append_operation_details(&mut lines, &op.operation, display);

    // Transaction signature with Solscan link
    let sig = escape_html(&op.signature);
    lines.push(bold(
        "Tx",
        &format!("<a href=\"https://solscan.io/tx/{sig}\">{sig}</a>"),
    ));

    if display.show_timestamps
        && let Some(bt) = op.block_time
    {
        lines.push(bold("Time", &escape_html(&format_timestamp(bt))));
    }

    lines.join("\n")
}

// Drop trailing lines until the text fits; every rendered line closes its own
// HTML tags, so cutting at a newline never leaves an unclosed tag
fn truncate_to_limit(text: String) -> String {
    if text.chars().count() <= MAX_CHARS_PER_MESSAGE {
        return text;
    }
    let limit = MAX_CHARS_PER_MESSAGE - TRUNCATION_MARKER.chars().count();
    let byte_limit = text
        .char_indices()
        .nth(limit)
        .map(|(i, _)| i)
        .unwrap_or(text.len());
    let cut = text[..byte_limit].rfind('\n').unwrap_or(byte_limit);
    format!("{}{}", &text[..cut], TRUNCATION_MARKER)
}

/// Builds one or more messages from a batch, chunked at Telegram's 4096-char
/// limit. A single operation that alone exceeds the limit is truncated at a
/// line boundary.
pub fn build_batch_messages(ops: &[DetectedOperation], display: &DisplayConfig) -> Vec<String> {
    if ops.is_empty() {
        return vec![];
    }

    let mut messages = Vec::new();
    let mut current = String::new();
    for op in ops {
        let text = truncate_to_limit(build_message(op, display));
        if current.is_empty() {
            current = text;
        } else if current.chars().count() + OPERATION_SEPARATOR.chars().count()
            + text.chars().count()
            <= MAX_CHARS_PER_MESSAGE
        {
            current.push_str(OPERATION_SEPARATOR);
            current.push_str(&text);
        } else {
            messages.push(std::mem::replace(&mut current, text));
        }
    }
    messages.push(current);
    messages
}

/// Serializes sendMessage request bodies ready for HTTP POST.
pub fn serialize_send_bodies(
    ops: &[DetectedOperation],
    chat_id: &str,
    display: &DisplayConfig,
) -> Result<Vec<String>, MonitorError> {
    build_batch_messages(ops, display)
        .into_iter()
        .map(|text| {
            serde_json::to_string(&serde_json::json!({
                "chat_id": chat_id,
                "text": text,
                "parse_mode": "HTML",
                "disable_web_page_preview": true,
            }))
            .map_err(|e| MonitorError::Serialization(e.to_string()))
        })
        .collect()
}

fn append_operation_details(
    lines: &mut Vec<String>,
    operation: &SquadsOperation,
    display: &DisplayConfig,
) {
    match operation {
        SquadsOperation::ConfigTransactionCreate { actions } if !actions.is_empty() => {
            let action_lines: Vec<String> = actions
                .iter()
                .map(|a| format!("\u{2022} {}", escape_html(&a.description())))
                .collect();
            lines.push(format!(
                "<b>Config Actions:</b>\n{}",
                action_lines.join("\n")
            ));
        }

        SquadsOperation::MultisigCreate {
            config_authority,
            threshold,
            members,
        } => {
            let member_lines: Vec<String> = members
                .iter()
                .map(|m| {
                    let perms = m.permissions.to_labels().join(", ");
                    format!(
                        "\u{2022} {} ({})",
                        format_address(&m.key, display),
                        escape_html(&perms)
                    )
                })
                .collect();
            let authority = match config_authority {
                Some(a) => format_address(a, display),
                None => "None (autonomous)".to_string(),
            };
            lines.push(bold("Threshold", &escape_html(&threshold.to_string())));
            lines.push(bold("Config Authority", &authority));
            lines.push(format!("<b>Members:</b>\n{}", member_lines.join("\n")));
        }

        SquadsOperation::DirectAddMember { new_member } => {
            let perms = new_member.permissions.to_labels().join(", ");
            lines.push(bold("New Member", &format_address(&new_member.key, display)));
            lines.push(bold("Permissions", &escape_html(&perms)));
        }
        SquadsOperation::DirectRemoveMember { old_member } => {
            lines.push(bold("Removed Member", &format_address(old_member, display)));
        }
        SquadsOperation::DirectChangeThreshold { new_threshold } => {
            lines.push(bold("New Threshold", &escape_html(&new_threshold.to_string())));
        }
        SquadsOperation::DirectSetTimeLock { time_lock } => {
            lines.push(bold("Time Lock", &escape_html(&format!("{time_lock}s"))));
        }
        SquadsOperation::DirectSetConfigAuthority { config_authority } => {
            lines.push(bold(
                "New Config Authority",
                &format_address(config_authority, display),
            ));
        }
        SquadsOperation::DirectSetRentCollector { rent_collector } => {
            let value = rent_collector
                .as_ref()
                .map(|a| format_address(a, display))
                .unwrap_or_else(|| "None (removed)".to_string());
            lines.push(bold("Rent Collector", &value));
        }
        SquadsOperation::DirectAddSpendingLimit {
            mint,
            amount,
            vault_index,
            ..
        } => {
            lines.push(bold("Amount", &escape_html(&amount.to_string())));
            lines.push(bold("Mint", &format_address(mint, display)));
            lines.push(bold("Vault", &escape_html(&vault_index.to_string())));
        }
        SquadsOperation::SpendingLimitUse { amount, decimals } => {
            lines.push(bold(
                "Amount",
                &escape_html(&format!("{amount} (decimals: {decimals})")),
            ));
        }
        SquadsOperation::ProposalCreate { draft } if *draft => {
            lines.push(bold("Status", "Draft"));
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::squads::types::{ConfigChange, MemberEntry, Permissions, SquadsOperation};

    fn make_op(operation: SquadsOperation) -> DetectedOperation {
        DetectedOperation {
            signature: "5nNtjezQMYBHvgSQmoRmJPiXGsPAWmJPoGSa64xanqrauogiVzFyGQhKeFataHGXq51jR2hjbzNTkPUpP787HAmL".to_string(),
            multisig: "SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc".to_string(),
            member: "9xKzmR2pLn4sHj7wBcDfAe8qYt6vXkZ3nPo1uWr5mQjS".to_string(),
            transaction_address: None,
            proposal_address: None,
            operation,
            block_time: None,
        }
    }

    #[test]
    fn escapes_html_special_characters_including_quotes() {
        assert_eq!(
            escape_html("a<b>&c\"d'e"),
            "a&lt;b&gt;&amp;c&quot;d&#39;e"
        );
    }

    #[test]
    fn message_shows_full_addresses() {
        let op = make_op(SquadsOperation::ProposalApprove);
        let text = build_message(&op, &DisplayConfig::default());
        assert!(text.contains("Proposal Approved"));
        assert!(text.contains(
            "<b>Multisig:</b> <code>SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc</code>"
        ));
        assert!(text.contains(
            "<b>Approver:</b> <code>9xKzmR2pLn4sHj7wBcDfAe8qYt6vXkZ3nPo1uWr5mQjS</code>"
        ));
    }

    #[test]
    fn message_includes_config_actions() {
        let op = make_op(SquadsOperation::ConfigTransactionCreate {
            actions: vec![
                ConfigChange::AddMember {
                    member: "HjK4NewMember567890abcdefghijklmnopqrstuv12".to_string(),
                    permissions: Permissions { mask: 0x06 },
                },
                ConfigChange::ChangeThreshold { new_threshold: 3 },
            ],
        });
        let text = build_message(&op, &DisplayConfig::default());
        assert!(text.contains("Config Transaction Created"));
        assert!(text.contains("HjK4NewMember567890abcdefghijklmnopqrstuv12"));
        assert!(text.contains("Change threshold to 3"));
    }

    #[test]
    fn message_includes_transaction_and_proposal_addresses() {
        let op = DetectedOperation {
            transaction_address: Some("TxAddr1234567890abcdefghijklmnopqrstuvwxyz12".to_string()),
            proposal_address: Some("PropAddr567890abcdefghijklmnopqrstuvwxyz1234".to_string()),
            ..make_op(SquadsOperation::VaultTransactionExecute)
        };
        let text = build_message(&op, &DisplayConfig::default());
        assert!(text.contains("TxAddr1234567890abcdefghijklmnopqrstuvwxyz12"));
        assert!(text.contains("PropAddr567890abcdefghijklmnopqrstuvwxyz1234"));
    }

    #[test]
    fn message_links_signature_to_solscan() {
        let op = make_op(SquadsOperation::ProposalApprove);
        let text = build_message(&op, &DisplayConfig::default());
        let sig = "5nNtjezQMYBHvgSQmoRmJPiXGsPAWmJPoGSa64xanqrauogiVzFyGQhKeFataHGXq51jR2hjbzNTkPUpP787HAmL";
        assert!(text.contains(&format!("<a href=\"https://solscan.io/tx/{sig}\">{sig}</a>")));
    }

    #[test]
    fn message_truncates_addresses_when_configured() {
        let display = DisplayConfig {
            truncate_addresses: true,
            ..Default::default()
        };
        let text = build_message(&make_op(SquadsOperation::ProposalApprove), &display);
        assert!(text.contains("SMPL...EjXc"));
        assert!(text.contains("SMPLDaGKqbPfi8NhZMNGH2fRYU3WbNRZVj3xnTjEjXc"));
    }

    #[test]
    fn message_shows_timestamp_when_configured() {
        let display = DisplayConfig {
            show_timestamps: true,
            ..Default::default()
        };
        let op = DetectedOperation {
            block_time: Some(1712150400),
            ..make_op(SquadsOperation::ProposalApprove)
        };
        let text = build_message(&op, &display);
        assert!(text.contains("<b>Time:</b>"));
        assert!(text.contains("UTC"));
    }

    #[test]
    fn batch_combines_operations_into_one_message() {
        let op1 = make_op(SquadsOperation::ProposalApprove);
        let op2 = make_op(SquadsOperation::ProposalReject);
        let messages = build_batch_messages(&[op1, op2], &DisplayConfig::default());
        assert_eq!(messages.len(), 1);
        assert!(messages[0].contains("Proposal Approved"));
        assert!(messages[0].contains("Proposal Rejected"));
    }

    #[test]
    fn batch_splits_when_exceeding_char_limit() {
        let ops: Vec<_> = (0..20)
            .map(|_| make_op(SquadsOperation::VaultTransactionExecute))
            .collect();
        let messages = build_batch_messages(&ops, &DisplayConfig::default());
        assert!(messages.len() > 1);
        for message in &messages {
            assert!(message.chars().count() <= 4096);
        }
        let combined = messages.join("\n");
        assert_eq!(combined.matches("Vault Transaction Executed").count(), 20);
    }

    #[test]
    fn batch_empty_for_no_ops() {
        assert!(build_batch_messages(&[], &DisplayConfig::default()).is_empty());
    }

    #[test]
    fn batch_truncates_single_oversized_operation() {
        let members: Vec<MemberEntry> = (0..60)
            .map(|i| MemberEntry {
                key: format!("Member{i:02}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"),
                permissions: Permissions { mask: 0x07 },
            })
            .collect();
        let op = make_op(SquadsOperation::MultisigCreate {
            config_authority: None,
            threshold: 2,
            members,
        });
        let messages = build_batch_messages(&[op], &DisplayConfig::default());
        assert_eq!(messages.len(), 1);
        assert!(messages[0].chars().count() <= 4096);
        assert!(messages[0].contains('…'));
    }

    #[test]
    fn send_bodies_contain_chat_id_and_parse_mode() {
        let op = make_op(SquadsOperation::ProposalApprove);
        let bodies =
            serialize_send_bodies(&[op], "-1001234567890", &DisplayConfig::default()).unwrap();
        assert_eq!(bodies.len(), 1);
        let parsed: serde_json::Value = serde_json::from_str(&bodies[0]).unwrap();
        assert_eq!(parsed["chat_id"], "-1001234567890");
        assert_eq!(parsed["parse_mode"], "HTML");
        assert_eq!(parsed["disable_web_page_preview"], true);
        assert!(parsed["text"].as_str().unwrap().contains("Proposal Approved"));
    }
}
