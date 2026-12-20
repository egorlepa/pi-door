use async_trait::async_trait;
use dashmap::DashMap;
use door_proto::DoorResult;
use rmcp::transport::auth::{AuthError, CredentialRefreshGuard, CredentialStore, StoredCredentials};
use std::sync::Arc;
use tokio::sync::Mutex;

/// Persistence boundary for MCP OAuth tokens and project trust decisions.
///
/// `door-runtime` implements this trait for `DoorStore` so `door-mcp` stays decoupled
/// from SQLite storage internals.
#[async_trait]
pub trait McpPersistence: Send + Sync {
    async fn get_oauth_token(&self, server_name: &str) -> DoorResult<Option<String>>;
    async fn set_oauth_token(&self, server_name: &str, token_json: &str) -> DoorResult<()>;
    async fn delete_oauth_token(&self, server_name: &str) -> DoorResult<()>;
    async fn is_project_trusted(&self, project_path: &str) -> DoorResult<bool>;
    async fn set_project_trusted(&self, project_path: &str, trusted: bool) -> DoorResult<()>;
}

/// Thread-safe in-memory [`McpPersistence`] implementation for tests and ephemeral runs.
#[derive(Debug, Default, Clone)]
pub struct InMemoryMcpPersistence {
    oauth_tokens: Arc<DashMap<String, String>>,
    trusted_projects: Arc<DashMap<String, bool>>,
}

impl InMemoryMcpPersistence {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl McpPersistence for InMemoryMcpPersistence {
    async fn get_oauth_token(&self, server_name: &str) -> DoorResult<Option<String>> {
        Ok(self.oauth_tokens.get(server_name).map(|v| v.value().clone()))
    }

    async fn set_oauth_token(&self, server_name: &str, token_json: &str) -> DoorResult<()> {
        self.oauth_tokens
            .insert(server_name.to_string(), token_json.to_string());
        Ok(())
    }

    async fn delete_oauth_token(&self, server_name: &str) -> DoorResult<()> {
        self.oauth_tokens.remove(server_name);
        Ok(())
    }

    async fn is_project_trusted(&self, project_path: &str) -> DoorResult<bool> {
        Ok(self
            .trusted_projects
            .get(project_path)
            .map(|v| *v.value())
            .unwrap_or(false))
    }

    async fn set_project_trusted(&self, project_path: &str, trusted: bool) -> DoorResult<()> {
        self.trusted_projects
            .insert(project_path.to_string(), trusted);
        Ok(())
    }
}

/// Adapter bridging [`McpPersistence`] to rmcp's [`CredentialStore`].
#[derive(Clone)]
pub(crate) struct PersistenceCredentialStore {
    credential_key: String,
    persistence: Arc<dyn McpPersistence>,
    refresh_lock: Arc<Mutex<()>>,
}

impl PersistenceCredentialStore {
    pub(crate) fn new(
        credential_key: impl Into<String>,
        persistence: Arc<dyn McpPersistence>,
        refresh_lock: Arc<Mutex<()>>,
    ) -> Self {
        Self {
            credential_key: credential_key.into(),
            persistence,
            refresh_lock,
        }
    }
}

#[async_trait]
impl CredentialStore for PersistenceCredentialStore {
    async fn load(&self) -> Result<Option<StoredCredentials>, AuthError> {
        let raw = self
            .persistence
            .get_oauth_token(&self.credential_key)
            .await
            .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?;

        match raw {
            Some(json) => {
                let creds: StoredCredentials = serde_json::from_str(&json).map_err(|err| {
                    AuthError::CredentialStoreError(format!(
                        "failed to deserialize OAuth credentials for '{}': {err}",
                        self.credential_key
                    ))
                })?;
                Ok(Some(creds))
            }
            None => Ok(None),
        }
    }

    async fn save(&self, credentials: StoredCredentials) -> Result<(), AuthError> {
        let json = serde_json::to_string(&credentials).map_err(|err| {
            AuthError::CredentialStoreError(format!(
                "failed to serialize OAuth credentials for '{}': {err}",
                self.credential_key
            ))
        })?;
        self.persistence
            .set_oauth_token(&self.credential_key, &json)
            .await
            .map_err(|err| AuthError::CredentialStoreError(err.to_string()))
    }

    async fn clear(&self) -> Result<(), AuthError> {
        self.persistence
            .delete_oauth_token(&self.credential_key)
            .await
            .map_err(|err| AuthError::CredentialStoreError(err.to_string()))
    }

    async fn acquire_refresh_guard(&self) -> Result<Option<CredentialRefreshGuard>, AuthError> {
        let guard = self.refresh_lock.clone().lock_owned().await;
        Ok(Some(CredentialRefreshGuard::new(guard)))
    }
}
