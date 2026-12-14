//! The v1 input vocabulary lives in the browser/server contract. Check that vocabulary
//! here before any command is dispatched, including nested provider edits.
use agent_api::{Fault, Result};
use serde_json::Value;
use std::sync::LazyLock;

static SCHEMAS: LazyLock<Value> = LazyLock::new(|| {
    let mut doc: Value = serde_json::from_str(include_str!("../../../../contracts/openapi.json"))
        .expect("checked OpenAPI");
    doc["components"]["schemas"].take()
});

pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.encode_utf16().count() <= 256
        && !id
            .bytes()
            .any(|b| b < 32 || matches!(b, b'/' | b'\\' | 127))
}

fn conforms(value: &Value, schema: &Value) -> bool {
    if let Some(name) = schema["$ref"]
        .as_str()
        .and_then(|s| s.strip_prefix("#/components/schemas/"))
    {
        return if name == "Id" {
            value.as_str().is_some_and(valid_id)
        } else {
            conforms(value, &SCHEMAS[name])
        };
    }
    if let Some(variants) = schema
        .get("oneOf")
        .or_else(|| schema.get("anyOf"))
        .and_then(Value::as_array)
    {
        return variants.iter().any(|s| conforms(value, s));
    }
    if let Some(literal) = schema.get("const") {
        return value == literal;
    }
    if let Some(values) = schema["enum"].as_array() {
        return values.contains(value);
    }
    match schema["type"].as_str() {
        Some("null") => value.is_null(),
        Some("boolean") => value.is_boolean(),
        Some("number") => value.is_number(),
        Some("integer") => value.is_u64() || value.is_i64(),
        Some("string") => value.as_str().is_some_and(|s| {
            let len = s.chars().count() as u64;
            len >= schema["minLength"].as_u64().unwrap_or(0)
                && len <= schema["maxLength"].as_u64().unwrap_or(u64::MAX)
        }),
        Some("array") => value.as_array().is_some_and(|a| {
            a.len() as u64 <= schema["maxItems"].as_u64().unwrap_or(u64::MAX)
                && a.iter().enumerate().all(|(i, v)| {
                    conforms(v, &schema["items"])
                        && (schema["uniqueItems"] != true || !a[..i].contains(v))
                })
        }),
        Some("object") => value.as_object().is_some_and(|obj| {
            schema["required"]
                .as_array()
                .is_none_or(|keys| keys.iter().all(|k| obj.contains_key(k.as_str().unwrap())))
                && obj.iter().all(|(k, v)| {
                    conforms(
                        v,
                        schema["properties"]
                            .get(k)
                            .unwrap_or(&schema["additionalProperties"]),
                    )
                })
        }),
        _ => schema.as_object().is_some_and(|o| o.is_empty()),
    }
}

pub fn validate(value: &Value, name: &str) -> Result<()> {
    if value["fileIds"].as_array().is_some_and(|ids| ids.len() > 4)
        || value["message"].as_str().is_some_and(|s| s.len() > 32768)
        || value["response"]["answers"].as_object().is_some_and(|a| {
            a.values()
                .any(|v| v.as_str().is_some_and(|s| s.chars().count() > 2000))
        })
    {
        return Err(Fault::new("TOO_LARGE", "内容超过限制。"));
    }
    if !conforms(value, &SCHEMAS[name]) {
        return Err(Fault::new("INVALID", "请求字段不符合要求。"));
    }
    Ok(())
}
