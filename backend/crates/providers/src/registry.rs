use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, LazyLock};

use agent_api::Config;
use serde_json::{Value, json};

/// Built from packages/ai/src/models.generated.ts, restricted to the four Web API families.
/// Read once from the binary. Settings changes only retain models with configured credentials.
static CATALOG: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("models.json")).expect("invalid embedded model catalog")
});
pub const LEVELS: [&str; 6] = ["off", "minimal", "low", "medium", "high", "xhigh"];

pub struct Model {
    pub provider: String,
    pub id: String,
    pub metadata: Value,
    pub levels: Vec<&'static str>,
    pub(crate) key: Arc<str>,
}

impl Model {
    pub fn info(&self) -> Value {
        let mut info = json!({"provider":self.provider,"id":self.id,"thinkingLevels":self.levels});
        for key in ["contextWindow", "reasoning", "input", "thinkingLevelMap"] {
            if let Some(value) = self.metadata.get(key) {
                info[key] = value.clone();
            }
        }
        info
    }

    pub fn clamp(&self, requested: &str) -> &'static str {
        let start = LEVELS.iter().position(|l| *l == requested).unwrap_or(0);
        LEVELS[start..]
            .iter()
            .chain(LEVELS[..start].iter().rev())
            .find(|l| self.levels.contains(l))
            .copied()
            .unwrap_or("off")
    }

    pub fn supports_images(&self) -> bool {
        self.metadata["input"]
            .as_array()
            .is_some_and(|v| v.iter().any(|x| x == "image"))
    }
    pub fn window(&self) -> u64 {
        self.metadata["contextWindow"].as_u64().unwrap_or(128000)
    }
}

pub struct Registry {
    pub available: Vec<Arc<Model>>,
    pub status: Value,
}

fn env_key(provider: &str) -> Option<String> {
    let key = match provider {
        "anthropic" => "ANTHROPIC_API_KEY",
        "opencode-go" | "opencode" => "OPENCODE_API_KEY",
        "openai" => "OPENAI_API_KEY",
        "google" => "GEMINI_API_KEY",
        "deepseek" => "DEEPSEEK_API_KEY",
        "cerebras" => "CEREBRAS_API_KEY",
        "github-copilot" => "COPILOT_GITHUB_TOKEN",
        "groq" => "GROQ_API_KEY",
        "xai" => "XAI_API_KEY",
        "openrouter" => "OPENROUTER_API_KEY",
        "vercel-ai-gateway" => "AI_GATEWAY_API_KEY",
        "zai" => "ZAI_API_KEY",
        "minimax" => "MINIMAX_API_KEY",
        "minimax-cn" => "MINIMAX_CN_API_KEY",
        "moonshotai" | "moonshotai-cn" => "MOONSHOT_API_KEY",
        "huggingface" => "HF_TOKEN",
        "fireworks" => "FIREWORKS_API_KEY",
        "together" => "TOGETHER_API_KEY",
        "kimi-coding" => "KIMI_API_KEY",
        "xiaomi" => "XIAOMI_API_KEY",
        "xiaomi-token-plan-cn" => "XIAOMI_TOKEN_PLAN_CN_API_KEY",
        "xiaomi-token-plan-ams" => "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
        "xiaomi-token-plan-sgp" => "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
        "cloudflare-workers-ai" | "cloudflare-ai-gateway" => "CLOUDFLARE_API_KEY",
        _ => return None,
    };
    std::env::var(key).ok().filter(|s| !s.is_empty())
}

/// Expand configuration references once. Never invoke a shell for a credential.
pub(crate) fn resolve(raw: &str) -> Option<String> {
    if raw.trim().starts_with('!') {
        return None;
    }
    let mut rest = raw.trim();
    let mut out = String::new();
    while let Some((prefix, tail)) = rest.split_once('$') {
        out.push_str(prefix);
        if tail.starts_with(['$', '!']) {
            out.push_str(&tail[..1]);
            rest = &tail[1..];
            continue;
        }
        let (key, suffix) = if let Some(braced) = tail.strip_prefix('{') {
            braced.split_once('}')?
        } else {
            tail.split_at(
                tail.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .unwrap_or(tail.len()),
            )
        };
        if key.is_empty() {
            out.push('$');
            rest = tail;
            continue;
        }
        let v = std::env::var(key).ok().filter(|s| !s.is_empty())?;
        out.push_str(&v);
        rest = suffix;
    }
    out.push_str(rest);
    (!out.is_empty()).then_some(out)
}

fn merge(base: &mut Value, patch: &Value) {
    if let Some(fields) = patch.as_object() {
        for (k, v) in fields {
            match k.as_str() {
                "models" | "modelOverrides" | "apiKey" | "provider" => continue,
                "headers" | "compat" | "cost" | "thinkingLevelMap" if v.is_object() => {
                    merge(&mut base[k], v)
                }
                _ => base[k] = v.clone(),
            }
        }
    }
}

fn scoped(model: &Model, pattern: &str) -> bool {
    let pattern = pattern.trim().to_ascii_lowercase();
    let pat = pattern
        .rsplit_once(':')
        .filter(|(_, l)| LEVELS.contains(l))
        .map_or(&*pattern, |(id, _)| id);
    let id = format!("{}/{}", model.provider, model.id).to_ascii_lowercase();
    let name = model.id.to_ascii_lowercase();
    match pat.split_once('*') {
        Some((start, end)) => [&id, &name]
            .iter()
            .any(|s| s.starts_with(start) && s.ends_with(end)),
        None => id == pat || name == pat,
    }
}

impl Registry {
    pub fn builtin_listing_allowed(provider: &str, base_url: &str) -> bool {
        let base_url = base_url.trim_end_matches('/');
        CATALOG.iter().any(|model| {
            model["provider"] == provider
                && matches!(
                    model["api"].as_str(),
                    Some("openai-completions" | "openai-responses")
                )
                && model["baseUrl"]
                    .as_str()
                    .is_some_and(|url| url.trim_end_matches('/') == base_url)
        })
    }

    pub fn new(config: &Config) -> Self {
        if config.mock {
            return Self {
                available: vec![Arc::new(Model {
                    provider: "pix-mock".into(),
                    id: "local-echo".into(),
                    metadata: json!({"api":"mock","reasoning":false,"input":["text"],"contextWindow":128000}),
                    key: Arc::from(""),
                    levels: vec!["off"],
                })],
                status: json!({"pix-mock":{"provider":"pix-mock","configured":true,"source":"runtime"}}),
            };
        }
        let mut providers: BTreeMap<&str, HashMap<&str, &Value>> = BTreeMap::new();
        for model in CATALOG.iter() {
            providers
                .entry(model["provider"].as_str().unwrap())
                .or_default()
                .insert(model["id"].as_str().unwrap(), model);
        }
        if let Some(custom) = config.providers.as_object() {
            for id in custom.keys() {
                providers.entry(id).or_default();
            }
        }
        let mut available = vec![];
        let mut status = json!({});
        for (provider, builtin) in providers {
            let custom = &config.providers[provider];
            let stored = &config.auth[provider]["key"];
            let credential = if let Some(key) = custom["apiKey"].as_str() {
                resolve(key).map(|s| (s, "models_json_key"))
            } else if let Some(key) = stored.as_str() {
                resolve(key).map(|s| (s, "stored"))
            } else {
                env_key(provider).map(|s| (s, "environment"))
            };
            status[provider] = json!({"provider":provider,"configured":credential.as_ref().is_some_and(|(_,source)| *source != "environment")});
            let Some((key, source)) = credential else {
                continue;
            };
            let key: Arc<str> = key.into();
            status[provider]["source"] = json!(source);
            let mut models: BTreeMap<&str, Value> =
                builtin.iter().map(|(&id, &m)| (id, m.clone())).collect();
            for m in models.values_mut() {
                merge(m, custom);
            }
            if let Some(specs) = custom["models"].as_array() {
                for spec in specs {
                    if let Some(id) = spec["id"].as_str().filter(|id| !id.is_empty()) {
                        let item=models.entry(id).or_insert_with(||{
                            let mut v=json!({"id":id,"contextWindow":128000,"maxTokens":8192,"input":["text"],"reasoning":false});
                            merge(&mut v,custom);
                            v
                        });
                        merge(item, spec);
                    }
                }
            }
            for (id, mut metadata) in models {
                merge(&mut metadata, &custom["modelOverrides"][id]);
                if !matches!(
                    metadata["api"].as_str(),
                    Some(
                        "openai-completions"
                            | "openai-responses"
                            | "anthropic-messages"
                            | "google-generative-ai"
                    )
                ) {
                    continue;
                }
                let Some(url) = metadata["baseUrl"]
                    .as_str()
                    .and_then(|s| reqwest::Url::parse(s).ok())
                else {
                    continue;
                };
                if !matches!(url.scheme(), "http" | "https")
                    || !url.username().is_empty()
                    || url.password().is_some()
                    || url.query().is_some()
                    || url.fragment().is_some()
                {
                    continue;
                }
                if source != "models_json_key"
                    && !builtin.is_empty()
                    && !builtin.values().any(|v| {
                        v["baseUrl"]
                            .as_str()
                            .and_then(|s| reqwest::Url::parse(s).ok())
                            .is_some_and(|base| base.origin() == url.origin())
                    })
                {
                    continue;
                }
                let levels = if metadata["reasoning"] == true {
                    LEVELS
                        .iter()
                        .copied()
                        .filter(|l| match metadata["thinkingLevelMap"].get(*l) {
                            Some(v) => !v.is_null(),
                            None => *l != "xhigh",
                        })
                        .collect()
                } else {
                    vec!["off"]
                };
                available.push(Arc::new(Model {
                    provider: provider.to_string(),
                    id: id.to_string(),
                    metadata,
                    key: key.clone(),
                    levels,
                }));
            }
        }
        if let Some(filters) = config.preferences["enabledModels"].as_array() {
            let scoped: Vec<_> = available
                .iter()
                .filter(|m| {
                    filters
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|p| scoped(m, p))
                })
                .cloned()
                .collect();
            if !scoped.is_empty() {
                available = scoped;
            }
        }
        Self { available, status }
    }

    pub fn find(&self, provider: &str, id: &str) -> Option<Arc<Model>> {
        self.available
            .iter()
            .find(|m| m.provider == provider && m.id == id)
            .cloned()
    }
}
