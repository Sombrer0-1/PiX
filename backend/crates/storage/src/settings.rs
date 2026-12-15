use super::{private_dir, regular, storage};
use agent_api::{Config, Fault, Result};
use serde_json::{Value, json};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

#[derive(Clone)]
pub(super) struct Profile {
    pub dir: PathBuf,
    pub gui: PathBuf,
    pub cwd: PathBuf,
    pub mock: bool,
    pub office: bool,
}

pub enum Change {
    Auth {
        provider: String,
        key: Option<String>,
    },
    Providers(Value),
    Preferences(Value),
}

fn read(path: &Path) -> Result<Value> {
    let (file, meta) = match regular(path) {
        Ok(file) => file,
        Err(e) if e.code == "NOT_FOUND" => return Ok(json!({})),
        Err(e) => return Err(e),
    };
    if meta.len() > 16 << 20 {
        return Err(storage("settings"));
    }
    let value: Value = serde_json::from_reader(std::io::BufReader::new(file)).map_err(storage)?;
    if !value.is_object() {
        return Err(storage("settings"));
    }
    Ok(value)
}

fn write(path: &Path, data: &Value) -> Result<()> {
    if path
        .symlink_metadata()
        .is_ok_and(|m| !m.is_file() || m.permissions().readonly())
    {
        return Err(Fault::new("STORAGE", "配置文件只读或不是普通文件。"));
    }
    let dir = path.parent().unwrap();
    private_dir(dir)?;
    let mut tmp = NamedTempFile::new_in(dir).map_err(storage)?;
    {
        let mut writer = BufWriter::new(&mut tmp);
        serde_json::to_writer_pretty(&mut writer, data).map_err(storage)?;
        writer.write_all(b"\n").map_err(storage)?;
        writer.flush().map_err(storage)?;
    }
    tmp.as_file().sync_all().map_err(storage)?;
    tmp.persist(path).map_err(storage)?;
    Ok(())
}

const GROUPS: [(&str, &str, &str); 5] = [
    ("executionMode", "execution", "mode"),
    ("compactEnabled", "compaction", "enabled"),
    ("retryEnabled", "retry", "enabled"),
    ("autoResizeImages", "images", "autoResize"),
    ("blockImages", "images", "blockImages"),
];

fn preferences(settings: &Value, gui: &Value) -> Value {
    let mut prefs = json!({
        "defaultProvider":null,"defaultModel":null,"defaultThinkingLevel":"xhigh","defaultAcp":false,
        "takeHerEyes":{"enabled":false},"executionMode":"approval","compactEnabled":true,
        "retryEnabled":true,"autoResizeImages":true,"blockImages":false,"enabledModels":null,"transport":"auto"
    });
    for k in ["defaultProvider", "defaultModel", "defaultThinkingLevel"] {
        if let Some(value) = gui
            .get(k)
            .or_else(|| settings.get(k))
            .filter(|v| v.is_string())
        {
            prefs[k] = value.clone();
        }
    }
    if !matches!(
        prefs["defaultThinkingLevel"].as_str(),
        Some("off" | "minimal" | "low" | "medium" | "high" | "xhigh")
    ) {
        prefs["defaultThinkingLevel"] = json!("xhigh");
    }
    prefs["defaultAcp"] = json!(gui["defaultAcp"] == true);
    prefs["takeHerEyes"]["enabled"] = json!(gui["takeHerEyes"]["enabled"] == true);
    for k in ["provider", "modelId"] {
        if let Some(v) = gui["takeHerEyes"][k].as_str() {
            prefs["takeHerEyes"][k] = json!(v)
        }
    }
    for (key, group, field) in GROUPS {
        if let Some(value) = settings[group].get(field).or_else(|| settings.get(key))
            && ((key == "executionMode"
                && matches!(
                    value.as_str(),
                    Some("approval" | "read-only" | "unattended")
                ))
                || (key != "executionMode" && value.is_boolean()))
        {
            prefs[key] = value.clone()
        }
    }
    if settings["enabledModels"]
        .as_array()
        .is_some_and(|v| v.iter().all(Value::is_string))
    {
        prefs["enabledModels"] = settings["enabledModels"].clone()
    }
    if matches!(
        settings["transport"].as_str(),
        Some("auto" | "sse" | "websocket")
    ) {
        prefs["transport"] = settings["transport"].clone()
    }
    prefs
}

impl Profile {
    pub fn load(&self) -> Result<Config> {
        let mut models = read(&self.dir.join("models.json"))?;
        let providers = models
            .get_mut("providers")
            .map(Value::take)
            .unwrap_or_else(|| json!({}));
        if !providers.is_object() {
            return Err(storage("models"));
        }
        Ok(Config {
            cwd: self.cwd.clone(),
            mock: self.mock,
            office: self.office,
            providers,
            auth: read(&self.dir.join("auth.json"))?,
            preferences: preferences(
                &read(&self.dir.join("settings.json"))?,
                &read(&self.gui.join("pix-settings.json"))?,
            ),
        })
    }

    pub fn update(&self, changes: Change) -> Result<Config> {
        let config = self.load()?;
        match changes {
            Change::Auth { provider, key } => {
                if config.providers.get(&provider).is_some() {
                    return Err(Fault::new(
                        "BAD_CONFIG",
                        "自定义提供商请在对应的配置中管理密钥。",
                    ));
                }
                let mut auth = config.auth;
                if let Some(key) = key {
                    auth[provider] = json!({"type":"api_key","key":key});
                } else {
                    auth.as_object_mut().unwrap().remove(&provider);
                }
                write(&self.dir.join("auth.json"), &auth)?;
            }
            Change::Providers(providers) => {
                drop(config);
                let path = self.dir.join("models.json");
                let mut models = read(&path)?;
                models["providers"] = providers;
                write(&path, &models)?;
            }
            Change::Preferences(changes) => {
                drop(config);
                let settings_path = self.dir.join("settings.json");
                let gui_path = self.gui.join("pix-settings.json");
                let mut settings = read(&settings_path)?;
                let mut gui = read(&gui_path)?;
                let mut changed_sdk = false;
                let mut changed_gui = false;
                for (key, v) in changes.as_object().ok_or_else(|| storage("settings"))? {
                    if let Some(&(_, group, field)) = GROUPS.iter().find(|(k, _, _)| key == k) {
                        if !settings[group].is_null() && !settings[group].is_object() {
                            return Err(storage("settings"));
                        }
                        settings[group][field] = v.clone();
                        changed_sdk = true;
                    } else if matches!(key.as_str(), "transport" | "enabledModels") {
                        if v.is_null() {
                            settings.as_object_mut().unwrap().remove(key);
                        } else {
                            settings[key] = v.clone();
                        }
                        changed_sdk = true;
                    } else {
                        if v.is_null() {
                            gui.as_object_mut().unwrap().remove(key);
                        } else {
                            gui[key] = v.clone();
                        }
                        changed_gui = true;
                    }
                }
                if changed_sdk {
                    write(&settings_path, &settings)?
                }
                if changed_gui && let Err(err) = write(&gui_path, &gui) {
                    if changed_sdk {
                        return Err(Fault::new("STORAGE", "运行偏好已保存，界面偏好未写入。"));
                    }
                    return Err(err);
                }
            }
        }
        self.load()
    }
}
