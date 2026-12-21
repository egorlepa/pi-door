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
    FromLua, Function, HookTriggers, Lua, LuaOptions, LuaSerdeExt, RegistryKey, StdLib, Table,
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

struct OrderedMap<T> {
    map: HashMap<String, T>,
    order: Vec<String>,
}

impl<T> Default for OrderedMap<T> {
    fn default() -> Self {
        Self { map: HashMap::new(), order: Vec::new() }
    }
}

impl<T> OrderedMap<T> {
    fn insert(&mut self, key: String, val: T) -> bool {
        let replaced = self.map.contains_key(&key);
        if !replaced {
            self.order.push(key.clone());
        }
        self.map.insert(key, val);
        replaced
    }

    fn get(&self, key: &str) -> Option<&T> {
        self.map.get(key)
    }

    fn iter(&self) -> impl Iterator<Item = &T> {
        self.order.iter().filter_map(|k| self.map.get(k))
    }
}

#[derive(Default)]
struct RegistryState {
    current_script: String,
    session_start: Vec<HandlerEntry>,
    before_turn: Vec<HandlerEntry>,
    tool_call: Vec<HandlerEntry>,
    tool_result: Vec<HandlerEntry>,
    commands: OrderedMap<CommandEntry>,
    tools: OrderedMap<ToolEntry>,
}

struct VmInstance {
    lua: Lua,
    registry: Arc<StdMutex<RegistryState>>,
    deadline_ms: Arc<AtomicU64>,
    loaded_scripts: Vec<String>,
    load_errors: Vec<HookError>,
}

fn ext_err(hook: impl Into<String>, message: impl Into<String>) -> DoorError {
    DoorError::Extension { hook: hook.into(), message: message.into() }
}

fn lock_reg_mlua(
    registry: &StdMutex<RegistryState>,
) -> mlua::Result<std::sync::MutexGuard<'_, RegistryState>> {
    registry
        .lock()
        .map_err(|_| mlua::Error::runtime("lua registry lock poisoned"))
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
        let instance = build_vm(&catalog.snapshot(), &config, base_instant).await?;
        let rt = Self {
            config,
            base_instant,
            vm: AsyncMutex::new(instance),
            commands_cache: StdMutex::default(),
            tools_cache: StdMutex::default(),
            loaded_scripts_cache: StdMutex::default(),
            load_errors_cache: StdMutex::default(),
        };
        let guard = rt.vm.lock().await;
        rt.sync_caches(&guard);
        drop(guard);
        Ok(rt)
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

    fn sync_caches(&self, instance: &VmInstance) {
        let (cmds, tools) = instance.registry.lock().map_or_else(
            |_| (Vec::new(), Vec::new()),
            |reg| {
                (
                    reg.commands.iter().map(|c| c.info.clone()).collect(),
                    reg.tools.iter().map(|t| t.definition.clone()).collect(),
                )
            },
        );
        set_mutex(&self.commands_cache, cmds);
        set_mutex(&self.tools_cache, tools);
        set_mutex(&self.loaded_scripts_cache, instance.loaded_scripts.clone());
        set_mutex(&self.load_errors_cache, instance.load_errors.clone());
    }

    /// Rebuilds the session VM cleanly from an updated `LuaExtCatalog`.
    pub async fn reload(&self, catalog: &LuaExtCatalog) -> DoorResult<usize> {
        let new_instance = build_vm(&catalog.snapshot(), &self.config, self.base_instant).await?;
        let count = new_instance.loaded_scripts.len();
        let mut guard = self.vm.lock().await;
        *guard = new_instance;
        self.sync_caches(&guard);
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

    async fn run_event_handlers<S, C: serde::Serialize>(
        &self,
        event: &str,
        state: &mut S,
        mut build_ctx: impl FnMut(&S) -> C,
        mut on_value: impl FnMut(&mut S, &Lua, &str, LuaValue) -> Result<bool, String>,
    ) -> DoorResult<()> {
        if !self.config.enabled {
            return Ok(());
        }
        let vm = self.vm.lock().await;
        for (source, func) in collect_handlers(&vm.lua, &vm.registry, event) {
            let arg = to_lua_value(&vm.lua, &build_ctx(state))
                .map_err(|e| ext_err(&source, format!("failed to serialize {event} context: {e}")))?;
            match invoke_with_timeout(
                &vm.deadline_ms,
                self.base_instant,
                self.timeout(),
                func.call_async::<LuaValue>(arg),
            )
            .await
            {
                Ok(val) => match on_value(state, &vm.lua, &source, val) {
                    Ok(true) => {}
                    Ok(false) => break,
                    Err(msg) => {
                        warn!(hook = %source, event, error = %msg, "invalid {event} return value; isolating error");
                    }
                },
                Err(err) => {
                    warn!(hook = %source, event, error = %err.message, timed_out = err.timed_out, "{event} hook failed; isolating error");
                }
            }
        }
        Ok(())
    }

    async fn invoke_registered<R>(
        &self,
        kind: &str,
        name: &str,
        lookup: impl FnOnce(&RegistryState) -> Option<(&str, &RegistryKey)>,
        build_args: impl FnOnce(&Lua, &str) -> DoorResult<(LuaValue, Table)>,
        parse: impl FnOnce(&Lua, LuaValue) -> Result<R, String>,
    ) -> DoorResult<Option<R>> {
        if !self.config.enabled {
            return Ok(None);
        }
        let vm = self.vm.lock().await;
        let (source, func) = {
            let reg = vm
                .registry
                .lock()
                .map_err(|_| DoorError::Internal("lua registry lock poisoned".into()))?;
            let Some((src, key)) = lookup(&reg) else {
                return Ok(None);
            };
            let func = vm
                .lua
                .registry_value::<Function>(key)
                .map_err(|e| ext_err(src, format!("failed to resolve {kind} '{name}': {e}")))?;
            (src.to_string(), func)
        };

        let (arg, ctx_table) = build_args(&vm.lua, &source)?;
        let value = invoke_with_timeout(
            &vm.deadline_ms,
            self.base_instant,
            self.timeout(),
            func.call_async::<LuaValue>((arg, ctx_table)),
        )
        .await
        .map_err(|err| {
            warn!(hook = %source, name = %name, kind, error = %err.message, timed_out = err.timed_out, "{kind} failed");
            ext_err(&source, err.message)
        })?;

        parse(&vm.lua, value)
            .map(Some)
            .map_err(|msg| ext_err(source, msg))
    }

    /// Fires all `session_start` hooks in load order, isolating errors and timeouts.
    pub async fn fire_session_start(
        &self,
        ctx: &SessionStartContext,
    ) -> DoorResult<Vec<SessionStartNotice>> {
        let mut notices = Vec::new();
        self.run_event_handlers(EVENT_SESSION_START, &mut notices, |_| ctx, |out, lua, source, value| {
            match value {
                LuaValue::Nil => {}
                LuaValue::String(s) => {
                    if let Ok(text) = s.to_str() && !text.is_empty() {
                        out.push(SessionStartNotice { source: source.to_string(), notice: Some(text.to_string()), metadata: None });
                    }
                }
                other => {
                    let meta = from_lua_value::<Value>(lua, other).map_err(|e| e.to_string())?;
                    let notice = meta.get("notice").and_then(Value::as_str).map(ToOwned::to_owned);
                    out.push(SessionStartNotice { source: source.to_string(), notice, metadata: Some(meta) });
                }
            }
            Ok(true)
        })
        .await?;
        Ok(notices)
    }

    /// Fires all `before_turn` hooks in load order and collects tail system update sections.
    pub async fn fire_before_turn(
        &self,
        ctx: &BeforeTurnContext,
    ) -> DoorResult<Vec<SystemSectionPatch>> {
        let mut patches = Vec::new();
        self.run_event_handlers(EVENT_BEFORE_TURN, &mut patches, |_| ctx, |out, _lua, source, value| {
            out.extend(parse_before_turn_value(source, value)?);
            Ok(true)
        })
        .await?;
        Ok(patches)
    }

    /// Chains all `tool_call` hooks in load order.
    ///
    /// A hook returning `{ action = "rewrite", args = ... }` passes rewritten args to
    /// subsequent hooks. Returning `{ action = "block", reason = ... }` stops chaining
    /// immediately and returns `ToolCallDecision::Block`.
    pub async fn fire_tool_call(&self, ctx: &ToolCallContext) -> DoorResult<ToolCallDecision> {
        let mut state = (ctx.args.clone(), false, None::<String>);
        self.run_event_handlers(
            EVENT_TOOL_CALL,
            &mut state,
            |(args, _, _)| ToolCallContext {
                tool_name: ctx.tool_name.clone(),
                args: args.clone(),
                cwd: ctx.cwd.clone(),
                session_id: ctx.session_id.clone(),
            },
            |(args, rewritten, blocked), lua, _source, value| match parse_tool_call_decision(lua, value)? {
                ToolCallDecision::Allow => Ok(true),
                ToolCallDecision::Rewrite(next) => { *args = next; *rewritten = true; Ok(true) }
                ToolCallDecision::Block(reason) => { *blocked = Some(reason); Ok(false) }
            },
        )
        .await?;
        let (args, rewritten, blocked) = state;
        Ok(match blocked {
            Some(reason) => ToolCallDecision::Block(reason),
            None if rewritten => ToolCallDecision::Rewrite(args),
            None => ToolCallDecision::Allow,
        })
    }

    /// Chains all `tool_result` hooks in load order and returns any combined patch.
    pub async fn fire_tool_result(
        &self,
        ctx: &ToolResultContext,
    ) -> DoorResult<Option<ToolResultPatch>> {
        let mut state = (ctx.text.clone(), ctx.is_error, false);
        self.run_event_handlers(
            EVENT_TOOL_RESULT,
            &mut state,
            |(text, is_error, _)| ToolResultContext {
                tool_name: ctx.tool_name.clone(),
                text: text.clone(),
                is_error: *is_error,
                cwd: ctx.cwd.clone(),
            },
            |(text, is_error, changed), _lua, _source, value| match value {
                LuaValue::Nil => Ok(true),
                LuaValue::Table(tbl) => {
                    if let Ok(Some(t)) = tbl.get::<Option<String>>("text") { *text = t; *changed = true; }
                    if let Ok(Some(e)) = tbl.get::<Option<bool>>("is_error") { *is_error = e; *changed = true; }
                    Ok(true)
                }
                _ => Err("expected table or nil".to_string()),
            },
        )
        .await?;
        let (text, is_error, changed) = state;
        Ok(changed.then_some(ToolResultPatch { text, is_error }))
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
        Ok(self
            .invoke_registered(
                "command",
                name,
                |reg| reg.commands.get(name).map(|e| (e.info.source.as_str(), &e.callback)),
                |lua, source| {
                    let arg = LuaValue::String(
                        lua.create_string(args)
                            .map_err(|e| ext_err(source, format!("failed to build command args: {e}")))?,
                    );
                    let ctx = build_ctx_table(
                        lua,
                        source,
                        "command",
                        &[("name", name), ("args", args), ("cwd", cwd), ("session_id", session_id)],
                    )?;
                    Ok((arg, ctx))
                },
                |_lua, value| parse_slash_command_result(value),
            )
            .await?
            .unwrap_or_default())
    }

    /// Invokes a tool registered via `door.register_tool`.
    pub async fn call_registered_tool(
        &self,
        name: &str,
        args: Value,
        cwd: &str,
        session_id: &str,
    ) -> DoorResult<ToolOutput> {
        self.invoke_registered(
            "tool",
            name,
            |reg| reg.tools.get(name).map(|e| (e.definition.source.as_str(), &e.callback)),
            |lua, source| {
                let lua_args = to_lua_value(lua, &args)
                    .map_err(|e| ext_err(source, format!("failed to serialize tool args: {e}")))?;
                let ctx = build_ctx_table(
                    lua,
                    source,
                    "tool",
                    &[("tool_name", name), ("cwd", cwd), ("session_id", session_id)],
                )?;
                Ok((lua_args, ctx))
            },
            parse_tool_output,
        )
        .await?
        .ok_or_else(|| DoorError::NotFound(format!("lua tool '{name}' not found")))
    }
}

fn build_ctx_table(
    lua: &Lua,
    source: &str,
    kind: &str,
    fields: &[(&str, &str)],
) -> DoorResult<Table> {
    let tbl = lua
        .create_table()
        .map_err(|e| ext_err(source, format!("failed to build {kind} context: {e}")))?;
    for &(k, v) in fields {
        tbl.set(k, v)
            .map_err(|e| ext_err(source, format!("failed to populate {kind} context: {e}")))?;
    }
    Ok(tbl)
}

async fn build_vm(
    bundles: &[HookScriptBundle],
    config: &HooksConfig,
    base_instant: Instant,
) -> DoorResult<VmInstance> {
    let rt_err = |msg: &'static str| move |e: mlua::Error| ext_err("runtime", format!("{msg}: {e}"));
    let safe_libs =
        StdLib::TABLE | StdLib::STRING | StdLib::UTF8 | StdLib::MATH | StdLib::COROUTINE;
    let lua = Lua::new_with(safe_libs, LuaOptions::new())
        .map_err(rt_err("failed to create Lua VM"))?;

    if let Err(e) = lua.set_memory_limit(VM_MEMORY_LIMIT_BYTES) {
        warn!(error = %e, "failed to set Lua VM memory limit");
    }
    strip_unsafe_globals(&lua).map_err(rt_err("failed to sandbox Lua globals"))?;

    let deadline_ms = Arc::new(AtomicU64::new(NO_DEADLINE));
    install_instruction_hook(&lua, Arc::clone(&deadline_ms), base_instant)
        .map_err(rt_err("failed to install Lua timeout hook"))?;

    let registry = Arc::new(StdMutex::new(RegistryState::default()));
    let max_timeout = timeout_from_config(config);
    install_door_api(
        &lua,
        Arc::clone(&registry),
        Arc::clone(&deadline_ms),
        base_instant,
        max_timeout,
    )
    .map_err(rt_err("failed to install door Lua API"))?;

    let mut loaded_scripts = Vec::new();
    let mut load_errors = Vec::new();

    if config.enabled {
        for bundle in bundles {
            if let Ok(mut reg) = registry.lock() {
                reg.current_script = bundle.name.clone();
            }
            let func = match lua
                .load(&bundle.bytecode)
                .set_name(format!("@{}", bundle.name))
                .set_mode(ChunkMode::Binary)
                .into_function()
            {
                Ok(f) => f,
                Err(e) => {
                    let message = format!("failed to load bytecode: {e}");
                    warn!(hook = %bundle.name, error = %message, "isolating Lua hook load error");
                    load_errors.push(HookError {
                        hook: bundle.name.clone(),
                        event: "load".to_string(),
                        message,
                        timed_out: false,
                    });
                    continue;
                }
            };

            match invoke_with_timeout(&deadline_ms, base_instant, max_timeout, func.call_async::<()>(())).await {
                Ok(()) => loaded_scripts.push(bundle.name.clone()),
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

    Ok(VmInstance { lua, registry, deadline_ms, loaded_scripts, load_errors })
}

fn strip_unsafe_globals(lua: &Lua) -> mlua::Result<()> {
    let globals = lua.globals();
    for name in [
        "io", "os", "package", "debug", "dofile", "loadfile", "require", "load", "collectgarbage",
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
        if deadline != NO_DEADLINE && base_instant.elapsed().as_millis() as u64 >= deadline {
            return Err(mlua::Error::runtime("hook execution timed out"));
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
        door.set(
            "on",
            lua.create_function(move |lua, (event, callback): (String, Function)| {
                let key = lua.create_registry_value(callback)?;
                let mut reg = lock_reg_mlua(&registry)?;
                let entry = HandlerEntry { source: reg.current_script.clone(), callback: key };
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
            })?,
        )?;
    }

    // door.register_command(name, description, fn)
    {
        let registry = Arc::clone(&registry);
        door.set(
            "register_command",
            lua.create_function(
                move |lua, (name, description, callback): (String, String, Function)| {
                    let name = name.trim().trim_start_matches('/').to_string();
                    if name.is_empty() {
                        return Err(mlua::Error::runtime("command name must not be empty"));
                    }
                    let key = lua.create_registry_value(callback)?;
                    let mut reg = lock_reg_mlua(&registry)?;
                    let source = reg.current_script.clone();
                    if reg.commands.insert(
                        name.clone(),
                        CommandEntry {
                            info: SlashCommandInfo { name: name.clone(), description, source: source.clone() },
                            callback: key,
                        },
                    ) {
                        warn!(command = %name, hook = %source, "overriding previously registered Lua slash command");
                    }
                    Ok(())
                },
            )?,
        )?;
    }

    // door.register_tool({ name, description, parameters, exposure }, fn)
    {
        let registry = Arc::clone(&registry);
        door.set(
            "register_tool",
            lua.create_function(move |lua, (spec, callback): (Table, Function)| {
                let name = spec
                    .get::<String>("name")
                    .map_err(|_| mlua::Error::runtime("tool definition requires string field 'name'"))?
                    .trim()
                    .to_string();
                if name.is_empty() {
                    return Err(mlua::Error::runtime("tool name must not be empty"));
                }
                let description = spec.get::<String>("description").map_err(|_| {
                    mlua::Error::runtime("tool definition requires string field 'description'")
                })?;
                let parameters = match spec.get::<LuaValue>("parameters")? {
                    LuaValue::Nil => serde_json::json!({ "type": "object", "properties": {} }),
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
                let mut reg = lock_reg_mlua(&registry)?;
                let source = format!("lua:{}", reg.current_script);
                if reg.tools.insert(
                    name.clone(),
                    ToolEntry {
                        definition: ToolDefinition {
                            name: name.clone(),
                            description,
                            parameters,
                            exposure,
                            source: source.clone(),
                        },
                        callback: key,
                    },
                ) {
                    warn!(tool = %name, hook = %source, "overriding previously registered Lua tool");
                }
                Ok(())
            })?,
        )?;
    }

    // door.log(level, msg)
    {
        let registry = Arc::clone(&registry);
        door.set(
            "log",
            lua.create_function(move |_, (level, msg): (String, String)| {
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
            })?,
        )?;
    }

    // door.exec(cmd, args?, cwd?) -> { ok, exit_code, stdout, stderr, timed_out }
    door.set(
        "exec",
        lua.create_async_function(
            move |lua, (cmd, args, cwd): (String, Option<Vec<String>>, Option<String>)| {
                let deadline_ms = Arc::clone(&deadline_ms);
                async move {
                    let timeout = compute_remaining_timeout(
                        deadline_ms.load(Ordering::Relaxed),
                        base_instant,
                        max_timeout,
                    );
                    let res = run_exec_helper(cmd, args.unwrap_or_default(), cwd, timeout).await;
                    let tbl = lua.create_table()?;
                    tbl.set("ok", res.exit_code == 0 && !res.timed_out)?;
                    tbl.set("exit_code", res.exit_code)?;
                    tbl.set("stdout", res.stdout)?;
                    tbl.set("stderr", res.stderr)?;
                    tbl.set("timed_out", res.timed_out)?;
                    Ok(tbl)
                }
            },
        )?,
    )?;

    lua.globals().set("door", door)?;
    Ok(())
}

struct ExecOutcome {
    exit_code: i32,
    stdout: String,
    stderr: String,
    timed_out: bool,
}

impl ExecOutcome {
    fn err(stderr: impl Into<String>, timed_out: bool) -> Self {
        Self { exit_code: -1, stdout: String::new(), stderr: stderr.into(), timed_out }
    }
}

async fn run_exec_helper(
    cmd: String,
    args: Vec<String>,
    cwd: Option<String>,
    timeout: Duration,
) -> ExecOutcome {
    if cmd.trim().is_empty() {
        return ExecOutcome::err("empty command", false);
    }
    if timeout.is_zero() {
        return ExecOutcome::err("command timed out", true);
    }

    let mut command = Command::new(&cmd);
    command
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = cwd.filter(|d| !d.is_empty()) {
        command.current_dir(dir);
    }

    match tokio::time::timeout(timeout, command.output()).await {
        Ok(Ok(output)) => ExecOutcome {
            exit_code: output.status.code().unwrap_or(-1),
            stdout: truncate_utf8_lossy(&output.stdout, MAX_EXEC_OUTPUT_BYTES),
            stderr: truncate_utf8_lossy(&output.stderr, MAX_EXEC_OUTPUT_BYTES),
            timed_out: false,
        },
        Ok(Err(e)) => ExecOutcome::err(e.to_string(), false),
        Err(_) => ExecOutcome::err(format!("command timed out after {}ms", timeout.as_millis()), true),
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
    if now >= deadline { Duration::ZERO } else { Duration::from_millis(deadline - now).min(max_timeout) }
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
    let deadline = base_instant.elapsed().as_millis().saturating_add(timeout.as_millis()) as u64;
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
    Duration::from_millis(if config.timeout_ms == 0 { 5000 } else { config.timeout_ms })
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

fn tbl_get<T: FromLua>(tbl: &Table, key: &str) -> Result<T, String> {
    tbl.get(key).map_err(|e| e.to_string())
}

fn lua_str(s: mlua::LuaString) -> Result<String, String> {
    s.to_str().map(|v| v.to_string()).map_err(|e| e.to_string())
}

fn lua_to_json_str(lua: &Lua, val: LuaValue, ctx: &str) -> Result<String, String> {
    let json = from_lua_value::<Value>(lua, val).map_err(|e| format!("{ctx}: {e}"))?;
    serde_json::to_string(&json).map_err(|e| e.to_string())
}

fn parse_before_turn_value(
    default_section: &str,
    value: LuaValue,
) -> Result<Vec<SystemSectionPatch>, String> {
    let push_if_nonempty = |out: &mut Vec<SystemSectionPatch>, section: String, content: String| {
        if !content.is_empty() {
            out.push(SystemSectionPatch { section, content });
        }
    };
    match value {
        LuaValue::Nil => Ok(Vec::new()),
        LuaValue::String(s) => {
            let mut out = Vec::new();
            push_if_nonempty(&mut out, default_section.to_string(), lua_str(s)?);
            Ok(out)
        }
        LuaValue::Table(tbl) => {
            if let (Ok(Some(section)), Ok(Some(content))) =
                (tbl.get::<Option<String>>("section"), tbl.get::<Option<String>>("content"))
            {
                let mut out = Vec::new();
                push_if_nonempty(&mut out, section, content);
                return Ok(out);
            }
            let mut patches = Vec::new();
            for item in tbl.sequence_values::<LuaValue>() {
                match item.map_err(|e| e.to_string())? {
                    LuaValue::String(s) => {
                        push_if_nonempty(&mut patches, default_section.to_string(), lua_str(s)?);
                    }
                    LuaValue::Table(entry) => {
                        let section = tbl_get::<Option<String>>(&entry, "section")?
                            .unwrap_or_else(|| default_section.to_string());
                        let content = entry
                            .get::<String>("content")
                            .map_err(|_| "before_turn entry missing string field 'content'".to_string())?;
                        push_if_nonempty(&mut patches, section, content);
                    }
                    LuaValue::Nil => {}
                    _ => {
                        return Err("before_turn list entries must be strings or { section, content } tables".to_string());
                    }
                }
            }
            Ok(patches)
        }
        _ => Err("before_turn must return nil, string, { section, content }, or a list of those".to_string()),
    }
}

fn parse_tool_call_decision(lua: &Lua, value: LuaValue) -> Result<ToolCallDecision, String> {
    match value {
        LuaValue::Nil => Ok(ToolCallDecision::Allow),
        LuaValue::Table(tbl) => {
            let action = tbl_get::<Option<String>>(&tbl, "action")?
                .unwrap_or_else(|| "allow".to_string());
            match action.as_str() {
                "allow" => Ok(ToolCallDecision::Allow),
                "rewrite" => {
                    let args_val = tbl_get::<LuaValue>(&tbl, "args")?;
                    if matches!(args_val, LuaValue::Nil) {
                        return Err("tool_call rewrite requires 'args'".to_string());
                    }
                    let json_args = from_lua_value::<Value>(lua, args_val)
                        .map_err(|e| format!("failed to deserialize rewritten args: {e}"))?;
                    Ok(ToolCallDecision::Rewrite(json_args))
                }
                "block" => Ok(ToolCallDecision::Block(
                    tbl_get::<Option<String>>(&tbl, "reason")?
                        .unwrap_or_else(|| "blocked by hook".to_string()),
                )),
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
        LuaValue::Nil => Ok(SlashCommandResult { handled: true, output: None, inject_prompt: None }),
        LuaValue::String(s) => Ok(SlashCommandResult { handled: true, output: Some(lua_str(s)?), inject_prompt: None }),
        LuaValue::Table(tbl) => Ok(SlashCommandResult {
            handled: tbl_get::<Option<bool>>(&tbl, "handled")?.unwrap_or(true),
            output: tbl_get(&tbl, "output")?,
            inject_prompt: tbl_get(&tbl, "inject_prompt")?,
        }),
        _ => Err("slash command must return nil, string, or result table".to_string()),
    }
}

fn parse_tool_output(lua: &Lua, value: LuaValue) -> Result<ToolOutput, String> {
    match value {
        LuaValue::Nil => Ok(ToolOutput::text("")),
        LuaValue::String(s) => Ok(ToolOutput::text(lua_str(s)?)),
        LuaValue::Table(tbl) => {
            let is_error = tbl_get::<Option<bool>>(&tbl, "is_error")?.unwrap_or(false);
            let details = match tbl_get::<LuaValue>(&tbl, "details")? {
                LuaValue::Nil => None,
                val => Some(
                    from_lua_value::<Value>(lua, val)
                        .map_err(|e| format!("failed to deserialize tool details: {e}"))?,
                ),
            };
            let content_val = tbl_get::<LuaValue>(&tbl, "content")?;
            let content = if !matches!(content_val, LuaValue::Nil) {
                from_lua_value::<Vec<ContentBlock>>(lua, content_val)
                    .map_err(|e| format!("failed to deserialize tool content blocks: {e}"))?
            } else if let Some(text) = tbl_get::<Option<String>>(&tbl, "text")? {
                vec![ContentBlock::Text { text }]
            } else {
                vec![ContentBlock::Text {
                    text: lua_to_json_str(lua, LuaValue::Table(tbl), "failed to serialize tool table output")?,
                }]
            };
            Ok(ToolOutput { content, is_error, display: None, details })
        }
        other => Ok(ToolOutput::text(lua_to_json_str(
            lua,
            other,
            "failed to serialize tool output",
        )?)),
    }
}

fn get_mutex<T: Clone>(m: &StdMutex<T>) -> T {
    m.lock().unwrap_or_else(|p| p.into_inner()).clone()
}

fn set_mutex<T>(m: &StdMutex<T>, value: T) {
    *m.lock().unwrap_or_else(|p| p.into_inner()) = value;
}
