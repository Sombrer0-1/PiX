use super::{Host, busy, invalid, protocol, stale, unavailable};
use agent_api::{Config, Fault, Result};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};
use storage::Change;
use url::Url;

const MASK: &str = "__PIX_KEY_MASKED__";
const PROVIDER_FIELDS: [&str; 9] = [
    "name",
    "baseUrl",
    "api",
    "headers",
    "compat",
    "apiKey",
    "authHeader",
    "models",
    "modelOverrides",
];
const MODEL_FIELDS: [&str; 12] = [
    "id",
    "name",
    "reasoning",
    "input",
    "contextWindow",
    "maxTokens",
    "cost",
    "thinkingLevelMap",
    "headers",
    "compat",
    "baseUrl",
    "api",
];

fn allowed(api: &Value) -> bool {
    api.is_null()
        || matches!(
            api.as_str(),
            Some(
                "openai-completions"
                    | "openai-responses"
                    | "anthropic-messages"
                    | "google-generative-ai"
            )
        )
}

fn mask(node: &mut Value) {
    if let Some(fields) = node.as_object_mut() {
        for (key, v) in fields {
            if key == "headers" {
                if let Some(headers) = v.as_object_mut() {
                    for value in headers.values_mut() {
                        *value = json!(MASK)
                    }
                }
            } else if matches!(
                key.as_str(),
                "apiKey" | "token" | "key" | "password" | "authorization"
            ) && v.is_string()
            {
                *v = json!(MASK);
            } else {
                mask(v)
            }
        }
    } else if let Some(items) = node.as_array_mut() {
        for v in items {
            mask(v)
        }
    }
}

fn public_providers(mut providers: Value) -> Value {
    if let Some(items) = providers.as_object_mut() {
        items.retain(|_, p| p.is_object() && allowed(&p["api"]));
        for provider in items.values_mut() {
            provider
                .as_object_mut()
                .unwrap()
                .retain(|k, _| PROVIDER_FIELDS.contains(&k.as_str()));
            if let Some(models) = provider.get_mut("models").and_then(Value::as_array_mut) {
                models.retain(|m| m.is_object() && allowed(&m["api"]));
                for model in models {
                    model
                        .as_object_mut()
                        .unwrap()
                        .retain(|k, _| MODEL_FIELDS.contains(&k.as_str()));
                }
            }
            mask(provider);
        }
    }
    providers
}

fn address(value: &str) -> Result<String> {
    let bad = || {
        Fault::new(
            "BAD_CONFIG",
            "接口地址应为 HTTP 或 HTTPS 地址，不能包含凭据或查询参数。",
        )
    };
    let url = Url::parse(value.trim()).map_err(|_| bad())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(bad());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

fn model_index(provider: &Value) -> HashMap<&str, &Value> {
    let mut index = HashMap::new();
    if let Some(models) = provider["models"].as_array() {
        for model in models {
            if let Some(id) = model["id"].as_str() {
                // Preserve first-match lookup for existing files with duplicate IDs.
                index.entry(id).or_insert(model);
            }
        }
    }
    index
}

fn merge(mut incoming: Value, prev: &Value) -> Result<Value> {
    if !incoming.is_object() {
        return Err(invalid());
    }
    let obj = incoming.as_object_mut().unwrap();
    if let Some(url) = obj.get_mut("baseUrl") {
        *url = Value::String(address(url.as_str().ok_or_else(invalid)?)?);
    }
    if let Some(old) = prev.as_object() {
        for (k, v) in old {
            if k != "apiKey" && !obj.contains_key(k) {
                obj.insert(k.clone(), v.clone());
            }
        }
    }
    if let Some(key) = obj.get("apiKey") {
        if key == MASK {
            let old = prev["apiKey"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(invalid)?;
            obj.insert("apiKey".into(), json!(old));
        } else if key.is_null() || key == "" {
            obj.remove("apiKey");
        }
    }
    if let Some(headers) = obj.get_mut("headers").and_then(Value::as_object_mut) {
        for (k, v) in headers.iter_mut() {
            if v == MASK {
                *v = prev["headers"][k].clone();
            }
        }
        headers.retain(|_, v| v.as_str().is_some_and(|s| !s.is_empty()));
    }
    if let Some(models) = obj.get_mut("models").and_then(Value::as_array_mut) {
        let mut names = HashSet::with_capacity(models.len());
        let old = prev["models"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        let by_id = model_index(prev);
        for m in models.iter_mut() {
            let id = m["id"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(invalid)?;
            if !names.insert(id.to_owned()) {
                return Err(invalid());
            }
            let prior = by_id.get(id).copied().unwrap_or(&Value::Null);
            *m = merge(m.take(), prior)?;
        }
        models.extend(
            old.iter()
                .filter(|m| !allowed(&m["api"]) && !names.contains(m["id"].as_str().unwrap_or("")))
                .cloned(),
        );
    }
    if let Some(overrides) = obj.get_mut("modelOverrides").and_then(Value::as_object_mut) {
        for (key, m) in overrides {
            *m = merge(m.take(), &prev["modelOverrides"][key])?;
        }
    }
    Ok(incoming)
}

// Check effective destinations after merging. Overrides and individual models may
// supersede the provider URL, including by removing an old override entirely.
fn endpoint<'a>(
    provider: &'a Value,
    models: &HashMap<&str, &'a Value>,
    id: Option<&str>,
) -> (Option<&'a str>, [&'a Value; 3]) {
    let model = id
        .and_then(|name| models.get(name).copied())
        .unwrap_or(&Value::Null);
    let patch = id
        .map(|name| &provider["modelOverrides"][name])
        .unwrap_or(&Value::Null);
    let layers = [patch, model, provider];
    let url = layers.iter().find_map(|v| v["baseUrl"].as_str());
    (url, layers)
}

fn check_destinations(next: &Value, prev: &Value, masked_key: bool) -> Result<()> {
    let current = model_index(next);
    let previous = model_index(prev);
    let models = next["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m["id"].as_str());
    let overrides = next["modelOverrides"]
        .as_object()
        .into_iter()
        .flat_map(|o| o.keys().map(String::as_str));
    for id in std::iter::once(None).chain(models.chain(overrides).map(Some)) {
        let (url, layers) = endpoint(next, &current, id);
        let (old, prior) = endpoint(prev, &previous, id);
        if url == old || url.and_then(|s| address(s).ok()) == old.and_then(|s| address(s).ok()) {
            continue;
        }
        let reused = layers.iter().zip(prior).any(|(a, b)| {
            a["headers"]
                .as_object()
                .is_some_and(|fields| fields.iter().any(|(k, v)| v == &b["headers"][k]))
        });
        if masked_key || reused {
            return Err(Fault::new(
                "BAD_CONFIG",
                "接口地址已变更，请重新填写密钥或请求头。",
            ));
        }
    }
    Ok(())
}

fn merge_providers(mut incoming: Value, old: &Value) -> Result<Value> {
    let providers = incoming.as_object_mut().ok_or_else(invalid)?;
    for (name, record) in providers.iter_mut() {
        if name.trim().is_empty() {
            return Err(invalid());
        }
        let prev = &old[name];
        let masked_key = record["apiKey"] == MASK;
        *record = merge(record.take(), prev)?;
        check_destinations(record, prev, masked_key)?;
    }
    if let Some(entries) = old.as_object() {
        for (k, v) in entries {
            if !allowed(&v["api"]) {
                providers.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }
    }
    Ok(incoming)
}

fn probe_key(raw: &str) -> Result<String> {
    let invalid = || Fault::new("BAD_CONFIG", "密钥为空、包含命令或引用了未设置的环境变量。");
    let mut rest = raw.trim();
    if rest.starts_with('!') {
        return Err(invalid());
    }
    let mut result = String::new();
    while let Some((prefix, tail)) = rest.split_once('$') {
        result.push_str(prefix);
        if tail.starts_with(['$', '!']) {
            result.push_str(&tail[..1]);
            rest = &tail[1..];
            continue;
        }
        let (key, after) = if let Some(v) = tail.strip_prefix('{') {
            v.split_once('}').ok_or_else(invalid)?
        } else {
            tail.split_at(
                tail.find(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                    .unwrap_or(tail.len()),
            )
        };
        if key.is_empty() {
            result.push('$');
            rest = tail;
            continue;
        }
        result.push_str(
            &std::env::var(key)
                .ok()
                .filter(|s| !s.is_empty())
                .ok_or_else(invalid)?,
        );
        rest = after;
    }
    result.push_str(rest);
    if result.is_empty() || !result.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(invalid());
    }
    Ok(result)
}

async fn probe(config: &Config, core: &dyn agent_api::AgentCore, input: &Value) -> Result<Value> {
    if !matches!(
        input["api"].as_str(),
        Some("openai-completions" | "openai-responses")
    ) {
        return Err(Fault::new("BAD_CONFIG", "此接口请手动添加模型。"));
    }
    let url = address(input["baseUrl"].as_str().ok_or_else(invalid)?)?;
    let key = if let Some(form) = input["apiKey"]
        .as_str()
        .filter(|s| !s.is_empty() && *s != MASK)
    {
        Some(form)
    } else if let Some(provider) = input["providerName"].as_str().filter(|s| !s.is_empty()) {
        let saved = &config.providers[provider];
        if saved.is_null() && core.builtin_listing_allowed(provider, &url) {
            config.auth[provider]["key"].as_str()
        } else if saved["baseUrl"]
            .as_str()
            .and_then(|s| address(s).ok())
            .as_deref()
            == Some(&url)
        {
            saved["apiKey"].as_str()
        } else {
            return Err(Fault::new("BAD_CONFIG", "接口地址已变更，请重新填写密钥。"));
        }
    } else {
        None
    };
    let failure = |_| Fault::new("BAD_CONFIG", "无法获取模型列表，请检查地址和密钥。");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(failure)?;
    let mut request = client
        .get(format!("{url}/models"))
        .header("Accept", "application/json");
    if let Some(key) = key {
        request = request.bearer_auth(probe_key(key)?)
    }
    let mut res = request.send().await.map_err(failure)?;
    if !res.status().is_success() {
        return Err(Fault::new(
            "BAD_CONFIG",
            format!("模型列表请求失败，HTTP {}。", res.status().as_u16()),
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(failure)? {
        if bytes.len() + chunk.len() > 4 << 20 {
            return Err(Fault::new("BAD_CONFIG", "模型列表超过 4 MiB。"));
        }
        bytes.extend_from_slice(&chunk);
    }
    let bad = || Fault::new("BAD_CONFIG", "无法识别模型列表，请手动添加。");
    let doc: Value = serde_json::from_slice(&bytes).map_err(|_| bad())?;
    drop(bytes);
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    for row in doc["data"].as_array().ok_or_else(bad)? {
        let Some(id) = row["id"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if !seen.insert(id) {
            continue;
        }
        let mut info = json!({"id":id});
        if let Some(name) = row["name"]
            .as_str()
            .or_else(|| row["display_name"].as_str())
        {
            info["name"] = json!(name);
        }
        for (field, keys) in [
            ("contextWindow", ["context_window", "context_length"]),
            ("maxTokens", ["max_output_tokens", "max_tokens"]),
        ] {
            if let Some(num) = keys
                .iter()
                .find_map(|k| row[*k].as_u64().filter(|n| *n > 0))
            {
                info[field] = json!(num);
            }
        }
        models.push(info);
    }
    let mut result = json!({});
    result["models"] = Value::Array(models);
    Ok(result)
}

impl Host {
    pub async fn settings(&self, mut input: Value) -> Result<Value> {
        protocol::validate(&input, "SettingsCommand")?;
        let Value::String(kind) = input["type"].take() else {
            return Err(invalid());
        };
        let op = kind.as_str();
        if op == "fetch_provider_models" {
            let cfg = self.config.read().unwrap().clone();
            return probe(&cfg, self.core.as_ref(), &input).await;
        }
        let _guard = self.admission.lock().await;
        if self.closing.is_cancelled() {
            return Err(unavailable());
        }
        let config = || self.config.read().unwrap();
        match op {
            "get_custom_providers" => {
                let mut result = json!({});
                result["providers"] = public_providers(config().providers.clone());
                return Ok(result);
            }
            "get_auth_status" => return Ok(self.core.auth_status()),
            "get_available_models" => {
                let mut result = json!({});
                result["models"] = Value::Array(self.core.models());
                return Ok(result);
            }
            "get_preferences" => return Ok(config().preferences.clone()),
            _ => {}
        }
        if input
            .get("sessionId")
            .is_some_and(|v| v != &self.core.status()["sessionId"])
        {
            return Err(stale());
        }
        if self.feed.lock().unwrap().active.is_some() {
            return Err(busy());
        }
        let change = match op {
            "set_api_key" | "remove_auth" => {
                let provider = input["provider"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(invalid)?
                    .to_owned();
                let key = if op == "remove_auth" {
                    None
                } else {
                    Some(
                        input["key"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty() && *s != MASK)
                            .ok_or_else(invalid)?
                            .to_owned(),
                    )
                };
                Change::Auth { provider, key }
            }
            "set_custom_providers" => Change::Providers(merge_providers(
                input["providers"].take(),
                &config().providers,
            )?),
            "save_preferences" => Change::Preferences(input["changes"].take()),
            "set_model" => {
                self.core
                    .set_model(
                        input["provider"].as_str().ok_or_else(invalid)?.into(),
                        input["modelId"].as_str().ok_or_else(invalid)?.into(),
                    )
                    .await?;
                let session = self.core.status();
                Change::Preferences(
                    json!({"defaultProvider":session["model"]["provider"],"defaultModel":session["model"]["id"]}),
                )
            }
            "set_thinking_level" => {
                self.core
                    .set_thinking(input["level"].as_str().ok_or_else(invalid)?.into())
                    .await?;
                Change::Preferences(
                    json!({"defaultThinkingLevel":self.core.status()["thinkingLevel"]}),
                )
            }
            _ => return Err(invalid()),
        };
        let cfg = Arc::new(self.store.update(change).await?);
        self.core.configure(cfg.clone())?;
        *self.config.write().unwrap() = cfg;
        self.refresh();
        Ok(match op {
            "set_model" | "set_thinking_level" => self.core.status(),
            "save_preferences" => config().preferences.clone(),
            "set_custom_providers" => json!({"sessionActive":true}),
            _ => Value::Null,
        })
    }
}
