use crate::runtime::NodeRuntime;
use async_trait::async_trait;
use door_proto::{
    AgentBus, AgentPeer, AgentSendMode, AgentSendRequest, AgentSendResult, AgentSpawnRequest,
    AgentSpawnResult, DoorError, DoorResult, MsgId, SessionAction, SessionCommand, SessionId,
    SessionLifecycle, SessionStatus, Tool, ToolContext, ToolDefinition, ToolExposure, ToolOutput,
};
use door_store::NewSessionRecord;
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

fn parse_agent_template(default_name: &str, raw: &str, path: PathBuf) -> AgentTemplate {
    let trimmed = raw.trim_start_matches('\u{feff}');
    let mut meta: HashMap<String, String> = HashMap::new();
    let mut body = trimmed.to_string();

    if let Some(after_open) = trimmed
        .strip_prefix("---\n")
        .or_else(|| trimmed.strip_prefix("---\r\n"))
        && let Some((fm, rest)) = split_frontmatter(after_open)
    {
        for line in fm.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = line.split_once(':') {
                let key = k.trim().to_ascii_lowercase();
                let val = v
                    .trim()
                    .trim_matches('"')
                    .trim_matches('\'')
                    .to_string();
                if !val.is_empty() {
                    meta.insert(key, val);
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
        let stripped = line.trim_end_matches(&['\r', '\n'][..]).trim();
        if stripped == "---" {
            return Some((&s[..offset], &s[offset + line.len()..]));
        }
        offset += line.len();
    }
    None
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
        let scope_agents_dirs: Vec<PathBuf> = scope
            .map(|s| s.agents_dirs.iter().map(|d| expand_home(d)).collect())
            .unwrap_or_default();

        let template = req
            .template
            .as_deref()
            .and_then(|name| load_agent_template(name, &rt.paths().config_dir, &scope_agents_dirs));

        let (provider, model_id) = match (
            req.provider.as_deref().filter(|s| !s.trim().is_empty()),
            req.model_id.as_deref().filter(|s| !s.trim().is_empty()),
        ) {
            (Some(p), Some(m)) => (p.trim().to_string(), m.trim().to_string()),
            (None, Some(m)) => catalog.resolve_alias(&cfg, m),
            (Some(p), None) => (p.trim().to_string(), parent.model_id.clone()),
            (None, None) => {
                if let Some(ref tpl) = template
                    && let Some(ref tpl_model) = tpl.model
                {
                    if let Some(ref tpl_prov) = tpl.provider {
                        (tpl_prov.clone(), tpl_model.clone())
                    } else {
                        catalog.resolve_alias(&cfg, tpl_model)
                    }
                } else if let (Some(dp), Some(dm)) =
                    (&cfg.subagent.default_provider, &cfg.subagent.default_model)
                {
                    (dp.clone(), dm.clone())
                } else if let Some(ref dm) = cfg.subagent.default_model {
                    catalog.resolve_alias(&cfg, dm)
                } else {
                    (parent.model_provider.clone(), parent.model_id.clone())
                }
            }
        };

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

        rt.refresh_parent_subagents(&req.parent_session_id).await;
        rt.notify_catalog_changed();

        handle.send_command(SessionCommand::Action(SessionAction::Send {
            message: req.prompt,
            images: Vec::new(),
            client_id: format!("spawn-{}", Uuid::new_v4()),
            mode: None,
        }))?;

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
            let mut found = None;
            let subs = store
                .list_subagents_async(req.from_session_id.clone())
                .await?;
            for s in subs {
                if s.subagent_ref.as_deref() == Some(to_clean)
                    || s.subagent_name.as_deref() == Some(to_clean)
                    || s.id.as_str() == to_clean
                {
                    found = Some(s);
                    break;
                }
            }
            if found.is_none() {
                let all = store.list_sessions_async().await?;
                for s in all {
                    if s.id.as_str() == to_clean
                        || s.subagent_ref.as_deref() == Some(to_clean)
                        || s.subagent_name.as_deref() == Some(to_clean)
                    {
                        found = Some(s);
                        break;
                    }
                }
            }
            found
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
        let from_label = sender
            .and_then(|s| s.subagent_name.or(s.subagent_ref).or_else(|| (!s.title.is_empty()).then_some(s.title)))
            .unwrap_or_else(|| req.from_session_id.0.clone());

        let mode_str = match req.mode {
            AgentSendMode::Steer => "steer",
            AgentSendMode::FollowUp => "followUp",
        };

        let revived = rt
            .deliver_command(
                &target.id,
                SessionCommand::DeliverAgentMessage {
                    msg_id: req.msg_id,
                    from_session_id: req.from_session_id.clone(),
                    from_label,
                    content: req.message,
                    mode: mode_str.to_string(),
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
            delivered: target.id.0,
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
                Some(t) => {
                    let t_clean = t.strip_prefix("id:").unwrap_or(t);
                    sub.subagent_ref.as_deref() == Some(t_clean)
                        || sub.subagent_name.as_deref() == Some(t_clean)
                        || sub.id.as_str() == t_clean
                }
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
}

/// Eager built-in tool for spawning a background subagent session.
pub struct AgentSpawnTool {
    bus: Arc<dyn AgentBus>,
}

impl AgentSpawnTool {
    pub fn new(bus: Arc<dyn AgentBus>) -> Self {
        Self { bus }
    }
}

#[async_trait]
impl Tool for AgentSpawnTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "agent_spawn".to_string(),
            description: "Spawn a background subagent session to work on a task in parallel. Returns a short ref immediately; the subagent's final response is pushed back automatically when it finishes.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "Short descriptive name for the subagent."
                    },
                    "prompt": {
                        "type": "string",
                        "description": "Initial task instructions for the subagent."
                    },
                    "cwd": {
                        "type": "string",
                        "description": "Optional working directory (defaults to caller cwd)."
                    },
                    "template": {
                        "type": "string",
                        "description": "Optional agent template name from <agents>."
                    },
                    "provider": {
                        "type": "string",
                        "description": "Optional LLM provider override."
                    },
                    "model": {
                        "type": "string",
                        "description": "Optional model id or alias override."
                    },
                    "thinking": {
                        "type": "string",
                        "description": "Optional thinking level override."
                    }
                },
                "required": ["name", "prompt"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Eager,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let name = match args.get("name").and_then(Value::as_str) {
            Some(n) if !n.trim().is_empty() => n.trim().to_string(),
            _ => return Ok(ToolOutput::error("Missing required parameter: name")),
        };
        let prompt = match args.get("prompt").and_then(Value::as_str) {
            Some(p) if !p.trim().is_empty() => p.to_string(),
            _ => return Ok(ToolOutput::error("Missing required parameter: prompt")),
        };

        let req = AgentSpawnRequest {
            parent_session_id: ctx.session_id,
            name: name.clone(),
            prompt,
            cwd: args
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::to_string),
            template: args
                .get("template")
                .or_else(|| args.get("type"))
                .and_then(Value::as_str)
                .map(str::to_string),
            provider: args
                .get("provider")
                .and_then(Value::as_str)
                .map(str::to_string),
            model_id: args
                .get("model")
                .or_else(|| args.get("model_id"))
                .and_then(Value::as_str)
                .map(str::to_string),
            thinking_level: args
                .get("thinking")
                .or_else(|| args.get("thinking_level"))
                .and_then(Value::as_str)
                .map(str::to_string),
            node_id: None,
        };

        let res = self.bus.spawn(req).await?;
        Ok(ToolOutput {
            content: vec![door_proto::ContentBlock::Text {
                text: format!(
                    "Spawned subagent '{}' (ref: {}, session_id: {}). Its result will be delivered automatically when done.",
                    name, res.r#ref, res.session_id
                ),
            }],
            is_error: false,
            details: Some(json!({
                "ref": res.r#ref,
                "sessionId": res.session_id,
                "nodeId": res.node_id,
            })),
        })
    }
}

/// Deferred built-in tool for sending follow-up or steer messages to another agent/session.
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
            exposure: ToolExposure::Deferred,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let to = match args.get("to").and_then(Value::as_str) {
            Some(t) if !t.trim().is_empty() => t.trim().to_string(),
            _ => return Ok(ToolOutput::error("Missing required parameter: to")),
        };
        let message = match args.get("message").and_then(Value::as_str) {
            Some(m) if !m.trim().is_empty() => m.to_string(),
            _ => return Ok(ToolOutput::error("Missing required parameter: message")),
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
                    "Delivered message to '{}' (session {}, mode: {:?}, revived: {}).",
                    res.to, res.delivered, res.mode, res.revived
                ),
            }],
            is_error: false,
            details: Some(serde_json::to_value(&res)?),
        })
    }
}

/// Deferred built-in tool for listing live sessions and resumable subagents.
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
            exposure: ToolExposure::Deferred,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, _args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let peers = self.bus.list(&ctx.session_id).await?;
        if peers.is_empty() {
            return Ok(ToolOutput::text("No active sessions or subagents found."));
        }
        let text = serde_json::to_string_pretty(&peers)?;
        Ok(ToolOutput::text(text))
    }
}

/// Deferred built-in tool for stopping one or all live subagents spawned by caller.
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
            exposure: ToolExposure::Deferred,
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
            details: Some(json!({ "stopped": stopped })),
        })
    }
}
