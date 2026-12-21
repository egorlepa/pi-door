/// Built-in Lua 5.4 hook that rewrites `bash` tool commands via `rtk rewrite`.
///
/// Handles the full `rtk rewrite` exit-code protocol:
/// - `0` / `3`: rewrite command when stdout is non-empty and differs from input
/// - `1`: no rewrite (pass through unchanged)
/// - `2`: deny matched (block if stdout carries a message, else pass through)
/// - any other exit / unavailable binary: leave the tool call untouched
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

    local res = door.exec("rtk", { "rewrite", "--", cmd }, call.cwd)
    if type(res) ~= "table" or type(res.stdout) ~= "string" then
        return nil
    end

    local out = res.stdout:gsub("^%s+", ""):gsub("%s+$", "")

    -- rtk rewrite exit codes:
    -- 0: rewrite printed (allow rules matched)
    -- 1: no rewrite (pass through unchanged)
    -- 2: deny matched (empty stdout -> pass through; non-empty -> block)
    -- 3: rewrite printed (ask/no-rule matched; still a valid rewrite)
    if res.exit_code == 2 then
        if out ~= "" then
            return { action = "block", reason = out }
        end
        return nil
    end

    if res.exit_code ~= 0 and res.exit_code ~= 3 then
        return nil
    end

    if out == "" or out == cmd then
        return nil
    end

    local next_args = {}
    for k, v in pairs(args) do
        next_args[k] = v
    end
    next_args.command = out

    return { action = "rewrite", args = next_args }
end)
"#;
