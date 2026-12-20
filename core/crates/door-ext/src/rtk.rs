/// Built-in Lua 5.4 hook that rewrites `bash` tool commands via `rtk rewrite`.
///
/// If `rtk` is unavailable, exits non-zero, or returns an empty/unchanged command,
/// the hook leaves the tool call untouched.
pub const DEFAULT_RTK_HOOK_LUA: &str = r#"-- Default rtk pre-bash command rewriter hook for door.
door.on("tool_call", function(call)
    if call.tool_name ~= "bash" then
        return nil
    end

    local args = call.args
    if type(args) ~= "table" or type(args.command) ~= "string" then
        return nil
    end

    local cmd = args.command
    if cmd == "" then
        return nil
    end

    local res = door.exec("rtk", { "rewrite", cmd }, call.cwd)
    if type(res) ~= "table" or res.exit_code ~= 0 or type(res.stdout) ~= "string" then
        return nil
    end

    local rewritten = res.stdout:gsub("^%s+", ""):gsub("%s+$", "")
    if rewritten == "" or rewritten == cmd then
        return nil
    end

    local next_args = {}
    for k, v in pairs(args) do
        next_args[k] = v
    end
    next_args.command = rewritten

    return { action = "rewrite", args = next_args }
end)
"#;
