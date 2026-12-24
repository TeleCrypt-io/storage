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

pub trait Context<T> {
    fn context(self, message: &str) -> Result<T>;
}

impl<T, E> Context<T> for std::result::Result<T, E> {
    fn context(self, message: &str) -> Result<T> {
        self.map_err(|_| Error::new(message))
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
