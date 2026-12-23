use crate::runtime::{NodeRuntime, resolve_provider_model, scope_agents_dirs};
use crate::system_tools::req_str;
use async_trait::async_trait;
use door_proto::{
    AgentBus, AgentPeer, AgentSendMode, AgentSendRequest, AgentSendResult, AgentSpawnRequest,
    AgentSpawnResult, DeliveryStatus, DoorError, DoorResult, MsgId, NodeId, NodeInfo,
    SessionAction, SessionCommand, SessionId, SessionLifecycle, SessionStatus, Tool, ToolContext,
    ToolDefinition, ToolDisplay, ToolDisplayAgentPeer, ToolExposure, ToolOutput,
};
use door_store::{NewSessionRecord, StoredSession};
use door_tools::{expand_home, resolve_scope};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use uuid::Uuid;

/// Parsed agent template loaded from `<agents_dir>/<type>.md`.
#[derive(Debug, Clone)]
pub struct AgentTemplate {
    pub name: String,
    pub description: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub thinking_level: Option<String>,
    pub body: String,
    pub path: PathBuf,
}

/// Discovers available agent template `.md` files across scope `agents_dirs` and `<config_dir>/agents/`.
pub fn discover_agent_templates(
    config_dir: &Path,
    scope_agents_dirs: &[PathBuf],
) -> Vec<AgentTemplate> {
    let mut dirs: Vec<PathBuf> = scope_agents_dirs.to_vec();
    dirs.push(config_dir.join("agents"));

    let mut seen: HashSet<String> = HashSet::new();
    let mut templates = Vec::new();

    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut paths: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("md"))
            .collect();
        paths.sort();

        for path in paths {
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()).map(str::to_string) else {
                continue;
            };
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            let tpl = parse_agent_template(&stem, &raw, path);
            if seen.insert(tpl.name.clone()) {
                templates.push(tpl);
            }
        }
    }

    templates
}

/// Loads a single agent template by type/name from scope `agents_dirs` or `<config_dir>/agents/`.
pub fn load_agent_template(
    template_name: &str,
    config_dir: &Path,
    scope_agents_dirs: &[PathBuf],
) -> Option<AgentTemplate> {
    let clean = template_name.trim();
    if clean.is_empty() || clean.contains('/') || clean.contains('\\') || clean.contains("..") {
        return None;
    }

    let mut dirs: Vec<PathBuf> = scope_agents_dirs.to_vec();
    dirs.push(config_dir.join("agents"));

    for dir in dirs {
        let candidate = dir.join(format!("{clean}.md"));
        if candidate.is_file()
            && let Ok(raw) = std::fs::read_to_string(&candidate)
        {
            return Some(parse_agent_template(clean, &raw, candidate));
        }
    }

    discover_agent_templates(config_dir, scope_agents_dirs)
        .into_iter()
        .find(|t| t.name == clean)
}

/// Renders the `<agents>` dynamic tail section, or `None` if no templates exist.
pub fn render_agents_section(templates: &[AgentTemplate]) -> Option<String> {
    if templates.is_empty() {
        return None;
    }
    let mut out = String::from(
        "<agents>\nAvailable subagent templates for `agent_spawn({ template: \"<name>\", ... })`:\n",
    );
    for tpl in templates {
        if let Some(ref desc) = tpl.description {
            out.push_str(&format!("- {}: {}\n", tpl.name, desc));
        } else {
            out.push_str(&format!("- {}\n", tpl.name));
        }
    }
    out.push_str("</agents>");
    Some(out)
}


/// Renders the `<nodes>` dynamic tail section when remote spawnable nodes are configured,
/// or `None` in standalone mode (zero extra prompt tokens).
/// Intentionally omits volatile online/offline state and verbose descriptions so laptop sleep/wake
/// never triggers mid-conversation `SystemUpdate` churn.
pub fn render_nodes_section(nodes: &[NodeInfo], local_node_id: &NodeId) -> Option<String> {
    let remote_ids: Vec<&str> = nodes
        .iter()
        .filter(|n| &n.id != local_node_id && n.can_spawn)
        .map(|n| n.id.as_str())
        .collect();
    if remote_ids.is_empty() {
        return None;
    }
    Some(format!(
        "<nodes>\nCurrent node: {local_node_id}. Other nodes (for `agent_spawn` `node` only when targeting that machine): {}\n</nodes>",
        remote_ids.join(", ")
    ))
}

fn parse_agent_template(default_name: &str, raw: &str, path: PathBuf) -> AgentTemplate {
    let trimmed = raw.trim_start_matches('\u{feff}');
    let mut meta: HashMap<String, String> = HashMap::new();
    let mut body = trimmed.to_string();

    if let Some((fm, rest)) = trimmed
        .strip_prefix("---\n")
        .or_else(|| trimmed.strip_prefix("---\r\n"))
        .and_then(split_frontmatter)
    {
        for line in fm.lines().map(str::trim) {
            if let Some((k, v)) = line
                .strip_prefix('#')
                .is_none()
                .then(|| line.split_once(':'))
                .flatten()
            {
                let val = v.trim().trim_matches(|c| c == '"' || c == '\'');
                if !val.is_empty() {
                    meta.insert(k.trim().to_ascii_lowercase(), val.to_string());
                }
            }
        }
        body = rest.trim().to_string();
    }

    AgentTemplate {
        name: meta
            .remove("name")
            .unwrap_or_else(|| default_name.to_string()),
        description: meta.remove("description"),
        provider: meta.remove("provider"),
        model: meta.remove("model"),
        thinking_level: meta
            .remove("thinking")
            .or_else(|| meta.remove("thinking_level")),
        body,
        path,
    }
}

fn split_frontmatter(s: &str) -> Option<(&str, &str)> {
    let mut offset = 0usize;
    for line in s.split_inclusive('\n') {
        if line.trim() == "---" {
            return Some((&s[..offset], &s[offset + line.len()..]));
        }
        offset += line.len();
    }
    None
}

fn matches_agent_key(s: &StoredSession, key: &str) -> bool {
    s.subagent_ref.as_deref() == Some(key)
        || s.subagent_name.as_deref() == Some(key)
        || s.id.as_str() == key
}

fn opt_str(args: &Value, k1: &str, k2: Option<&str>) -> Option<String> {
    args.get(k1)
        .or_else(|| k2.and_then(|k| args.get(k)))
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// In-process `AgentBus` backed by `Weak<NodeRuntime>` to avoid `Arc` cycles.
#[derive(Clone)]
pub struct LocalAgentBus {
    runtime: Weak<NodeRuntime>,
}

impl std::fmt::Debug for LocalAgentBus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalAgentBus").finish()
    }
}

impl LocalAgentBus {
    pub fn new(runtime: Weak<NodeRuntime>) -> Self {
        Self { runtime }
    }

    fn upgrade(&self) -> DoorResult<Arc<NodeRuntime>> {
        self.runtime
            .upgrade()
            .ok_or_else(|| DoorError::Internal("node runtime dropped".to_string()))
    }
}

fn short_unique_ref(existing: &HashSet<String>) -> String {
    for _ in 0..32 {
        let candidate = Uuid::new_v4().simple().to_string()[..6].to_string();
        if !existing.contains(&candidate) {
            return candidate;
        }
    }
    Uuid::new_v4().simple().to_string()[..12].to_string()
}

#[async_trait]
impl AgentBus for LocalAgentBus {
    async fn spawn(&self, req: AgentSpawnRequest) -> DoorResult<AgentSpawnResult> {
        let rt = self.upgrade()?;
        let store = rt.store();
        let cfg = rt.config_snapshot();
        let catalog = rt.catalog_snapshot();
        let scopes = rt.scopes_snapshot();

        let parent = store
            .get_session_async(req.parent_session_id.clone())
            .await?
            .ok_or_else(|| {
                DoorError::NotFound(format!("parent session {}", req.parent_session_id))
            })?;

        let existing_subagents = store
            .list_subagents_async(req.parent_session_id.clone())
            .await?;

        let running_count = rt.count_running_subagents(&req.parent_session_id).await;
        if cfg.subagent.max_concurrent > 0 && running_count >= cfg.subagent.max_concurrent {
            return Err(DoorError::Conflict(format!(
                "subagent concurrency limit ({}) reached",
                cfg.subagent.max_concurrent
            )));
        }

        let used_refs: HashSet<String> = existing_subagents
            .iter()
            .filter_map(|s| s.subagent_ref.clone())
            .collect();
        let sub_ref = short_unique_ref(&used_refs);

        let cwd = req
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|p| expand_home(p).display().to_string())
            .unwrap_or_else(|| parent.cwd.clone());

        let scope = resolve_scope(&scopes, &cwd);
        let scope_agents_dirs = scope_agents_dirs(scope);

        let template = req
            .template
            .as_deref()
            .and_then(|name| load_agent_template(name, &rt.paths().config_dir, &scope_agents_dirs));

        let (provider, model_id) = resolve_provider_model(
            &catalog,
            &cfg,
            req.provider.as_deref(),
            req.model_id.as_deref(),
        )
        .or_else(|| {
            req.provider
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|p| (p.to_string(), parent.model_id.clone()))
        })
        .or_else(|| {
            template.as_ref().and_then(|tpl| {
                resolve_provider_model(&catalog, &cfg, tpl.provider.as_deref(), tpl.model.as_deref())
            })
        })
        .or_else(|| {
            resolve_provider_model(
                &catalog,
                &cfg,
                cfg.subagent.default_provider.as_deref(),
                cfg.subagent.default_model.as_deref(),
            )
        })
        .unwrap_or_else(|| (parent.model_provider.clone(), parent.model_id.clone()));

        let raw_thinking = req
            .thinking_level
            .clone()
            .or_else(|| template.as_ref().and_then(|t| t.thinking_level.clone()))
            .or_else(|| cfg.subagent.default_thinking_level.clone())
            .unwrap_or_else(|| parent.thinking_level.clone());

        let thinking_level = catalog
            .resolve(&provider, &model_id)
            .map(|m| door_llm::clamp_thinking_level(&m.thinking_levels, &raw_thinking))
            .unwrap_or(raw_thinking);

        let name = if req.name.trim().is_empty() {
            sub_ref.clone()
        } else {
            req.name.trim().to_string()
        };

        let mut rec = NewSessionRecord::new(&cwd, &provider, &model_id);
        rec.node_id = rt.node_id().clone();
        rec.parent_session_id = Some(req.parent_session_id.clone());
        rec.parent_node_id = Some(parent.node_id.clone());
        rec.subagent_ref = Some(sub_ref.clone());
        rec.subagent_name = Some(name.clone());
        rec.subagent_type = req.template.clone();
        rec.scope_id = scope.map(|s| s.id.clone());
        rec.title = name;
        rec.thinking_level = thinking_level;

        let stored = store.create_session_async(rec).await?;
        let child_id = stored.id.clone();
        let child_node = stored.node_id.clone();

        let template_body = template.map(|t| t.body).filter(|b| !b.is_empty());
        let handle = rt.spawn_actor_with_template(stored, template_body).await?;

        handle
            .send_action(SessionAction::Send {
                message: req.prompt,
                images: Vec::new(),
                files: Vec::new(),
                client_id: format!("spawn-{}", Uuid::new_v4()),
                mode: None,
            })
            .await?;

        rt.refresh_parent_subagents(&req.parent_session_id).await;
        rt.notify_catalog_changed();

        Ok(AgentSpawnResult {
            session_id: child_id,
            node_id: child_node,
            r#ref: sub_ref,
        })
    }

    async fn send(&self, req: AgentSendRequest) -> DoorResult<AgentSendResult> {
        let rt = self.upgrade()?;
        let store = rt.store();

        let to_clean = req.to.trim();
        if to_clean.is_empty() {
            return Err(DoorError::InvalidArgument(
                "target 'to' cannot be empty".to_string(),
            ));
        }

        let target_session = if let Some(raw_id) = to_clean.strip_prefix("id:") {
            let sid = SessionId(raw_id.trim().to_string());
            store.get_session_async(sid).await?
        } else {
            let subs = store
                .list_subagents_async(req.from_session_id.clone())
                .await?;
            match subs.into_iter().find(|s| matches_agent_key(s, to_clean)) {
                Some(s) => Some(s),
                None => store
                    .list_sessions_async()
                    .await?
                    .into_iter()
                    .find(|s| matches_agent_key(s, to_clean)),
            }
        };

        let Some(target) = target_session else {
            return Err(DoorError::NotFound(format!(
                "agent/session '{to_clean}' not found"
            )));
        };

        if target.lifecycle == SessionLifecycle::Archived {
            return Err(DoorError::Conflict(format!(
                "target session '{}' is archived; reopen it before sending messages",
                target.id
            )));
        }

        let sender = store
            .get_session_async(req.from_session_id.clone())
            .await?;
        let from_ref = sender
            .as_ref()
            .and_then(|s| s.subagent_ref.clone())
            .unwrap_or_else(|| format!("id:{}", req.from_session_id.0));
        let from_name = sender.as_ref().and_then(|s| {
            s.subagent_name
                .clone()
                .or_else(|| (!s.title.is_empty()).then_some(s.title.clone()))
        });
        let from_role = sender.as_ref().and_then(|s| {
            s.subagent_type
                .clone()
                .or_else(|| s.parent_session_id.is_none().then(|| "main".to_string()))
        });
        let from_cwd = sender.as_ref().map(|s| s.cwd.clone());

        let target_busy = rt.get_live_actor(&target.id).is_some_and(|h| {
            matches!(h.status(), SessionStatus::Running) || h.has_active_work()
        });
        let delivered = if target_busy {
            DeliveryStatus::Queued
        } else {
            DeliveryStatus::Triggered
        };

        let revived = rt
            .deliver_command(
                &target.id,
                SessionCommand::DeliverAgentMessage {
                    msg_id: req.msg_id,
                    from_session_id: req.from_session_id.clone(),
                    from_ref,
                    from_name,
                    from_role,
                    from_cwd,
                    content: req.message,
                    mode: req.mode,
                },
                true,
            )
            .await?;

        if let Some(ref parent_id) = target.parent_session_id {
            rt.refresh_parent_subagents(parent_id).await;
        }
        rt.notify_catalog_changed();

        Ok(AgentSendResult {
            to: req.to,
            target_session_id: target.id,
            delivered,
            mode: req.mode,
            revived,
        })
    }

    async fn list(&self, caller: &SessionId) -> DoorResult<Vec<AgentPeer>> {
        let rt = self.upgrade()?;
        let store = rt.store();
        let all = store.list_sessions_async().await?;

        let mut peers = Vec::new();
        for s in all {
            if &s.id == caller {
                continue;
            }
            let is_child = s.parent_session_id.as_ref() == Some(caller);
            let live = rt.get_live_actor(&s.id);
            if !is_child && live.is_none() {
                continue;
            }

            let status = if let Some(ref handle) = live {
                match handle.status() {
                    SessionStatus::Running => "running",
                    SessionStatus::Idle => "idle",
                    SessionStatus::Stopped => "stopped",
                    SessionStatus::Saved => "saved",
                }
            } else if s.lifecycle == SessionLifecycle::Archived {
                "archived"
            } else {
                "stopped"
            };

            let r#ref = s
                .subagent_ref
                .clone()
                .unwrap_or_else(|| format!("id:{}", s.id));
            let title = s
                .subagent_name
                .clone()
                .or_else(|| (!s.title.is_empty()).then_some(s.title.clone()));

            peers.push(AgentPeer {
                session_id: s.id,
                node_id: s.node_id,
                r#ref,
                status: status.to_string(),
                title,
                cwd: s.cwd,
            });
        }

        Ok(peers)
    }

    async fn stop(&self, caller: &SessionId, target: Option<&str>) -> DoorResult<Vec<String>> {
        let rt = self.upgrade()?;
        let store = rt.store();
        let subs = store.list_subagents_async(caller.clone()).await?;

        let filter = target.map(str::trim).filter(|s| !s.is_empty());
        let mut stopped = Vec::new();

        for sub in subs {
            let matches = match filter {
                None => true,
                Some(t) => matches_agent_key(&sub, t.strip_prefix("id:").unwrap_or(t)),
            };
            if !matches {
                continue;
            }

            if rt.stop_actor(&sub.id, true).await {
                stopped.push(sub.subagent_ref.unwrap_or(sub.id.0));
            }
        }

        rt.refresh_parent_subagents(caller).await;
        rt.notify_catalog_changed();

        Ok(stopped)
    }

    async fn deliver_subagent_result(
        &self,
        parent_session_id: &SessionId,
        _parent_node_id: Option<&NodeId>,
        command: SessionCommand,
    ) -> DoorResult<()> {
        let rt = self.upgrade()?;
        let _ = rt.deliver_command(parent_session_id, command, true).await?;
        Ok(())
    }
}

/// Eager built-in tool for spawning a background subagent session.
pub struct AgentSpawnTool {
    bus: Arc<dyn AgentBus>,
    include_node_param: bool,
}

impl AgentSpawnTool {
    pub fn new(bus: Arc<dyn AgentBus>) -> Self {
        Self {
            bus,
            include_node_param: false,
        }
    }

    pub fn with_node_param(mut self, enabled: bool) -> Self {
        self.include_node_param = enabled;
        self
    }
}

#[async_trait]
impl Tool for AgentSpawnTool {
    fn definition(&self) -> ToolDefinition {
        let mut props = serde_json::Map::new();
        props.insert(
            "name".to_string(),
            json!({
                "type": "string",
                "description": "Short descriptive name for the subagent."
            }),
        );
        props.insert(
            "prompt".to_string(),
            json!({
                "type": "string",
                "description": "Initial task instructions for the subagent."
            }),
        );
        props.insert(
            "cwd".to_string(),
            json!({
                "type": "string",
                "description": "Optional working directory (defaults to caller cwd)."
            }),
        );
        props.insert(
            "template".to_string(),
            json!({
                "type": "string",
                "description": "Optional agent template name from <agents>."
            }),
        );
        props.insert(
            "provider".to_string(),
            json!({
                "type": "string",
                "description": "Optional LLM provider override."
            }),
        );
        props.insert(
            "model".to_string(),
            json!({
                "type": "string",
                "description": "Optional model id or alias override."
            }),
        );
        props.insert(
            "thinking".to_string(),
            json!({
                "type": "string",
                "description": "Optional thinking level override."
            }),
        );
        if self.include_node_param {
            props.insert(
                "node".to_string(),
                json!({
                    "type": "string",
                    "description": "Optional target node ID from <nodes> (only when targeting another machine; defaults to current node)."
                }),
            );
        }
        ToolDefinition {
            name: "agent_spawn".to_string(),
            description: "Spawn a background subagent session to work on a task in parallel. Returns a short ref immediately; the subagent's final response is pushed back automatically when it finishes.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": props,
                "required": ["name", "prompt"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Eager,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let name = match req_str(&args, "name") {
            Ok(n) => n.trim().to_string(),
            Err(err_out) => return Ok(err_out),
        };
        let prompt = match req_str(&args, "prompt") {
            Ok(p) => p,
            Err(err_out) => return Ok(err_out),
        };
        let node_id = opt_str(&args, "node", Some("node_id"))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(NodeId);

        let req = AgentSpawnRequest {
            parent_session_id: ctx.session_id,
            name: name.clone(),
            prompt,
            cwd: opt_str(&args, "cwd", None),
            template: opt_str(&args, "template", Some("type")),
            provider: opt_str(&args, "provider", None),
            model_id: opt_str(&args, "model", Some("model_id")),
            thinking_level: opt_str(&args, "thinking", Some("thinking_level")),
            node_id,
        };

        let res = self.bus.spawn(req).await?;
        let node_note = if res.node_id != ctx.node_id {
            format!(" on node '{}'", res.node_id)
        } else {
            String::new()
        };
        Ok(ToolOutput {
            content: vec![door_proto::ContentBlock::Text {
                text: format!(
                    "Spawned subagent '{}'{} (ref: {}, session_id: {}). Its result will be delivered automatically when done.",
                    name, node_note, res.r#ref, res.session_id
                ),
            }],
            is_error: false,
            display: Some(ToolDisplay::SubagentSpawn {
                r#ref: res.r#ref.clone(),
                session_id: res.session_id.clone(),
            }),
            details: Some(json!({
                "ref": res.r#ref,
                "sessionId": res.session_id,
                "nodeId": res.node_id,
            })),
        })
    }
}

/// Built-in tool for sending follow-up or steer messages to another agent/session.
pub struct AgentSendTool {
    bus: Arc<dyn AgentBus>,
}

impl AgentSendTool {
    pub fn new(bus: Arc<dyn AgentBus>) -> Self {
        Self { bus }
    }
}

#[async_trait]
impl Tool for AgentSendTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "agent_send".to_string(),
            description: "Send a message to a live or dormant subagent/session by ref, name, or id:<uuid>. Wakes dormant sessions automatically.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "to": {
                        "type": "string",
                        "description": "Target subagent ref, subagent name, or id:<session_uuid>."
                    },
                    "message": {
                        "type": "string",
                        "description": "Message text to deliver."
                    },
                    "mode": {
                        "type": "string",
                        "enum": ["steer", "followUp"],
                        "description": "Delivery mode when target is busy (default: followUp)."
                    }
                },
                "required": ["to", "message"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Eager,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let to = match req_str(&args, "to") {
            Ok(t) => t.trim().to_string(),
            Err(err_out) => return Ok(err_out),
        };
        let message = match req_str(&args, "message") {
            Ok(m) => m,
            Err(err_out) => return Ok(err_out),
        };
        let mode = match args.get("mode").and_then(Value::as_str) {
            Some("steer") => AgentSendMode::Steer,
            _ => AgentSendMode::FollowUp,
        };

        let res = self
            .bus
            .send(AgentSendRequest {
                msg_id: MsgId::new(),
                from_session_id: ctx.session_id,
                to,
                message,
                mode,
            })
            .await?;

        Ok(ToolOutput {
            content: vec![door_proto::ContentBlock::Text {
                text: format!(
                    "Delivered message to '{}' (session {}, delivery: {:?}, mode: {:?}, revived: {}).",
                    res.to, res.target_session_id, res.delivered, res.mode, res.revived
                ),
            }],
            is_error: false,
            display: Some(ToolDisplay::AgentSend {
                to: res.to.clone(),
                delivered: res.delivered,
                mode: res.mode,
                revived: res.revived,
            }),
            details: Some(serde_json::to_value(&res)?),
        })
    }
}

/// Built-in tool for listing live sessions and resumable subagents.
pub struct AgentListTool {
    bus: Arc<dyn AgentBus>,
}

impl AgentListTool {
    pub fn new(bus: Arc<dyn AgentBus>) -> Self {
        Self { bus }
    }
}

#[async_trait]
impl Tool for AgentListTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "agent_list".to_string(),
            description: "List live sessions and resumable subagents spawned by this session."
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            exposure: ToolExposure::Eager,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, _args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let peers = self.bus.list(&ctx.session_id).await?;
        if peers.is_empty() {
            return Ok(ToolOutput::text("No active sessions or subagents found."));
        }
        let text = serde_json::to_string_pretty(&peers)?;
        let display_peers = peers
            .iter()
            .map(|p| ToolDisplayAgentPeer {
                r#ref: p.r#ref.clone(),
                status: p.status.clone(),
                title: p.title.clone(),
                cwd: p.cwd.clone(),
            })
            .collect();
        Ok(ToolOutput::text(text).with_display(ToolDisplay::AgentList {
            peers: display_peers,
            older_dormant: None,
        }))
    }
}

/// Built-in tool for stopping one or all live subagents spawned by caller.
pub struct AgentStopTool {
    bus: Arc<dyn AgentBus>,
}

impl AgentStopTool {
    pub fn new(bus: Arc<dyn AgentBus>) -> Self {
        Self { bus }
    }
}

#[async_trait]
impl Tool for AgentStopTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "agent_stop".to_string(),
            description: "Stop one live subagent by ref/name/id, or omit target to stop all live subagents spawned by this session.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "target": {
                        "type": "string",
                        "description": "Optional subagent ref, name, or id:<uuid>. Omit to stop all."
                    }
                },
                "additionalProperties": false
            }),
            exposure: ToolExposure::Eager,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let target = args.get("target").and_then(Value::as_str);
        let stopped = self.bus.stop(&ctx.session_id, target).await?;
        Ok(ToolOutput {
            content: vec![door_proto::ContentBlock::Text {
                text: if stopped.is_empty() {
                    "No matching running subagents were stopped.".to_string()
                } else {
                    format!("Stopped subagent(s): {}", stopped.join(", "))
                },
            }],
            is_error: false,
            display: None,
            details: Some(json!({ "stopped": stopped })),
        })
    }
}
