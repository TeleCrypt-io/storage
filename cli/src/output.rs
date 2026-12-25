use serde::Serialize;
use serde_json::{Value, json};

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct Error {
    message: String,
    pub details: Value,
}

impl Error {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            details: json!({}),
        }
    }

    pub fn code(message: impl Into<String>, code: &str) -> Self {
        Self {
            message: message.into(),
            details: json!({"code": code}),
        }
    }

    pub fn partial(message: &str, details: Value) -> Self {
        Self {
            message: message.into(),
            details,
        }
    }

    pub fn json(&self) -> Value {
        let mut result = self.details.clone();
        result["error"] = json!(self.message);
        result
    }
}

pub type Result<T> = std::result::Result<T, Error>;

pub fn sanitize_cause(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(256));
    for ch in raw.chars() {
        if ch.is_control() {
            cleaned.push(' ');
        } else {
            cleaned.push(ch);
        }
    }
    let words: Vec<String> = cleaned
        .split_whitespace()
        .map(|word| {
            let lower = word.to_ascii_lowercase();
            if lower.starts_with("http://") || lower.starts_with("https://") {
                if let Ok(mut parsed) =
                    url::Url::parse(word.trim_end_matches([')', ',', ';', '.', '"']))
                {
                    let _ = parsed.set_username("");
                    let _ = parsed.set_password(None);
                    parsed.set_query(None);
                    parsed.set_fragment(None);
                    return parsed.to_string();
                }
                return "<url>".to_owned();
            }
            if lower.contains("token=")
                || lower.contains("secret=")
                || lower.contains("password=")
                || lower.contains("code=")
                || lower.contains("recovery_key=")
            {
                return "<redacted>".to_owned();
            }
            word.to_owned()
        })
        .collect();
    let mut out = String::new();
    let mut redact_next = false;
    for w in words {
        if !out.is_empty() {
            out.push(' ');
        }
        if redact_next {
            out.push_str("<redacted>");
            redact_next = false;
        } else if w.eq_ignore_ascii_case("bearer") || w.eq_ignore_ascii_case("authorization:") {
            out.push_str(&w);
            redact_next = true;
        } else {
            out.push_str(&w);
        }
        if out.len() >= 240 {
            out.truncate(240);
            out.push_str("...");
            break;
        }
    }
    out
}

pub trait Context<T> {
    fn context(self, message: &str) -> Result<T>;
}

impl<T, E: std::fmt::Display> Context<T> for std::result::Result<T, E> {
    fn context(self, message: &str) -> Result<T> {
        self.map_err(|err| {
            let cause = sanitize_cause(&err.to_string());
            if cause.is_empty() {
                Error::new(message)
            } else {
                Error {
                    message: message.into(),
                    details: json!({"cause": cause}),
                }
            }
        })
    }
}

pub fn print(value: &impl Serialize, json_mode: bool) -> Result<()> {
    use std::io::Write;
    let rendered = if json_mode {
        serde_json::to_string(value)
    } else {
        serde_json::to_string_pretty(value)
    }
    .context("cannot format command output")?;
    writeln!(std::io::stdout().lock(), "{rendered}").context("cannot write command output")
}
