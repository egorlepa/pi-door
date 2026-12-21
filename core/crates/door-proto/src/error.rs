use thiserror::Error;

#[derive(Debug, Error)]
pub enum DoorError {
    #[error("not found: {0}")]
    NotFound(String),

    #[error("invalid argument: {0}")]
    InvalidArgument(String),

    #[error("conflict: {0}")]
    Conflict(String),

    #[error("active work: {0}")]
    ActiveWork(String),

    #[error("permission denied: {0}")]
    PermissionDenied(String),

    #[error("aborted")]
    Aborted,

    #[error("timeout: {0}")]
    Timeout(String),

    #[error("storage error: {0}")]
    Storage(String),

    #[error("llm error ({provider}): {message}")]
    Llm {
        provider: String,
        status: Option<u16>,
        message: String,
    },

    #[error("mcp error ({server}): {message}")]
    Mcp { server: String, message: String },

    #[error("tool error ({tool}): {message}")]
    Tool { tool: String, message: String },

    #[error("extension error ({hook}): {message}")]
    Extension { hook: String, message: String },

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),

    #[error("internal error: {0}")]
    Internal(String),
}

impl DoorError {
    pub fn http_status_code(&self) -> u16 {
        match self {
            DoorError::NotFound(_) => 404,
            DoorError::InvalidArgument(_) => 400,
            DoorError::Conflict(_) | DoorError::ActiveWork(_) => 409,
            DoorError::PermissionDenied(_) => 403,
            DoorError::Aborted => 499,
            DoorError::Timeout(_) => 504,
            DoorError::Llm { status: Some(s), .. } => *s,
            _ => 500,
        }
    }
    /// Returns true when the error represents an LLM context-window / prompt-too-long
    /// rejection across Anthropic, OpenAI/Codex, Gemini, or local OpenAI-compatible servers.
    pub fn is_context_overflow(&self) -> bool {
        let DoorError::Llm { status, message, .. } = self else {
            return false;
        };
        if matches!(status, Some(401 | 403 | 404)) {
            return false;
        }
        if *status == Some(413) {
            return true;
        }
        let lower = message.to_ascii_lowercase();
        const PATTERNS: &[&str] = &[
            "context_length_exceeded",
            "context_window_exceeded",
            "maximum context length",
            "prompt is too long",
            "prompt too long",
            "input is too long",
            "too many tokens",
            "request_too_large",
            "request too large",
            "exceeds the maximum number of tokens",
            "exceeds the maximum context",
            "exceeds the model's maximum context",
            "exceeds the context window",
            "exceeds the available context",
            "exceed the context",
            "token count exceeds",
            "input token count",
            "context window limit",
        ];
        if PATTERNS.iter().any(|pat| lower.contains(pat)) {
            return true;
        }
        (lower.contains("context window") || lower.contains("token limit"))
            && (lower.contains("exceed") || lower.contains("too long") || lower.contains("too many"))
    }

    /// Returns true when an LLM error is transient and safe to retry before any output is emitted.
    pub fn is_retryable_llm(&self) -> bool {
        let DoorError::Llm { status, message, .. } = self else {
            return false;
        };
        if self.is_context_overflow() {
            return false;
        }
        if matches!(status, Some(408 | 429 | 500 | 502 | 503 | 504 | 529)) {
            return true;
        }
        if status.is_some() && *status != Some(200) {
            return false;
        }
        let lower = message.to_ascii_lowercase();
        const TRANSIENT: &[&str] = &[
            "overloaded_error",
            "overloaded",
            "rate_limit",
            "rate limited",
            "too many requests",
            "server_error",
            "internal_error",
            "api_error",
            "service_unavailable",
            "bad gateway",
            "gateway timeout",
            "sse stream error",
            "connection reset",
            "connection closed",
            "broken pipe",
            "unexpected eof",
            "timed out",
            "timeout",
            "temporarily unavailable",
        ];
        TRANSIENT.iter().any(|pat| lower.contains(pat))
    }
}

pub type DoorResult<T> = Result<T, DoorError>;

#[cfg(test)]
mod tests {
    use super::DoorError;

    fn llm_err(status: Option<u16>, message: &str) -> DoorError {
        DoorError::Llm {
            provider: "test".to_string(),
            status,
            message: message.to_string(),
        }
    }

    #[test]
    fn classifies_context_overflow_across_providers() {
        assert!(llm_err(Some(400), "invalid_request_error: prompt is too long: 210000 tokens > 200000 maximum").is_context_overflow());
        assert!(llm_err(Some(400), "invalid_request_error (context_length_exceeded): This model's maximum context length is 128000 tokens").is_context_overflow());
        assert!(llm_err(Some(400), "The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).").is_context_overflow());
        assert!(llm_err(Some(413), "request_too_large").is_context_overflow());
        assert!(llm_err(Some(500), "prompt exceeds the available context size").is_context_overflow());

        assert!(!llm_err(Some(400), "invalid_request_error: max_tokens: 99999 > 8192").is_context_overflow());
        assert!(!llm_err(Some(401), "prompt is too long").is_context_overflow());
        assert!(!llm_err(Some(429), "rate limit exceeded").is_context_overflow());
    }

    #[test]
    fn classifies_retryable_llm_errors_and_excludes_overflow() {
        assert!(llm_err(Some(429), "rate limited").is_retryable_llm());
        assert!(llm_err(Some(529), "overloaded_error: Overloaded").is_retryable_llm());
        assert!(llm_err(Some(500), "internal error").is_retryable_llm());
        assert!(llm_err(Some(408), "request timeout").is_retryable_llm());
        assert!(llm_err(None, "overloaded_error: busy").is_retryable_llm());
        assert!(llm_err(None, "SSE stream error: connection reset by peer").is_retryable_llm());

        assert!(!llm_err(Some(400), "bad request").is_retryable_llm());
        assert!(!llm_err(Some(401), "unauthorized").is_retryable_llm());
        assert!(!llm_err(Some(500), "prompt exceeds the available context size").is_retryable_llm());
    }
}


