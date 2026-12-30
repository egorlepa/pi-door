pub mod actor;
pub mod adapters;
pub mod agent_bus;
pub mod background;
pub mod prompt;
pub mod runtime;
pub mod session_search;
pub mod system_tools;
pub mod web_search;

#[cfg(test)]
mod tests;

pub use actor::{SessionActor, SessionHandle};
pub use adapters::{StoreBlobSink, StoreMcpPersistence};
pub use agent_bus::{
    AgentListTool, AgentSendTool, AgentSpawnTool, AgentStopTool, AgentTemplate, LocalAgentBus,
    discover_agent_templates, load_agent_template, render_agents_section, render_nodes_section,
};
pub use background::{BgStopTool, MonitorTool, ProcessSupervisor};
pub use prompt::{
    DynamicSections, PrefixInputs, build_fixed_prefix, build_project_context, compile_messages, diff_tail_sections,
    estimate_entry_tokens, extract_compaction_summary, find_compaction_keep_from,
    latest_compaction_index, load_auto_title_prompt, load_compaction_prompt,
    load_web_search_prompt, prefix_inputs_for_session, render_deferred_tools_section,
    visible_branch_entries,
};
pub use runtime::NodeRuntime;
pub use system_tools::{PendingArchiveSlot, SessionArchiveTool, SessionReadTool, SessionSearchTool, WebSearchTool};
