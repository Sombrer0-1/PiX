use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, LazyLock};

use agent_api::Config;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogEntry<'a> {
    #[serde(borrow)]
    provider: Cow<'a, str>,
    #[serde(borrow)]
    id: Cow<'a, str>,
    #[serde(borrow)]
    api: Cow<'a, str>,
    #[serde(borrow)]
    base_url: Cow<'a, str>,
}

#[derive(Default)]
struct Builtins {
    models: BTreeMap<Cow<'static, str>, &'static str>,
    urls: BTreeMap<Cow<'static, str>, bool>,
}

/// Index the embedded JSON in place. Only configured, selected models need full metadata.
static CATALOG: LazyLock<BTreeMap<Cow<'static, str>, Builtins>> = LazyLock::new(|| {
    let mut catalog = BTreeMap::new();
    let mut rest = include_str!("models.json")
        .trim()
        .strip_prefix('[')
        .unwrap()
        .strip_suffix(']')
        .unwrap()
        .trim();
    while !rest.is_empty() {
        let mut stream = serde_json::Deserializer::from_str(rest).into_iter::<CatalogEntry>();
        let row = stream
            .next()
            .unwrap()
            .expect("invalid embedded model catalog");
        let (raw, tail) = rest.split_at(stream.byte_offset());
        let builtin = catalog
            .entry(row.provider)
            .or_insert_with(Builtins::default);
        builtin.models.insert(row.id, raw);
        *builtin.urls.entry(row.base_url).or_default() |=
            matches!(row.api.as_ref(), "openai-completions" | "openai-responses");
        if tail.trim_start().is_empty() {
            break;
        }
        rest = tail.trim_start().strip_prefix(',').unwrap().trim_start();
    }
    catalog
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

fn credential(config: &Config, provider: &str) -> Option<(String, &'static str)> {
    if let Some(key) = config.providers[provider]["apiKey"].as_str() {
        resolve(key).map(|s| (s, "models_json_key"))
    } else if let Some(key) = config.auth[provider]["key"].as_str() {
        resolve(key).map(|s| (s, "stored"))
    } else {
        env_key(provider).map(|s| (s, "environment"))
    }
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

fn scoped(provider: &str, id: &str, patterns: &[String]) -> bool {
    let mut full = format!("{provider}/{id}");
    full.make_ascii_lowercase();
    let name = &full[provider.len() + 1..];
    patterns.iter().any(|pat| match pat.split_once('*') {
        Some((start, end)) => [full.as_str(), name]
            .iter()
            .any(|s| s.starts_with(start) && s.ends_with(end)),
        None => full == *pat || name == pat,
    })
}

fn allowed_url(raw: &str, builtin: Option<&Builtins>, source: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    source == "models_json_key"
        || builtin.is_none_or(|b| {
            b.urls
                .keys()
                .any(|s| reqwest::Url::parse(s).is_ok_and(|base| base.origin() == url.origin()))
        })
}

impl Registry {
    pub fn builtin_listing_allowed(provider: &str, base_url: &str) -> bool {
        let base_url = base_url.trim_end_matches('/');
        CATALOG.get(provider).is_some_and(|builtin| {
            builtin
                .urls
                .iter()
                .any(|(url, listing)| *listing && url.trim_end_matches('/') == base_url)
        })
    }

    /// A preference-only change can reuse the registry. Re-resolve credentials
    /// because environment variables may have changed since the last refresh.
    pub fn matches_config(&self, current: &Config, next: &Config) -> bool {
        if current.mock || next.mock {
            return current.mock == next.mock;
        }
        if current.providers != next.providers
            || current.preferences["enabledModels"] != next.preferences["enabledModels"]
        {
            return false;
        }
        self.status
            .as_object()
            .unwrap()
            .iter()
            .all(|(provider, status)| {
                let Some((key, source)) = credential(next, provider) else {
                    return status["source"].is_null();
                };
                let index = self.available.partition_point(|m| m.provider < *provider);
                status["source"] == source
                    && self
                        .available
                        .get(index)
                        .is_none_or(|m| m.provider != *provider || m.key.as_ref() == key)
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
        let mut providers: BTreeSet<&str> = CATALOG.keys().map(|s| s.as_ref()).collect();
        if let Some(custom) = config.providers.as_object() {
            providers.extend(custom.keys().map(String::as_str));
        }
        let mut configured = vec![];
        let mut status = json!({});
        for provider in providers {
            let credential = credential(config, provider);
            status[provider] = json!({"provider":provider,"configured":credential.as_ref().is_some_and(|(_,source)| *source != "environment")});
            let Some((key, source)) = credential else {
                continue;
            };
            let key: Arc<str> = key.into();
            status[provider]["source"] = json!(source);
            configured.push((provider, key, source));
        }
        let patterns: Vec<_> = config.preferences["enabledModels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|s| {
                let mut pat = s.trim().to_ascii_lowercase();
                if let Some((id, level)) = pat.rsplit_once(':')
                    && LEVELS.contains(&level)
                {
                    pat.truncate(id.len());
                }
                pat
            })
            .collect();
        let mut available = Self::collect(config, &configured, &patterns);
        if available.is_empty() && !patterns.is_empty() {
            available = Self::collect(config, &configured, &[]);
        }
        Self { available, status }
    }

    fn collect(
        config: &Config,
        configured: &[(&str, Arc<str>, &str)],
        patterns: &[String],
    ) -> Vec<Arc<Model>> {
        let mut available = Vec::new();
        for &(provider, ref key, source) in configured {
            let builtin = CATALOG.get(provider);
            let custom = &config.providers[provider];
            let mut specs_by_id: BTreeMap<&str, Vec<&Value>> = BTreeMap::new();
            if let Some(specs) = custom["models"].as_array() {
                for spec in specs {
                    if let Some(id) = spec["id"].as_str().filter(|id| !id.is_empty()) {
                        specs_by_id.entry(id).or_default().push(spec);
                    }
                }
            }
            let mut ids: Vec<&str> = builtin
                .into_iter()
                .flat_map(|b| b.models.keys().map(|k| k.as_ref()))
                .collect();
            if !specs_by_id.is_empty() {
                ids.extend(specs_by_id.keys().copied());
                ids.sort_unstable();
                ids.dedup();
            }
            let mut urls = BTreeMap::new();
            for id in ids {
                if !patterns.is_empty() && !scoped(provider, id, patterns) {
                    continue;
                }
                let mut metadata = match builtin.and_then(|b| b.models.get(id)) {
                    Some(raw) => {
                        serde_json::from_str(raw).expect("invalid embedded model metadata")
                    }
                    None => {
                        json!({"id":id,"contextWindow":128000,"maxTokens":8192,"input":["text"],"reasoning":false})
                    }
                };
                merge(&mut metadata, custom);
                if let Some(specs) = specs_by_id.get(id) {
                    for spec in specs {
                        merge(&mut metadata, spec);
                    }
                }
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
                let Some(url) = metadata["baseUrl"].as_str() else {
                    continue;
                };
                let allowed = urls.get(url).copied().unwrap_or_else(|| {
                    let allowed = allowed_url(url, builtin, source);
                    urls.insert(url.to_owned(), allowed);
                    allowed
                });
                if !allowed {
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
        available
    }

    pub fn find(&self, provider: &str, id: &str) -> Option<Arc<Model>> {
        let index = self
            .available
            .binary_search_by(|m| (m.provider.as_str(), m.id.as_str()).cmp(&(provider, id)))
            .ok()?;
        Some(self.available[index].clone())
    }
}
