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
}

pub type DoorResult<T> = Result<T, DoorError>;
