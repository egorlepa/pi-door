use crate::catalog::LuaExtCatalog;
use crate::types::{
    BeforeTurnContext, HookError, HookScriptBundle, SessionStartContext, SessionStartNotice,
    SlashCommandInfo, SlashCommandResult, SystemSectionPatch, ToolCallContext, ToolCallDecision,
    ToolResultContext, ToolResultPatch,
};
use door_proto::{
    ContentBlock, DoorError, DoorResult, HooksConfig, ToolDefinition, ToolExposure, ToolOutput,
};
use mlua::chunk::ChunkMode;
use mlua::serde::ser::Options as SerializeOptions;
use mlua::{
    Function, HookTriggers, Lua, LuaOptions, LuaSerdeExt, RegistryKey, StdLib, Table,
    Value as LuaValue, VmState,
};
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::Mutex as AsyncMutex;
use tracing::{debug, error, info, trace, warn};

const VM_MEMORY_LIMIT_BYTES: usize = 64 * 1024 * 1024;
const INSTRUCTION_HOOK_INTERVAL: u32 = 10_000;
const MAX_EXEC_OUTPUT_BYTES: usize = 1024 * 1024;
const NO_DEADLINE: u64 = u64::MAX;

const EVENT_SESSION_START: &str = "session_start";
const EVENT_BEFORE_TURN: &str = "before_turn";
const EVENT_TOOL_CALL: &str = "tool_call";
const EVENT_TOOL_RESULT: &str = "tool_result";

struct HandlerEntry {
    source: String,
    callback: RegistryKey,
}

struct CommandEntry {
    info: SlashCommandInfo,
    callback: RegistryKey,
}

struct ToolEntry {
    definition: ToolDefinition,
    callback: RegistryKey,
}

#[derive(Default)]
struct RegistryState {
    current_script: String,
    session_start: Vec<HandlerEntry>,
    before_turn: Vec<HandlerEntry>,
    tool_call: Vec<HandlerEntry>,
    tool_result: Vec<HandlerEntry>,
    commands: HashMap<String, CommandEntry>,
    command_order: Vec<String>,
    tools: HashMap<String, ToolEntry>,
    tool_order: Vec<String>,
}

struct VmInstance {
    lua: Lua,
    registry: Arc<StdMutex<RegistryState>>,
    deadline_ms: Arc<AtomicU64>,
    loaded_scripts: Vec<String>,
    load_errors: Vec<HookError>,
}

/// Per-session isolated sandboxed Lua 5.4 runtime.
///
/// Each session creates its own VM instance from a shared `LuaExtCatalog`. All hook
/// invocations enforce `HooksConfig.timeout_ms` via both `tokio::time::timeout` and a
/// Lua VM instruction hook so synchronous infinite loops cannot stall the runtime.
pub struct SessionLuaRuntime {
    config: HooksConfig,
    base_instant: Instant,
    vm: AsyncMutex<VmInstance>,
    commands_cache: StdMutex<Vec<SlashCommandInfo>>,
    tools_cache: StdMutex<Vec<ToolDefinition>>,
    loaded_scripts_cache: StdMutex<Vec<String>>,
    load_errors_cache: StdMutex<Vec<HookError>>,
}

impl SessionLuaRuntime {
    /// Creates a new isolated session runtime and executes all scripts from `catalog`.
    pub async fn new(catalog: &LuaExtCatalog, config: HooksConfig) -> DoorResult<Self> {
        let base_instant = Instant::now();
        let bundles = catalog.snapshot();
        let instance = build_vm(&bundles, &config, base_instant).await?;

        let commands_cache = snapshot_commands(&instance.registry);
        let tools_cache = snapshot_tools(&instance.registry);
        let loaded_scripts_cache = instance.loaded_scripts.clone();
        let load_errors_cache = instance.load_errors.clone();

        Ok(Self {
            config,
            base_instant,
            vm: AsyncMutex::new(instance),
            commands_cache: StdMutex::new(commands_cache),
            tools_cache: StdMutex::new(tools_cache),
            loaded_scripts_cache: StdMutex::new(loaded_scripts_cache),
            load_errors_cache: StdMutex::new(load_errors_cache),
        })
    }

    /// Creates a runtime with no scripts loaded (useful when hooks are disabled or in tests).
    pub async fn empty(config: HooksConfig) -> DoorResult<Self> {
        Self::new(&LuaExtCatalog::empty(), config).await
    }

    /// Returns whether Lua hooks are enabled for this runtime.
    pub fn is_enabled(&self) -> bool {
        self.config.enabled
    }

    /// Returns the configured per-hook timeout duration.
    pub fn timeout(&self) -> Duration {
        timeout_from_config(&self.config)
    }

    /// Rebuilds the session VM cleanly from an updated `LuaExtCatalog`.
    pub async fn reload(&self, catalog: &LuaExtCatalog) -> DoorResult<usize> {
        let bundles = catalog.snapshot();
        let new_instance = build_vm(&bundles, &self.config, self.base_instant).await?;

        let commands_cache = snapshot_commands(&new_instance.registry);
        let tools_cache = snapshot_tools(&new_instance.registry);
        let loaded_scripts_cache = new_instance.loaded_scripts.clone();
        let load_errors_cache = new_instance.load_errors.clone();
        let count = loaded_scripts_cache.len();

        let mut guard = self.vm.lock().await;
        *guard = new_instance;
        set_mutex(&self.commands_cache, commands_cache);
        set_mutex(&self.tools_cache, tools_cache);
        set_mutex(&self.loaded_scripts_cache, loaded_scripts_cache);
        set_mutex(&self.load_errors_cache, load_errors_cache);
        Ok(count)
    }

    /// Returns the ordered list of script names loaded into this session VM.
    pub fn loaded_scripts(&self) -> Vec<String> {
        get_mutex(&self.loaded_scripts_cache)
    }

    /// Returns any isolated script errors encountered during initialization or reload.
    pub fn load_errors(&self) -> Vec<HookError> {
        get_mutex(&self.load_errors_cache)
    }

    /// Lists all slash commands registered by Lua hooks in registration order.
    pub fn list_commands(&self) -> Vec<SlashCommandInfo> {
        get_mutex(&self.commands_cache)
    }

    /// Lists all tool definitions registered by Lua hooks in registration order.
    pub fn registered_tools(&self) -> Vec<ToolDefinition> {
        get_mutex(&self.tools_cache)
    }

    /// Fires all `session_start` hooks in load order, isolating errors and timeouts.
    pub async fn fire_session_start(
        &self,
        ctx: &SessionStartContext,
    ) -> DoorResult<Vec<SessionStartNotice>> {
        if !self.config.enabled {
            return Ok(Vec::new());
        }
        let vm = self.vm.lock().await;
        let handlers = collect_handlers(&vm.lua, &vm.registry, EVENT_SESSION_START);
        let mut notices = Vec::new();

        for (source, func) in handlers {
            let arg = to_lua_value(&vm.lua, ctx).map_err(|e| DoorError::Extension {
                hook: source.clone(),
                message: format!("failed to serialize session_start context: {e}"),
            })?;
            match invoke_with_timeout(
                &vm.deadline_ms,
                self.base_instant,
                self.timeout(),
                func.call_async::<LuaValue>(arg),
            )
            .await
            {
                Ok(LuaValue::Nil) => {}
                Ok(LuaValue::String(s)) => {
                    if let Ok(text) = s.to_str()
                        && !text.is_empty()
                    {
                        notices.push(SessionStartNotice {
                            source,
                            notice: Some(text.to_string()),
                            metadata: None,
                        });
                    }
                }
                Ok(value) => match from_lua_value::<Value>(&vm.lua, value) {
                    Ok(meta) => {
                        let notice = meta
                            .get("notice")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned);
                        notices.push(SessionStartNotice {
                            source,
                            notice,
                            metadata: Some(meta),
                        });
                    }
                    Err(e) => {
                        warn!(hook = %source, event = EVENT_SESSION_START, error = %e, "invalid session_start return value; isolating error");
                    }
                },
                Err(err) => {
                    warn!(hook = %source, event = EVENT_SESSION_START, error = %err.message, timed_out = err.timed_out, "session_start hook failed; isolating error");
                }
            }
        }

        Ok(notices)
    }

    /// Fires all `before_turn` hooks in load order and collects tail system update sections.
    pub async fn fire_before_turn(
        &self,
        ctx: &BeforeTurnContext,
    ) -> DoorResult<Vec<SystemSectionPatch>> {
        if !self.config.enabled {
            return Ok(Vec::new());
        }
        let vm = self.vm.lock().await;
        let handlers = collect_handlers(&vm.lua, &vm.registry, EVENT_BEFORE_TURN);
        let mut patches = Vec::new();

        for (source, func) in handlers {
            let arg = to_lua_value(&vm.lua, ctx).map_err(|e| DoorError::Extension {
                hook: source.clone(),
                message: format!("failed to serialize before_turn context: {e}"),
            })?;
            match invoke_with_timeout(
                &vm.deadline_ms,
                self.base_instant,
                self.timeout(),
                func.call_async::<LuaValue>(arg),
            )
            .await
            {
                Ok(value) => match parse_before_turn_value(&vm.lua, &source, value) {
                    Ok(mut items) => patches.append(&mut items),
                    Err(msg) => {
                        warn!(hook = %source, event = EVENT_BEFORE_TURN, error = %msg, "invalid before_turn return value; isolating error");
                    }
                },
                Err(err) => {
                    warn!(hook = %source, event = EVENT_BEFORE_TURN, error = %err.message, timed_out = err.timed_out, "before_turn hook failed; isolating error");
                }
            }
        }

        Ok(patches)
    }

    /// Chains all `tool_call` hooks in load order.
    ///
    /// A hook returning `{ action = "rewrite", args = ... }` passes rewritten args to
    /// subsequent hooks. Returning `{ action = "block", reason = ... }` stops chaining
    /// immediately and returns `ToolCallDecision::Block`.
    pub async fn fire_tool_call(&self, ctx: &ToolCallContext) -> DoorResult<ToolCallDecision> {
        if !self.config.enabled {
            return Ok(ToolCallDecision::Allow);
        }
        let vm = self.vm.lock().await;
        let handlers = collect_handlers(&vm.lua, &vm.registry, EVENT_TOOL_CALL);
        let mut current_args = ctx.args.clone();
        let mut rewritten = false;

        for (source, func) in handlers {
            let call_payload = ToolCallContext {
                tool_name: ctx.tool_name.clone(),
                args: current_args.clone(),
                cwd: ctx.cwd.clone(),
                session_id: ctx.session_id.clone(),
            };
            let arg = to_lua_value(&vm.lua, &call_payload).map_err(|e| DoorError::Extension {
                hook: source.clone(),
                message: format!("failed to serialize tool_call context: {e}"),
            })?;
            match invoke_with_timeout(
                &vm.deadline_ms,
                self.base_instant,
                self.timeout(),
                func.call_async::<LuaValue>(arg),
            )
            .await
            {
                Ok(value) => match parse_tool_call_decision(&vm.lua, value) {
                    Ok(ToolCallDecision::Allow) => {}
                    Ok(ToolCallDecision::Rewrite(next_args)) => {
                        current_args = next_args;
                        rewritten = true;
                    }
                    Ok(ToolCallDecision::Block(reason)) => {
                        return Ok(ToolCallDecision::Block(reason));
                    }
                    Err(msg) => {
                        warn!(hook = %source, event = EVENT_TOOL_CALL, error = %msg, "invalid tool_call return value; isolating error");
                    }
                },
                Err(err) => {
                    warn!(hook = %source, event = EVENT_TOOL_CALL, error = %err.message, timed_out = err.timed_out, "tool_call hook failed; isolating error");
                }
            }
        }

        if rewritten {
            Ok(ToolCallDecision::Rewrite(current_args))
        } else {
            Ok(ToolCallDecision::Allow)
        }
    }

    /// Chains all `tool_result` hooks in load order and returns any combined patch.
    pub async fn fire_tool_result(
        &self,
        ctx: &ToolResultContext,
    ) -> DoorResult<Option<ToolResultPatch>> {
        if !self.config.enabled {
            return Ok(None);
        }
        let vm = self.vm.lock().await;
        let handlers = collect_handlers(&vm.lua, &vm.registry, EVENT_TOOL_RESULT);
        let mut current_text = ctx.text.clone();
        let mut current_is_error = ctx.is_error;
        let mut changed = false;

        for (source, func) in handlers {
            let payload = ToolResultContext {
                tool_name: ctx.tool_name.clone(),
                text: current_text.clone(),
                is_error: current_is_error,
                cwd: ctx.cwd.clone(),
            };
            let arg = to_lua_value(&vm.lua, &payload).map_err(|e| DoorError::Extension {
                hook: source.clone(),
                message: format!("failed to serialize tool_result context: {e}"),
            })?;
            match invoke_with_timeout(
                &vm.deadline_ms,
                self.base_instant,
                self.timeout(),
                func.call_async::<LuaValue>(arg),
            )
            .await
            {
                Ok(LuaValue::Nil) => {}
                Ok(LuaValue::Table(tbl)) => {
                    if let Ok(Some(text)) = tbl.get::<Option<String>>("text") {
                        current_text = text;
                        changed = true;
                    }
                    if let Ok(Some(is_error)) = tbl.get::<Option<bool>>("is_error") {
                        current_is_error = is_error;
                        changed = true;
                    }
                }
                Ok(_) => {
                    warn!(hook = %source, event = EVENT_TOOL_RESULT, "invalid tool_result return value (expected table or nil); isolating error");
                }
                Err(err) => {
                    warn!(hook = %source, event = EVENT_TOOL_RESULT, error = %err.message, timed_out = err.timed_out, "tool_result hook failed; isolating error");
                }
            }
        }

        if changed {
            Ok(Some(ToolResultPatch {
                text: current_text,
                is_error: current_is_error,
            }))
        } else {
            Ok(None)
        }
    }

    /// Invokes a registered slash command by name.
    ///
    /// Returns `SlashCommandResult { handled: false, .. }` when no matching command exists.
    pub async fn run_command(
        &self,
        name: &str,
        args: &str,
        cwd: &str,
        session_id: &str,
    ) -> DoorResult<SlashCommandResult> {
        if !self.config.enabled {
            return Ok(SlashCommandResult::default());
        }
        let vm = self.vm.lock().await;
        let lookup = {
            let reg = vm
                .registry
                .lock()
                .map_err(|_| DoorError::Internal("lua registry lock poisoned".into()))?;
            let Some(entry) = reg.commands.get(name) else {
                return Ok(SlashCommandResult::default());
            };
            let func = vm
                .lua
                .registry_value::<Function>(&entry.callback)
                .map_err(|e| DoorError::Extension {
                    hook: entry.info.source.clone(),
                    message: format!("failed to resolve command '{name}': {e}"),
                })?;
            (entry.info.source.clone(), func)
        };
        let (source, func) = lookup;

        let ctx_table = vm.lua.create_table().map_err(|e| DoorError::Extension {
            hook: source.clone(),
            message: format!("failed to build command context: {e}"),
        })?;
        ctx_table
            .set("name", name)
            .and_then(|_| ctx_table.set("args", args))
            .and_then(|_| ctx_table.set("cwd", cwd))
            .and_then(|_| ctx_table.set("session_id", session_id))
            .map_err(|e| DoorError::Extension {
                hook: source.clone(),
                message: format!("failed to populate command context: {e}"),
            })?;

        let value = invoke_with_timeout(
            &vm.deadline_ms,
            self.base_instant,
            self.timeout(),
            func.call_async::<LuaValue>((args.to_string(), ctx_table)),
        )
        .await
        .map_err(|err| {
            warn!(hook = %source, command = %name, error = %err.message, timed_out = err.timed_out, "slash command failed");
            DoorError::Extension {
                hook: source.clone(),
                message: err.message,
            }
        })?;

        parse_slash_command_result(value).map_err(|msg| DoorError::Extension {
            hook: source,
            message: msg,
        })
    }

    /// Invokes a tool registered via `door.register_tool`.
    pub async fn call_registered_tool(
        &self,
        name: &str,
        args: Value,
        cwd: &str,
        session_id: &str,
    ) -> DoorResult<ToolOutput> {
        if !self.config.enabled {
            return Err(DoorError::NotFound(format!("lua tool '{name}' not found")));
        }
        let vm = self.vm.lock().await;
        let (source, func) = {
            let reg = vm
                .registry
                .lock()
                .map_err(|_| DoorError::Internal("lua registry lock poisoned".into()))?;
            let Some(entry) = reg.tools.get(name) else {
                return Err(DoorError::NotFound(format!("lua tool '{name}' not found")));
            };
            let func = vm
                .lua
                .registry_value::<Function>(&entry.callback)
                .map_err(|e| DoorError::Extension {
                    hook: entry.definition.source.clone(),
                    message: format!("failed to resolve tool '{name}': {e}"),
                })?;
            (entry.definition.source.clone(), func)
        };

        let lua_args = to_lua_value(&vm.lua, &args).map_err(|e| DoorError::Extension {
            hook: source.clone(),
            message: format!("failed to serialize tool args: {e}"),
        })?;
        let ctx_table = vm.lua.create_table().map_err(|e| DoorError::Extension {
            hook: source.clone(),
            message: format!("failed to build tool context: {e}"),
        })?;
        ctx_table
            .set("tool_name", name)
            .and_then(|_| ctx_table.set("cwd", cwd))
            .and_then(|_| ctx_table.set("session_id", session_id))
            .map_err(|e| DoorError::Extension {
                hook: source.clone(),
                message: format!("failed to populate tool context: {e}"),
            })?;

        let value = invoke_with_timeout(
            &vm.deadline_ms,
            self.base_instant,
            self.timeout(),
            func.call_async::<LuaValue>((lua_args, ctx_table)),
        )
        .await
        .map_err(|err| {
            warn!(hook = %source, tool = %name, error = %err.message, timed_out = err.timed_out, "lua tool failed");
            DoorError::Extension {
                hook: source.clone(),
                message: err.message,
            }
        })?;

        parse_tool_output(&vm.lua, value).map_err(|msg| DoorError::Extension {
            hook: source,
            message: msg,
        })
    }
}

async fn build_vm(
    bundles: &[HookScriptBundle],
    config: &HooksConfig,
    base_instant: Instant,
) -> DoorResult<VmInstance> {
    let safe_libs =
        StdLib::TABLE | StdLib::STRING | StdLib::UTF8 | StdLib::MATH | StdLib::COROUTINE;
    let lua = Lua::new_with(safe_libs, LuaOptions::new()).map_err(|e| DoorError::Extension {
        hook: "runtime".to_string(),
        message: format!("failed to create Lua VM: {e}"),
    })?;

    if let Err(e) = lua.set_memory_limit(VM_MEMORY_LIMIT_BYTES) {
        warn!(error = %e, "failed to set Lua VM memory limit");
    }

    strip_unsafe_globals(&lua).map_err(|e| DoorError::Extension {
        hook: "runtime".to_string(),
        message: format!("failed to sandbox Lua globals: {e}"),
    })?;

    let deadline_ms = Arc::new(AtomicU64::new(NO_DEADLINE));
    install_instruction_hook(&lua, Arc::clone(&deadline_ms), base_instant).map_err(|e| {
        DoorError::Extension {
            hook: "runtime".to_string(),
            message: format!("failed to install Lua timeout hook: {e}"),
        }
    })?;

    let registry = Arc::new(StdMutex::new(RegistryState::default()));
    let max_timeout = timeout_from_config(config);
    install_door_api(
        &lua,
        Arc::clone(&registry),
        Arc::clone(&deadline_ms),
        base_instant,
        max_timeout,
    )
    .map_err(|e| DoorError::Extension {
        hook: "runtime".to_string(),
        message: format!("failed to install door Lua API: {e}"),
    })?;

    let mut loaded_scripts = Vec::new();
    let mut load_errors = Vec::new();

    if config.enabled {
        for bundle in bundles {
            if let Ok(mut reg) = registry.lock() {
                reg.current_script = bundle.name.clone();
            }
            let chunk = lua
                .load(&bundle.bytecode)
                .set_name(format!("@{}", bundle.name))
                .set_mode(ChunkMode::Binary)
                .into_function();

            let func = match chunk {
                Ok(f) => f,
                Err(e) => {
                    let msg = format!("failed to load bytecode: {e}");
                    warn!(hook = %bundle.name, error = %msg, "isolating Lua hook load error");
                    load_errors.push(HookError {
                        hook: bundle.name.clone(),
                        event: "load".to_string(),
                        message: msg,
                        timed_out: false,
                    });
                    continue;
                }
            };

            match invoke_with_timeout(&deadline_ms, base_instant, max_timeout, func.call_async::<()>(()))
                .await
            {
                Ok(()) => {
                    loaded_scripts.push(bundle.name.clone());
                }
                Err(err) => {
                    warn!(hook = %bundle.name, error = %err.message, timed_out = err.timed_out, "isolating Lua hook init error");
                    load_errors.push(HookError {
                        hook: bundle.name.clone(),
                        event: "load".to_string(),
                        message: err.message,
                        timed_out: err.timed_out,
                    });
                }
            }
        }
    }

    Ok(VmInstance {
        lua,
        registry,
        deadline_ms,
        loaded_scripts,
        load_errors,
    })
}

fn strip_unsafe_globals(lua: &Lua) -> mlua::Result<()> {
    let globals = lua.globals();
    for name in [
        "io",
        "os",
        "package",
        "debug",
        "dofile",
        "loadfile",
        "require",
        "load",
        "collectgarbage",
    ] {
        globals.set(name, LuaValue::Nil)?;
    }
    Ok(())
}

fn install_instruction_hook(
    lua: &Lua,
    deadline_ms: Arc<AtomicU64>,
    base_instant: Instant,
) -> mlua::Result<()> {
    let triggers = HookTriggers::new().every_nth_instruction(INSTRUCTION_HOOK_INTERVAL);
    lua.set_global_hook(triggers, move |_lua, _debug| {
        let deadline = deadline_ms.load(Ordering::Relaxed);
        if deadline != NO_DEADLINE {
            let now = base_instant.elapsed().as_millis() as u64;
            if now >= deadline {
                return Err(mlua::Error::runtime("hook execution timed out"));
            }
        }
        Ok(VmState::Continue)
    })
}

fn install_door_api(
    lua: &Lua,
    registry: Arc<StdMutex<RegistryState>>,
    deadline_ms: Arc<AtomicU64>,
    base_instant: Instant,
    max_timeout: Duration,
) -> mlua::Result<()> {
    let door = lua.create_table()?;

    // door.on(event_name, fn)
    {
        let registry = Arc::clone(&registry);
        let on_fn = lua.create_function(move |lua, (event, callback): (String, Function)| {
            let key = lua.create_registry_value(callback)?;
            let mut reg = registry
                .lock()
                .map_err(|_| mlua::Error::runtime("lua registry lock poisoned"))?;
            let source = reg.current_script.clone();
            let entry = HandlerEntry {
                source,
                callback: key,
            };
            match event.as_str() {
                EVENT_SESSION_START => reg.session_start.push(entry),
                EVENT_BEFORE_TURN => reg.before_turn.push(entry),
                EVENT_TOOL_CALL => reg.tool_call.push(entry),
                EVENT_TOOL_RESULT => reg.tool_result.push(entry),
                other => {
                    return Err(mlua::Error::runtime(format!(
                        "unknown door event '{other}' (expected session_start, before_turn, tool_call, or tool_result)"
                    )));
                }
            }
            Ok(())
        })?;
        door.set("on", on_fn)?;
    }

    // door.register_command(name, description, fn)
    {
        let registry = Arc::clone(&registry);
        let reg_cmd_fn = lua.create_function(
            move |lua, (name, description, callback): (String, String, Function)| {
                let name = name.trim().trim_start_matches('/').to_string();
                if name.is_empty() {
                    return Err(mlua::Error::runtime("command name must not be empty"));
                }
                let key = lua.create_registry_value(callback)?;
                let mut reg = registry
                    .lock()
                    .map_err(|_| mlua::Error::runtime("lua registry lock poisoned"))?;
                let source = reg.current_script.clone();
                if !reg.commands.contains_key(&name) {
                    reg.command_order.push(name.clone());
                } else {
                    warn!(command = %name, hook = %source, "overriding previously registered Lua slash command");
                }
                reg.commands.insert(
                    name.clone(),
                    CommandEntry {
                        info: SlashCommandInfo {
                            name,
                            description,
                            source,
                        },
                        callback: key,
                    },
                );
                Ok(())
            },
        )?;
        door.set("register_command", reg_cmd_fn)?;
    }

    // door.register_tool({ name, description, parameters, exposure }, fn)
    {
        let registry = Arc::clone(&registry);
        let reg_tool_fn = lua.create_function(move |lua, (spec, callback): (Table, Function)| {
            let name: String = spec
                .get::<String>("name")
                .map_err(|_| mlua::Error::runtime("tool definition requires string field 'name'"))?;
            let name = name.trim().to_string();
            if name.is_empty() {
                return Err(mlua::Error::runtime("tool name must not be empty"));
            }
            let description: String = spec.get::<String>("description").map_err(|_| {
                mlua::Error::runtime("tool definition requires string field 'description'")
            })?;
            let parameters = match spec.get::<LuaValue>("parameters")? {
                LuaValue::Nil => serde_json::json!({
                    "type": "object",
                    "properties": {},
                }),
                val => from_lua_value::<Value>(lua, val)
                    .map_err(|e| mlua::Error::runtime(format!("invalid tool parameters schema: {e}")))?,
            };
            let exposure = match spec.get::<Option<String>>("exposure")? {
                None => ToolExposure::Deferred,
                Some(ref s) if s.eq_ignore_ascii_case("eager") => ToolExposure::Eager,
                Some(ref s) if s.eq_ignore_ascii_case("deferred") => ToolExposure::Deferred,
                Some(other) => {
                    return Err(mlua::Error::runtime(format!(
                        "invalid tool exposure '{other}' (expected 'eager' or 'deferred')"
                    )));
                }
            };

            let key = lua.create_registry_value(callback)?;
            let mut reg = registry
                .lock()
                .map_err(|_| mlua::Error::runtime("lua registry lock poisoned"))?;
            let source = format!("lua:{}", reg.current_script);
            if !reg.tools.contains_key(&name) {
                reg.tool_order.push(name.clone());
            } else {
                warn!(tool = %name, hook = %source, "overriding previously registered Lua tool");
            }
            reg.tools.insert(
                name.clone(),
                ToolEntry {
                    definition: ToolDefinition {
                        name,
                        description,
                        parameters,
                        exposure,
                        source,
                    },
                    callback: key,
                },
            );
            Ok(())
        })?;
        door.set("register_tool", reg_tool_fn)?;
    }

    // door.log(level, msg)
    {
        let registry = Arc::clone(&registry);
        let log_fn = lua.create_function(move |_, (level, msg): (String, String)| {
            let hook = registry
                .lock()
                .map(|r| r.current_script.clone())
                .unwrap_or_else(|_| "unknown".to_string());
            match level.to_ascii_lowercase().as_str() {
                "trace" => trace!(hook = %hook, "{msg}"),
                "debug" => debug!(hook = %hook, "{msg}"),
                "warn" | "warning" => warn!(hook = %hook, "{msg}"),
                "error" => error!(hook = %hook, "{msg}"),
                _ => info!(hook = %hook, "{msg}"),
            }
            Ok(())
        })?;
        door.set("log", log_fn)?;
    }

    // door.exec(cmd, args?, cwd?) -> { ok, exit_code, stdout, stderr, timed_out }
    {
        let exec_fn = lua.create_async_function(
            move |lua, (cmd, args, cwd): (String, Option<Vec<String>>, Option<String>)| {
                let deadline_ms = Arc::clone(&deadline_ms);
                async move {
                    let exec_timeout = compute_remaining_timeout(
                        deadline_ms.load(Ordering::Relaxed),
                        base_instant,
                        max_timeout,
                    );
                    let res = run_exec_helper(cmd, args.unwrap_or_default(), cwd, exec_timeout).await;
                    let tbl = lua.create_table()?;
                    tbl.set("ok", res.exit_code == 0 && !res.timed_out)?;
                    tbl.set("exit_code", res.exit_code)?;
                    tbl.set("stdout", res.stdout)?;
                    tbl.set("stderr", res.stderr)?;
                    tbl.set("timed_out", res.timed_out)?;
                    Ok(tbl)
                }
            },
        )?;
        door.set("exec", exec_fn)?;
    }

    lua.globals().set("door", door)?;
    Ok(())
}

struct ExecOutcome {
    exit_code: i32,
    stdout: String,
    stderr: String,
    timed_out: bool,
}

async fn run_exec_helper(
    cmd: String,
    args: Vec<String>,
    cwd: Option<String>,
    timeout: Duration,
) -> ExecOutcome {
    if cmd.trim().is_empty() {
        return ExecOutcome {
            exit_code: -1,
            stdout: String::new(),
            stderr: "empty command".to_string(),
            timed_out: false,
        };
    }
    if timeout.is_zero() {
        return ExecOutcome {
            exit_code: -1,
            stdout: String::new(),
            stderr: "command timed out".to_string(),
            timed_out: true,
        };
    }

    let mut command = Command::new(&cmd);
    command
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = cwd
        && !dir.is_empty()
    {
        command.current_dir(dir);
    }

    match tokio::time::timeout(timeout, command.output()).await {
        Ok(Ok(output)) => ExecOutcome {
            exit_code: output.status.code().unwrap_or(-1),
            stdout: truncate_utf8_lossy(&output.stdout, MAX_EXEC_OUTPUT_BYTES),
            stderr: truncate_utf8_lossy(&output.stderr, MAX_EXEC_OUTPUT_BYTES),
            timed_out: false,
        },
        Ok(Err(e)) => ExecOutcome {
            exit_code: -1,
            stdout: String::new(),
            stderr: e.to_string(),
            timed_out: false,
        },
        Err(_) => ExecOutcome {
            exit_code: -1,
            stdout: String::new(),
            stderr: format!("command timed out after {}ms", timeout.as_millis()),
            timed_out: true,
        },
    }
}

fn truncate_utf8_lossy(bytes: &[u8], max_bytes: usize) -> String {
    if bytes.len() <= max_bytes {
        String::from_utf8_lossy(bytes).into_owned()
    } else {
        let mut s = String::from_utf8_lossy(&bytes[..max_bytes]).into_owned();
        s.push_str("\n[truncated]");
        s
    }
}

fn compute_remaining_timeout(deadline: u64, base_instant: Instant, max_timeout: Duration) -> Duration {
    if deadline == NO_DEADLINE {
        return max_timeout;
    }
    let now = base_instant.elapsed().as_millis() as u64;
    if now >= deadline {
        Duration::ZERO
    } else {
        Duration::from_millis(deadline - now).min(max_timeout)
    }
}

struct InvokeFailure {
    message: String,
    timed_out: bool,
}

async fn invoke_with_timeout<T, F>(
    deadline_ms: &AtomicU64,
    base_instant: Instant,
    timeout: Duration,
    fut: F,
) -> Result<T, InvokeFailure>
where
    F: Future<Output = mlua::Result<T>>,
{
    let deadline = base_instant
        .elapsed()
        .as_millis()
        .saturating_add(timeout.as_millis()) as u64;
    deadline_ms.store(deadline.min(NO_DEADLINE - 1), Ordering::Relaxed);
    let result = tokio::time::timeout(timeout, fut).await;
    deadline_ms.store(NO_DEADLINE, Ordering::Relaxed);

    match result {
        Ok(Ok(val)) => Ok(val),
        Ok(Err(e)) => {
            let message = e.to_string();
            let timed_out = message.contains("hook execution timed out");
            Err(InvokeFailure { message, timed_out })
        }
        Err(_) => Err(InvokeFailure {
            message: format!("hook execution timed out after {}ms", timeout.as_millis()),
            timed_out: true,
        }),
    }
}

fn timeout_from_config(config: &HooksConfig) -> Duration {
    let ms = if config.timeout_ms == 0 {
        5000
    } else {
        config.timeout_ms
    };
    Duration::from_millis(ms)
}

fn to_lua_value<T: serde::Serialize>(lua: &Lua, value: &T) -> mlua::Result<LuaValue> {
    let options = SerializeOptions::new()
        .serialize_none_to_null(false)
        .serialize_unit_to_null(false);
    lua.to_value_with(value, options)
}

fn from_lua_value<T: serde::de::DeserializeOwned>(lua: &Lua, value: LuaValue) -> mlua::Result<T> {
    lua.from_value(value)
}

fn collect_handlers(lua: &Lua, registry: &StdMutex<RegistryState>, event: &str) -> Vec<(String, Function)> {
    let Ok(reg) = registry.lock() else {
        return Vec::new();
    };
    let slice = match event {
        EVENT_SESSION_START => &reg.session_start,
        EVENT_BEFORE_TURN => &reg.before_turn,
        EVENT_TOOL_CALL => &reg.tool_call,
        EVENT_TOOL_RESULT => &reg.tool_result,
        _ => return Vec::new(),
    };
    slice
        .iter()
        .filter_map(|entry| match lua.registry_value::<Function>(&entry.callback) {
            Ok(func) => Some((entry.source.clone(), func)),
            Err(e) => {
                warn!(hook = %entry.source, event = %event, error = %e, "failed to resolve Lua hook handler");
                None
            }
        })
        .collect()
}

fn snapshot_commands(registry: &StdMutex<RegistryState>) -> Vec<SlashCommandInfo> {
    let Ok(reg) = registry.lock() else {
        return Vec::new();
    };
    reg.command_order
        .iter()
        .filter_map(|name| reg.commands.get(name).map(|c| c.info.clone()))
        .collect()
}

fn snapshot_tools(registry: &StdMutex<RegistryState>) -> Vec<ToolDefinition> {
    let Ok(reg) = registry.lock() else {
        return Vec::new();
    };
    reg.tool_order
        .iter()
        .filter_map(|name| reg.tools.get(name).map(|t| t.definition.clone()))
        .collect()
}

fn parse_before_turn_value(
    lua: &Lua,
    default_section: &str,
    value: LuaValue,
) -> Result<Vec<SystemSectionPatch>, String> {
    match value {
        LuaValue::Nil => Ok(Vec::new()),
        LuaValue::String(s) => {
            let content = s.to_str().map_err(|e| e.to_string())?.to_string();
            if content.is_empty() {
                Ok(Vec::new())
            } else {
                Ok(vec![SystemSectionPatch {
                    section: default_section.to_string(),
                    content,
                }])
            }
        }
        LuaValue::Table(tbl) => {
            // Single { section, content } table.
            if let (Ok(Some(section)), Ok(Some(content))) = (
                tbl.get::<Option<String>>("section"),
                tbl.get::<Option<String>>("content"),
            ) {
                if content.is_empty() {
                    return Ok(Vec::new());
                }
                return Ok(vec![SystemSectionPatch { section, content }]);
            }
            // Sequence of { section, content } tables or strings.
            let mut patches = Vec::new();
            for item in tbl.sequence_values::<LuaValue>() {
                let item = item.map_err(|e| e.to_string())?;
                match item {
                    LuaValue::String(s) => {
                        let content = s.to_str().map_err(|e| e.to_string())?.to_string();
                        if !content.is_empty() {
                            patches.push(SystemSectionPatch {
                                section: default_section.to_string(),
                                content,
                            });
                        }
                    }
                    LuaValue::Table(entry) => {
                        let section = entry
                            .get::<Option<String>>("section")
                            .map_err(|e| e.to_string())?
                            .unwrap_or_else(|| default_section.to_string());
                        let content = entry
                            .get::<String>("content")
                            .map_err(|_| "before_turn entry missing string field 'content'".to_string())?;
                        if !content.is_empty() {
                            patches.push(SystemSectionPatch { section, content });
                        }
                    }
                    LuaValue::Nil => {}
                    _ => return Err("before_turn list entries must be strings or { section, content } tables".to_string()),
                }
            }
            let _ = lua;
            Ok(patches)
        }
        _ => Err("before_turn must return nil, string, { section, content }, or a list of those".to_string()),
    }
}

fn parse_tool_call_decision(lua: &Lua, value: LuaValue) -> Result<ToolCallDecision, String> {
    match value {
        LuaValue::Nil => Ok(ToolCallDecision::Allow),
        LuaValue::Table(tbl) => {
            let action = tbl
                .get::<Option<String>>("action")
                .map_err(|e| e.to_string())?
                .unwrap_or_else(|| "allow".to_string());
            match action.as_str() {
                "allow" => Ok(ToolCallDecision::Allow),
                "rewrite" => {
                    let args_val = tbl.get::<LuaValue>("args").map_err(|e| e.to_string())?;
                    if matches!(args_val, LuaValue::Nil) {
                        return Err("tool_call rewrite requires 'args'".to_string());
                    }
                    let json_args = from_lua_value::<Value>(lua, args_val)
                        .map_err(|e| format!("failed to deserialize rewritten args: {e}"))?;
                    Ok(ToolCallDecision::Rewrite(json_args))
                }
                "block" => {
                    let reason = tbl
                        .get::<Option<String>>("reason")
                        .map_err(|e| e.to_string())?
                        .unwrap_or_else(|| "blocked by hook".to_string());
                    Ok(ToolCallDecision::Block(reason))
                }
                other => Err(format!(
                    "unknown tool_call action '{other}' (expected allow, rewrite, or block)"
                )),
            }
        }
        _ => Err("tool_call must return nil or a decision table".to_string()),
    }
}

fn parse_slash_command_result(value: LuaValue) -> Result<SlashCommandResult, String> {
    match value {
        LuaValue::Nil => Ok(SlashCommandResult {
            handled: true,
            output: None,
            inject_prompt: None,
        }),
        LuaValue::String(s) => Ok(SlashCommandResult {
            handled: true,
            output: Some(s.to_str().map_err(|e| e.to_string())?.to_string()),
            inject_prompt: None,
        }),
        LuaValue::Table(tbl) => {
            let handled = tbl
                .get::<Option<bool>>("handled")
                .map_err(|e| e.to_string())?
                .unwrap_or(true);
            let output = tbl
                .get::<Option<String>>("output")
                .map_err(|e| e.to_string())?;
            let inject_prompt = tbl
                .get::<Option<String>>("inject_prompt")
                .map_err(|e| e.to_string())?;
            Ok(SlashCommandResult {
                handled,
                output,
                inject_prompt,
            })
        }
        _ => Err("slash command must return nil, string, or result table".to_string()),
    }
}

fn parse_tool_output(lua: &Lua, value: LuaValue) -> Result<ToolOutput, String> {
    match value {
        LuaValue::Nil => Ok(ToolOutput::text("")),
        LuaValue::String(s) => Ok(ToolOutput::text(s.to_str().map_err(|e| e.to_string())?.to_string())),
        LuaValue::Table(tbl) => {
            let is_error = tbl
                .get::<Option<bool>>("is_error")
                .map_err(|e| e.to_string())?
                .unwrap_or(false);
            let details = match tbl.get::<LuaValue>("details").map_err(|e| e.to_string())? {
                LuaValue::Nil => None,
                val => Some(
                    from_lua_value::<Value>(lua, val)
                        .map_err(|e| format!("failed to deserialize tool details: {e}"))?,
                ),
            };
            let content_val = tbl.get::<LuaValue>("content").map_err(|e| e.to_string())?;
            let content = if !matches!(content_val, LuaValue::Nil) {
                from_lua_value::<Vec<ContentBlock>>(lua, content_val)
                    .map_err(|e| format!("failed to deserialize tool content blocks: {e}"))?
            } else if let Some(text) = tbl
                .get::<Option<String>>("text")
                .map_err(|e| e.to_string())?
            {
                vec![ContentBlock::Text { text }]
            } else {
                let json = from_lua_value::<Value>(lua, LuaValue::Table(tbl))
                    .map_err(|e| format!("failed to serialize tool table output: {e}"))?;
                vec![ContentBlock::Text {
                    text: serde_json::to_string(&json).map_err(|e| e.to_string())?,
                }]
            };
            Ok(ToolOutput {
                content,
                is_error,
                details,
            })
        }
        other => {
            let json = from_lua_value::<Value>(lua, other)
                .map_err(|e| format!("failed to serialize tool output: {e}"))?;
            Ok(ToolOutput::text(
                serde_json::to_string(&json).map_err(|e| e.to_string())?,
            ))
        }
    }
}

fn get_mutex<T: Clone>(m: &StdMutex<T>) -> T {
    match m.lock() {
        Ok(guard) => guard.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    }
}

fn set_mutex<T>(m: &StdMutex<T>, value: T) {
    match m.lock() {
        Ok(mut guard) => *guard = value,
        Err(mut poisoned) => **poisoned.get_mut() = value,
    }
}
