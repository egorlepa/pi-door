pub mod catalog;
pub mod rtk;
pub mod runtime;
pub mod types;

pub use catalog::{LuaExtCatalog, compile_lua_source};
pub use rtk::DEFAULT_RTK_HOOK_LUA;
pub use runtime::SessionLuaRuntime;
pub use types::{
    BeforeTurnContext, HookError, HookScriptBundle, SessionStartContext, SessionStartNotice,
    SlashCommandInfo, SlashCommandResult, SystemSectionPatch, ToolCallContext, ToolCallDecision,
    ToolResultContext, ToolResultPatch,
};

#[cfg(test)]
mod tests;
