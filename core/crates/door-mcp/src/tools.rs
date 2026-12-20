use crate::manager::McpManager;
use async_trait::async_trait;
use door_proto::{
    DoorError, DoorResult, Tool, ToolContext, ToolDefinition, ToolExposure, ToolOutput,
};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{Arc, RwLock};

/// Built-in eager tool that loads deferred tool schemas into the active session
/// by exact name match only (no fuzzy matching or auto-substitution).
pub struct ToolSearchTool {
    manager: McpManager,
    loaded_deferred: Arc<RwLock<HashSet<String>>>,
    extra_deferred: Vec<ToolDefinition>,
}

impl ToolSearchTool {
    pub fn new(manager: McpManager, loaded_deferred: Arc<RwLock<HashSet<String>>>) -> Self {
        Self {
            manager,
            loaded_deferred,
            extra_deferred: Vec::new(),
        }
    }

    /// Registers additional non-MCP deferred tool definitions (such as
    /// `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`,
    /// or other harness deferred tools) so `tool_search` can activate them by exact name.
    pub fn with_extra_deferred(mut self, defs: Vec<ToolDefinition>) -> Self {
        self.extra_deferred = defs;
        self
    }

    pub fn loaded_deferred(&self) -> &Arc<RwLock<HashSet<String>>> {
        &self.loaded_deferred
    }
}

#[async_trait]
impl Tool for ToolSearchTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "tool_search".to_string(),
            description: "Load deferred tools by exact name so their full JSON schemas become available on the next turn. Pass exact names from <deferred_tools>; unknown or partial names are rejected without fuzzy matching.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "names": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Exact deferred tool names to load."
                    }
                },
                "required": ["names"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Eager,
            source: "builtin".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let names_val = args.get("names").and_then(Value::as_array).ok_or_else(|| {
            DoorError::InvalidArgument(
                "tool_search requires 'names' as an array of exact tool name strings".to_string(),
            )
        })?;

        if names_val.is_empty() {
            return Err(DoorError::InvalidArgument(
                "tool_search requires at least one tool name in 'names'".to_string(),
            ));
        }

        let mut requested = Vec::with_capacity(names_val.len());
        for item in names_val {
            let name = item.as_str().ok_or_else(|| {
                DoorError::InvalidArgument(
                    "every item in tool_search 'names' must be a string".to_string(),
                )
            })?;
            requested.push(name.to_string());
        }

        let cwd = if ctx.cwd.trim().is_empty() {
            None
        } else {
            Some(ctx.cwd.as_str())
        };

        let mut loaded_defs = Vec::new();
        let mut not_found = Vec::new();
        let mut seen = HashSet::new();

        for name in requested {
            if !seen.insert(name.clone()) {
                continue;
            }
            // Strictly exact match: no fuzzy matching, prefix matching, or case folding.
            if let Some(def) = self
                .manager
                .lookup_tool_definition(&name, cwd)
                .or_else(|| self.extra_deferred.iter().find(|d| d.name == name).cloned())
            {
                loaded_defs.push(def);
            } else {
                not_found.push(name);
            }
        }

        if !loaded_defs.is_empty() {
            let mut guard = self
                .loaded_deferred
                .write()
                .unwrap_or_else(|e| e.into_inner());
            for def in &loaded_defs {
                guard.insert(def.name.clone());
            }
        }

        let payload = json!({
            "loaded": loaded_defs,
            "not_found": not_found,
        });
        let text = serde_json::to_string_pretty(&payload)?;
        let is_error = loaded_defs.is_empty() && !not_found.is_empty();

        Ok(ToolOutput {
            content: vec![door_proto::ContentBlock::Text { text }],
            is_error,
            details: Some(payload),
        })
    }
}

/// Deferred built-in tool for listing MCP resources across connected servers.
pub struct ListMcpResourcesTool {
    manager: McpManager,
}

impl ListMcpResourcesTool {
    pub fn new(manager: McpManager) -> Self {
        Self { manager }
    }
}

#[async_trait]
impl Tool for ListMcpResourcesTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "list_mcp_resources".to_string(),
            description: "List available resources from connected MCP servers, optionally filtered to a single server name.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "server": {
                        "type": "string",
                        "description": "Optional MCP server name to filter by."
                    }
                },
                "additionalProperties": false
            }),
            exposure: ToolExposure::Deferred,
            source: "mcp".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let server = match args.get("server") {
            Some(Value::String(s)) if !s.trim().is_empty() => Some(s.as_str()),
            Some(Value::Null) | None => None,
            Some(_) => {
                return Err(DoorError::InvalidArgument(
                    "'server' must be a non-empty string".to_string(),
                ));
            }
        };
        let cwd = if ctx.cwd.trim().is_empty() {
            None
        } else {
            Some(ctx.cwd.as_str())
        };
        let resources = self.manager.list_resources(server, cwd).await?;
        let text = serde_json::to_string_pretty(&resources)?;
        Ok(ToolOutput::text(text))
    }
}

/// Deferred built-in tool for listing MCP resource templates across connected servers.
pub struct ListMcpResourceTemplatesTool {
    manager: McpManager,
}

impl ListMcpResourceTemplatesTool {
    pub fn new(manager: McpManager) -> Self {
        Self { manager }
    }
}

#[async_trait]
impl Tool for ListMcpResourceTemplatesTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "list_mcp_resource_templates".to_string(),
            description: "List available URI resource templates from connected MCP servers, optionally filtered to a single server name.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "server": {
                        "type": "string",
                        "description": "Optional MCP server name to filter by."
                    }
                },
                "additionalProperties": false
            }),
            exposure: ToolExposure::Deferred,
            source: "mcp".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let server = match args.get("server") {
            Some(Value::String(s)) if !s.trim().is_empty() => Some(s.as_str()),
            Some(Value::Null) | None => None,
            Some(_) => {
                return Err(DoorError::InvalidArgument(
                    "'server' must be a non-empty string".to_string(),
                ));
            }
        };
        let cwd = if ctx.cwd.trim().is_empty() {
            None
        } else {
            Some(ctx.cwd.as_str())
        };
        let templates = self.manager.list_resource_templates(server, cwd).await?;
        let text = serde_json::to_string_pretty(&templates)?;
        Ok(ToolOutput::text(text))
    }
}

/// Deferred built-in tool for reading a specific MCP resource by server and URI.
pub struct ReadMcpResourceTool {
    manager: McpManager,
}

impl ReadMcpResourceTool {
    pub fn new(manager: McpManager) -> Self {
        Self { manager }
    }
}

#[async_trait]
impl Tool for ReadMcpResourceTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "read_mcp_resource".to_string(),
            description: "Read a resource by URI from a connected MCP server.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "server": {
                        "type": "string",
                        "description": "Connected MCP server name."
                    },
                    "uri": {
                        "type": "string",
                        "description": "Resource URI to read."
                    }
                },
                "required": ["server", "uri"],
                "additionalProperties": false
            }),
            exposure: ToolExposure::Deferred,
            source: "mcp".to_string(),
        }
    }

    async fn execute(&self, args: Value, ctx: ToolContext) -> DoorResult<ToolOutput> {
        let server = args
            .get("server")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                DoorError::InvalidArgument(
                    "read_mcp_resource requires non-empty string 'server'".to_string(),
                )
            })?;
        let uri = args
            .get("uri")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                DoorError::InvalidArgument(
                    "read_mcp_resource requires non-empty string 'uri'".to_string(),
                )
            })?;
        let cwd = if ctx.cwd.trim().is_empty() {
            None
        } else {
            Some(ctx.cwd.as_str())
        };
        let output = self.manager.read_resource(server, uri, cwd).await?;
        let text = serde_json::to_string_pretty(&output)?;
        Ok(ToolOutput::text(text))
    }
}

/// Builds the full set of built-in MCP helper tools (`tool_search`, `list_mcp_resources`,
/// `list_mcp_resource_templates`, `read_mcp_resource`), wiring the deferred MCP resource
/// tools into `tool_search` so they can be activated by exact name.
pub fn builtin_mcp_tools(
    manager: McpManager,
    loaded_deferred: Arc<RwLock<HashSet<String>>>,
) -> Vec<Arc<dyn Tool>> {
    let list_resources = Arc::new(ListMcpResourcesTool::new(manager.clone()));
    let list_templates = Arc::new(ListMcpResourceTemplatesTool::new(manager.clone()));
    let read_resource = Arc::new(ReadMcpResourceTool::new(manager.clone()));

    let extra_deferred = vec![
        list_resources.definition(),
        list_templates.definition(),
        read_resource.definition(),
    ];

    let tool_search =
        Arc::new(ToolSearchTool::new(manager, loaded_deferred).with_extra_deferred(extra_deferred));

    vec![tool_search, list_resources, list_templates, read_resource]
}
