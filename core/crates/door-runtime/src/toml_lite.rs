use door_proto::{DoorError, DoorResult};
use serde::de::DeserializeOwned;
use serde_json::{Map, Number, Value};

/// Minimal, zero-dependency TOML parser supporting the subset used by Door config files
/// (`config.toml`, `scopes.toml`, `mcp.toml`): tables, dotted keys, `[[array]]` tables,
/// strings (basic/literal/multiline), booleans, integers, floats, inline arrays (including
/// multiline), inline tables, and `#` comments.
pub fn parse_toml_str<T: DeserializeOwned>(input: &str) -> DoorResult<T> {
    let val = parse_toml_to_value(input)?;
    serde_json::from_value(val)
        .map_err(|e| DoorError::InvalidArgument(format!("failed to deserialize TOML config: {e}")))
}

pub fn parse_toml_to_value(input: &str) -> DoorResult<Value> {
    let mut root = Map::new();
    let mut current_path: Vec<(String, bool)> = Vec::new(); // (segment, is_array_tail)

    let chars: Vec<char> = input.chars().collect();
    let mut i = 0usize;
    let n = chars.len();

    while i < n {
        skip_ws_and_comments(&chars, &mut i);
        if i >= n {
            break;
        }

        if chars[i] == '[' {
            let is_array = i + 1 < n && chars[i + 1] == '[';
            i += if is_array { 2 } else { 1 };
            let header = read_until_bracket_close(&chars, &mut i, is_array)?;
            let keys = parse_dotted_key(&header)?;
            if keys.is_empty() {
                return Err(DoorError::InvalidArgument("empty TOML table header".into()));
            }
            if is_array {
                ensure_array_table(&mut root, &keys)?;
                current_path = keys
                    .iter()
                    .enumerate()
                    .map(|(idx, k)| (k.clone(), idx + 1 == keys.len()))
                    .collect();
            } else {
                ensure_table(&mut root, &keys)?;
                current_path = keys.into_iter().map(|k| (k, false)).collect();
            }
            skip_to_eol(&chars, &mut i);
            continue;
        }

        // Parse key = value
        let key_str = read_key(&chars, &mut i)?;
        let keys = parse_dotted_key(&key_str)?;
        skip_inline_ws(&chars, &mut i);
        if i >= n || chars[i] != '=' {
            return Err(DoorError::InvalidArgument(format!(
                "expected '=' after TOML key '{key_str}'"
            )));
        }
        i += 1;
        skip_inline_ws(&chars, &mut i);
        let value = parse_value(&chars, &mut i)?;
        insert_at_path(&mut root, &current_path, &keys, value)?;
        skip_to_eol(&chars, &mut i);
    }

    Ok(Value::Object(root))
}

fn skip_inline_ws(chars: &[char], i: &mut usize) {
    while *i < chars.len() && (chars[*i] == ' ' || chars[*i] == '\t') {
        *i += 1;
    }
}

fn skip_ws_and_comments(chars: &[char], i: &mut usize) {
    while *i < chars.len() {
        match chars[*i] {
            ' ' | '\t' | '\r' | '\n' => *i += 1,
            '#' => {
                while *i < chars.len() && chars[*i] != '\n' {
                    *i += 1;
                }
            }
            _ => break,
        }
    }
}

fn skip_to_eol(chars: &[char], i: &mut usize) {
    while *i < chars.len() && chars[*i] != '\n' {
        *i += 1;
    }
    if *i < chars.len() && chars[*i] == '\n' {
        *i += 1;
    }
}

fn read_until_bracket_close(chars: &[char], i: &mut usize, double: bool) -> DoorResult<String> {
    let mut out = String::new();
    let mut in_quote: Option<char> = None;
    while *i < chars.len() {
        let c = chars[*i];
        if let Some(q) = in_quote {
            out.push(c);
            *i += 1;
            if c == '\\' && q == '"' && *i < chars.len() {
                out.push(chars[*i]);
                *i += 1;
            } else if c == q {
                in_quote = None;
            }
            continue;
        }
        if c == '"' || c == '\'' {
            in_quote = Some(c);
            out.push(c);
            *i += 1;
            continue;
        }
        if c == ']' {
            if double {
                if *i + 1 < chars.len() && chars[*i + 1] == ']' {
                    *i += 2;
                    return Ok(out);
                }
            } else {
                *i += 1;
                return Ok(out);
            }
        }
        out.push(c);
        *i += 1;
    }
    Err(DoorError::InvalidArgument(
        "unterminated TOML table header".into(),
    ))
}

fn read_key(chars: &[char], i: &mut usize) -> DoorResult<String> {
    let mut out = String::new();
    let mut in_quote: Option<char> = None;
    while *i < chars.len() {
        let c = chars[*i];
        if let Some(q) = in_quote {
            out.push(c);
            *i += 1;
            if c == '\\' && q == '"' && *i < chars.len() {
                out.push(chars[*i]);
                *i += 1;
            } else if c == q {
                in_quote = None;
            }
            continue;
        }
        if c == '"' || c == '\'' {
            in_quote = Some(c);
            out.push(c);
            *i += 1;
            continue;
        }
        if c == '=' || c == '\n' || c == '\r' {
            break;
        }
        out.push(c);
        *i += 1;
    }
    Ok(out.trim().to_string())
}

fn parse_dotted_key(raw: &str) -> DoorResult<Vec<String>> {
    let mut keys = Vec::new();
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        skip_inline_ws(&chars, &mut i);
        if i >= chars.len() {
            break;
        }
        let seg = if chars[i] == '"' {
            parse_basic_string(&chars, &mut i)?
        } else if chars[i] == '\'' {
            parse_literal_string(&chars, &mut i)?
        } else {
            let start = i;
            while i < chars.len() && chars[i] != '.' && chars[i] != ' ' && chars[i] != '\t' {
                i += 1;
            }
            chars[start..i].iter().collect::<String>()
        };
        if !seg.is_empty() {
            keys.push(seg);
        }
        skip_inline_ws(&chars, &mut i);
        if i < chars.len() && chars[i] == '.' {
            i += 1;
        }
    }
    Ok(keys)
}

fn parse_value(chars: &[char], i: &mut usize) -> DoorResult<Value> {
    skip_inline_ws(chars, i);
    if *i >= chars.len() {
        return Err(DoorError::InvalidArgument("unexpected EOF in TOML value".into()));
    }
    match chars[*i] {
        '"' => Ok(Value::String(parse_basic_string(chars, i)?)),
        '\'' => Ok(Value::String(parse_literal_string(chars, i)?)),
        '[' => parse_array(chars, i),
        '{' => parse_inline_table(chars, i),
        _ => parse_scalar(chars, i),
    }
}

fn parse_basic_string(chars: &[char], i: &mut usize) -> DoorResult<String> {
    let multiline = *i + 2 < chars.len() && chars[*i] == '"' && chars[*i + 1] == '"' && chars[*i + 2] == '"';
    *i += if multiline { 3 } else { 1 };
    if multiline && *i < chars.len() && chars[*i] == '\n' {
        *i += 1;
    } else if multiline && *i + 1 < chars.len() && chars[*i] == '\r' && chars[*i + 1] == '\n' {
        *i += 2;
    }
    let mut out = String::new();
    while *i < chars.len() {
        if multiline && *i + 2 < chars.len() && chars[*i] == '"' && chars[*i + 1] == '"' && chars[*i + 2] == '"' {
            *i += 3;
            return Ok(out);
        }
        let c = chars[*i];
        *i += 1;
        if !multiline && c == '"' {
            return Ok(out);
        }
        if c == '\\' && *i < chars.len() {
            let esc = chars[*i];
            *i += 1;
            match esc {
                'n' => out.push('\n'),
                'r' => out.push('\r'),
                't' => out.push('\t'),
                '"' => out.push('"'),
                '\\' => out.push('\\'),
                'b' => out.push('\u{0008}'),
                'f' => out.push('\u{000C}'),
                other => out.push(other),
            }
        } else {
            out.push(c);
        }
    }
    Err(DoorError::InvalidArgument("unterminated TOML string".into()))
}

fn parse_literal_string(chars: &[char], i: &mut usize) -> DoorResult<String> {
    let multiline = *i + 2 < chars.len() && chars[*i] == '\'' && chars[*i + 1] == '\'' && chars[*i + 2] == '\'';
    *i += if multiline { 3 } else { 1 };
    if multiline && *i < chars.len() && chars[*i] == '\n' {
        *i += 1;
    }
    let mut out = String::new();
    while *i < chars.len() {
        if multiline && *i + 2 < chars.len() && chars[*i] == '\'' && chars[*i + 1] == '\'' && chars[*i + 2] == '\'' {
            *i += 3;
            return Ok(out);
        }
        let c = chars[*i];
        *i += 1;
        if !multiline && c == '\'' {
            return Ok(out);
        }
        out.push(c);
    }
    Err(DoorError::InvalidArgument(
        "unterminated TOML literal string".into(),
    ))
}

fn parse_array(chars: &[char], i: &mut usize) -> DoorResult<Value> {
    *i += 1; // skip '['
    let mut items = Vec::new();
    loop {
        skip_ws_and_comments(chars, i);
        if *i >= chars.len() {
            return Err(DoorError::InvalidArgument("unterminated TOML array".into()));
        }
        if chars[*i] == ']' {
            *i += 1;
            return Ok(Value::Array(items));
        }
        items.push(parse_value(chars, i)?);
        skip_ws_and_comments(chars, i);
        if *i < chars.len() && chars[*i] == ',' {
            *i += 1;
        }
    }
}

fn parse_inline_table(chars: &[char], i: &mut usize) -> DoorResult<Value> {
    *i += 1; // skip '{'
    let mut map = Map::new();
    loop {
        skip_ws_and_comments(chars, i);
        if *i >= chars.len() {
            return Err(DoorError::InvalidArgument(
                "unterminated TOML inline table".into(),
            ));
        }
        if chars[*i] == '}' {
            *i += 1;
            return Ok(Value::Object(map));
        }
        let key_str = read_key(chars, i)?;
        let keys = parse_dotted_key(&key_str)?;
        skip_inline_ws(chars, i);
        if *i >= chars.len() || chars[*i] != '=' {
            return Err(DoorError::InvalidArgument(
                "expected '=' in TOML inline table".into(),
            ));
        }
        *i += 1;
        let val = parse_value(chars, i)?;
        insert_at_path(&mut map, &[], &keys, val)?;
        skip_ws_and_comments(chars, i);
        if *i < chars.len() && chars[*i] == ',' {
            *i += 1;
        }
    }
}

fn parse_scalar(chars: &[char], i: &mut usize) -> DoorResult<Value> {
    let start = *i;
    while *i < chars.len() {
        let c = chars[*i];
        if c == '\n' || c == '\r' || c == '#' || c == ',' || c == ']' || c == '}' {
            break;
        }
        *i += 1;
    }
    let raw = chars[start..*i].iter().collect::<String>();
    let token = raw.trim();
    if token == "true" {
        return Ok(Value::Bool(true));
    }
    if token == "false" {
        return Ok(Value::Bool(false));
    }
    let clean_num = token.replace('_', "");
    if let Ok(iv) = clean_num.parse::<i64>() {
        return Ok(Value::Number(Number::from(iv)));
    }
    if let Ok(uv) = clean_num.parse::<u64>() {
        return Ok(Value::Number(Number::from(uv)));
    }
    if let Ok(fv) = clean_num.parse::<f64>()
        && let Some(num) = Number::from_f64(fv)
    {
        return Ok(Value::Number(num));
    }
    Ok(Value::String(token.to_string()))
}

fn ensure_table(root: &mut Map<String, Value>, keys: &[String]) -> DoorResult<()> {
    let mut cur = root;
    for k in keys {
        let entry = cur
            .entry(k.clone())
            .or_insert_with(|| Value::Object(Map::new()));
        cur = match entry {
            Value::Object(m) => m,
            Value::Array(arr) => match arr.last_mut() {
                Some(Value::Object(m)) => m,
                _ => {
                    return Err(DoorError::InvalidArgument(format!(
                        "TOML key '{k}' is not a table"
                    )));
                }
            },
            _ => {
                return Err(DoorError::InvalidArgument(format!(
                    "TOML key '{k}' is not a table"
                )));
            }
        };
    }
    Ok(())
}

fn ensure_array_table(root: &mut Map<String, Value>, keys: &[String]) -> DoorResult<()> {
    let (last, parents) = keys
        .split_last()
        .ok_or_else(|| DoorError::InvalidArgument("empty array table header".into()))?;
    let mut cur = root;
    for k in parents {
        let entry = cur
            .entry(k.clone())
            .or_insert_with(|| Value::Object(Map::new()));
        cur = match entry {
            Value::Object(m) => m,
            Value::Array(arr) => match arr.last_mut() {
                Some(Value::Object(m)) => m,
                _ => {
                    return Err(DoorError::InvalidArgument(format!(
                        "TOML parent '{k}' is not a table"
                    )));
                }
            },
            _ => {
                return Err(DoorError::InvalidArgument(format!(
                    "TOML parent '{k}' is not a table"
                )));
            }
        };
    }
    let arr_entry = cur
        .entry(last.clone())
        .or_insert_with(|| Value::Array(Vec::new()));
    let Value::Array(arr) = arr_entry else {
        return Err(DoorError::InvalidArgument(format!(
            "TOML key '{last}' conflicts with array of tables"
        )));
    };
    arr.push(Value::Object(Map::new()));
    Ok(())
}

fn insert_at_path(
    root: &mut Map<String, Value>,
    table_path: &[(String, bool)],
    keys: &[String],
    val: Value,
) -> DoorResult<()> {
    let (last_key, prefix) = keys
        .split_last()
        .ok_or_else(|| DoorError::InvalidArgument("empty TOML key".into()))?;

    let mut cur = root;
    for (seg, is_arr) in table_path {
        let entry = cur
            .entry(seg.clone())
            .or_insert_with(|| Value::Object(Map::new()));
        cur = match entry {
            Value::Array(arr) => match arr.last_mut() {
                Some(Value::Object(m)) => m,
                _ => {
                    let msg = if *is_arr {
                        format!("TOML array table '{seg}' missing element")
                    } else {
                        format!("TOML key '{seg}' is not a table")
                    };
                    return Err(DoorError::InvalidArgument(msg));
                }
            },
            Value::Object(m) => m,
            _ => {
                return Err(DoorError::InvalidArgument(format!(
                    "TOML key '{seg}' is not a table"
                )));
            }
        };
    }

    for k in prefix {
        let entry = cur
            .entry(k.clone())
            .or_insert_with(|| Value::Object(Map::new()));
        cur = match entry {
            Value::Object(m) => m,
            _ => {
                return Err(DoorError::InvalidArgument(format!(
                    "TOML dotted key '{k}' is not a table"
                )));
            }
        };
    }

    cur.insert(last_key.clone(), val);
    Ok(())
}
