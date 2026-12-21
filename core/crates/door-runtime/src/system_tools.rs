use crate::background::ProcessSupervisor;
use crate::prompt::load_web_search_prompt;
use crate::runtime::{NodeRuntime, resolve_provider_model};
use async_trait::async_trait;
use door_proto::{
    ContentBlock, DoorError, DoorResult, LlmMessage, LlmRole, LlmStreamEvent, Tool, ToolContext,
    ToolDefinition, ToolDisplay, ToolExposure, ToolOutput,
};
use futures::StreamExt;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex, Weak};

type PendingArchiveRequest = (Option<String>, bool);

/// Shared hook allowing `SessionArchiveTool` to schedule archival right after the
/// current assistant turn completes.
#[derive(Debug, Default, Clone)]
pub struct PendingArchiveSlot {
    inner: Arc<Mutex<Option<PendingArchiveRequest>>>,
}

impl PendingArchiveSlot {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set(&self, reason: Option<String>, force: bool) {
        if let Ok(mut guard) = self.inner.lock() {
            *guard = Some((reason, force));
        }
    }

    pub fn take(&self) -> Option<(Option<String>, bool)> {
        self.inner.lock().ok().and_then(|mut g| g.take())
    }
}

/// Deferred built-in tool allowing the agent to archive the current session at turn end.
pub struct SessionArchiveTool {
    runtime: Weak<NodeRuntime>,
    supervisor: Arc<ProcessSupervisor>,
    pending_archive: PendingArchiveSlot,
}

impl SessionArchiveTool {
    pub fn new(
        runtime: Weak<NodeRuntime>,
        supervisor: Arc<ProcessSupervisor>,
        pending_archive: PendingArchiveSlot,
    ) -> Self {
        Self {
            runtime,
            supervisor,
            pending_archive,
        }
    }
}

#[async_trait]
impl Tool for SessionArchiveTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "session_archive".to_string(),
            description: "Archive the current session when the turn finishes. Refuses if running subagents or background tasks exist unless force=true.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "reason": {
                        "type": "string",
                        "description": "Optional short archival reason."
                    },
                    "force": {
                        "type": "boolean",
                        "description": "If true, stop running subagents and background tasks and archive anyway."
                    }
                },
                "additionalProperties": false
            }),
            exposure: ToolExposure::Deferred,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let reason = args
            .get("reason")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let force = args.get("force").and_then(Value::as_bool).unwrap_or(false);

        let running_bg = self.supervisor.running_count();
        let running_subagents = if let Some(rt) = self.runtime.upgrade() {
            rt.count_running_subagents(&ctx.session_id).await
        } else {
            0
        };

        if !force && (running_bg > 0 || running_subagents > 0) {
            return Ok(ToolOutput::error(format!(
                "Cannot archive session: {running_subagents} running subagent(s) and {running_bg} running background task(s). Stop them first or call session_archive with force=true."
            )));
        }

        self.pending_archive.set(reason.clone(), force);

        let mut msg = "Session scheduled to archive once this turn completes.".to_string();
        if let Some(ref r) = reason {
            msg.push_str(&format!(" Reason: {r}"));
        }
        Ok(ToolOutput::text(msg))
    }
}

/// Deferred built-in tool for running a stateless web search LLM call when enabled.
pub struct WebSearchTool {
    runtime: Weak<NodeRuntime>,
}

impl WebSearchTool {
    pub fn new(runtime: Weak<NodeRuntime>) -> Self {
        Self { runtime }
    }
}

#[async_trait]
impl Tool for WebSearchTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "web_search".to_string(),
            description: "Search the web using the configured stateless web-search model and return a concise answer with source URLs.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Search query to look up."
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Deferred,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let query = match req_str(&args, "query") {
            Ok(q) => q.trim().to_string(),
            Err(err_out) => return Ok(err_out),
        };

        let rt = self
            .runtime
            .upgrade()
            .ok_or_else(|| DoorError::Internal("node runtime dropped".to_string()))?;

        let cfg = rt.config_snapshot();
        if !cfg.web_search.enabled {
            return Ok(ToolOutput::error(
                "web_search is disabled. Enable [web_search] in ~/.config/door/config.toml (enabled = true, provider = \"...\", model = \"...\").",
            ));
        }

        let catalog = rt.catalog_snapshot();
        let Some((provider, model_id)) = resolve_provider_model(
            &catalog,
            &cfg,
            cfg.web_search.provider.as_deref(),
            cfg.web_search.model.as_deref(),
        ) else {
            return Ok(ToolOutput::error(
                "web_search is enabled but no model is configured. Set web_search.provider and web_search.model in config.toml.",
            ));
        };

        let mut resolved = match catalog.resolve(&provider, &model_id) {
            Ok(r) => r,
            Err(err) => {
                return Ok(ToolOutput::error(format!(
                    "web_search model resolution failed for {provider}/{model_id}: {err}"
                )));
            }
        };

        if let Some(ref endpoint) = cfg.web_search.endpoint
            && !endpoint.trim().is_empty()
        {
            resolved.base_url = endpoint.trim().to_string();
        }

        let system_prompt = load_web_search_prompt(&rt.paths().config_dir);
        let messages = vec![LlmMessage {
            role: LlmRole::User,
            content: vec![ContentBlock::Text { text: query }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
        }];
        let request = resolved.into_request(system_prompt, messages, Vec::new(), "off", None);

        let stream = rt.llm().stream(request, ctx.cancel.clone()).await?;
        let answer = match collect_text_stream(stream).await {
            Ok(text) => text,
            Err(DoorError::Aborted) => return Err(DoorError::Aborted),
            Err(err) => {
                return Ok(ToolOutput::error(format!("web_search request failed: {err}")));
            }
        };

        let trimmed = answer.trim();
        if trimmed.is_empty() {
            Ok(ToolOutput::error("web_search returned an empty response."))
        } else {
            Ok(ToolOutput::text(trimmed).with_display(ToolDisplay::Markdown))
        }
    }
}

/// Extracts a required non-blank string parameter from JSON tool arguments.
pub(crate) fn req_str(args: &Value, key: &str) -> Result<String, ToolOutput> {
    match args.get(key).and_then(Value::as_str) {
        Some(v) if !v.trim().is_empty() => Ok(v.to_string()),
        _ => Err(ToolOutput::error(format!("Missing required parameter: {key}"))),
    }
}

/// Drains an LLM event stream and concatenates all `TextDelta` chunks until `Done` or EOF.
pub(crate) async fn collect_text_stream<S>(mut stream: S) -> DoorResult<String>
where
    S: futures::Stream<Item = DoorResult<LlmStreamEvent>> + Unpin,
{
    let mut out = String::new();
    while let Some(item) = stream.next().await {
        match item? {
            LlmStreamEvent::TextDelta(delta) => out.push_str(&delta),
            LlmStreamEvent::Done { .. } => break,
            _ => {}
        }
    }
    Ok(out)
}
