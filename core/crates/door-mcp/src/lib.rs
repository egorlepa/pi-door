pub mod client;
pub mod config;
pub mod manager;
pub mod oauth;
pub mod persistence;
pub mod tools;

#[cfg(test)]
mod tests;

pub use client::{map_call_tool_result, map_mcp_tool_to_definition};
pub use config::{
    format_mcp_tool_name, load_global_mcp_configs, load_project_mcp_json, load_trusted_mcp_file,
    merge_mcp_configs, normalize_project_path, normalize_server_url, oauth_credential_key,
    parse_mcp_tool_name, parse_project_mcp_json, parse_trusted_mcp_json, transport_label,
};
pub use manager::{
    McpManager, McpReadResourceOutput, McpResourceContent, McpResourceInfo,
    McpResourceTemplateInfo,
};
pub use oauth::OAuthLoginFlow;
pub use persistence::{InMemoryMcpPersistence, McpPersistence};
pub use tools::{
    ListMcpResourceTemplatesTool, ListMcpResourcesTool, ReadMcpResourceTool, ToolSearchTool,
    builtin_mcp_tools,
};
