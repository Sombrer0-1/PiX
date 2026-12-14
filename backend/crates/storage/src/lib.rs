//! Local disk adapters. Rust never enumerates the TypeScript session or attachment trees.
mod files;
mod settings;

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

use agent_api::{CancellationToken, Config, Fault, PreparedInput, Result, Storage};
use async_trait::async_trait;
use serde_json::Value;
use tokio::task::spawn_blocking;

pub use files::{UPLOAD_LIMIT, valid_filename};
pub use settings::Change;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ImagePolicy {
    Blocked,
    Original,
    Resize,
}

const SOFT: u64 = 16 << 20;
const HARD: u64 = 32 << 20;

#[async_trait]
pub trait WebStore: Send + Sync {
    async fn cleanup(&self, core: &dyn agent_api::AgentCore) -> Result<()>;
    async fn prepare(
        &self,
        session: &str,
        message: &str,
        files: &[String],
        images: ImagePolicy,
        cancel: &CancellationToken,
    ) -> Result<PreparedInput>;
    async fn update(&self, change: Change) -> Result<Config>;
}

pub struct Disk {
    sessions: PathBuf,
    files: PathBuf,
    profile: settings::Profile,
    _lock: fs::File,
}

fn storage(_: impl std::fmt::Display) -> Fault {
    Fault::new("STORAGE", "无法读写本地数据，请检查文件和空间。")
}

fn missing() -> Fault {
    Fault::new("NOT_FOUND", "文件不存在。")
}

fn private_dir(dir: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(dir).map_err(storage)?;
    check_dir(dir)
}

fn check_dir(dir: &Path) -> Result<()> {
    if fs::symlink_metadata(dir).is_ok_and(|m| m.file_type().is_dir()) {
        Ok(())
    } else {
        Err(Fault::new("STORAGE", "目录不可用。"))
    }
}

fn segment(id: &str) -> Result<()> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        || !valid_filename(id)
    {
        return Err(missing());
    }
    Ok(())
}

fn options() -> fs::OpenOptions {
    let mut opts = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    opts
}

fn regular(path: &Path) -> Result<fs::File> {
    let meta = fs::symlink_metadata(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            missing()
        } else {
            storage(err)
        }
    })?;
    if !meta.is_file() {
        return Err(Fault::new("BAD_FILE", "需要普通文件。"));
    }
    let file = options().read(true).open(path).map_err(storage)?;
    if !file.metadata().map_err(storage)?.is_file() {
        return Err(Fault::new("BAD_FILE", "文件类型已更改。"));
    }
    Ok(file)
}

impl Disk {
    pub fn open(
        dir: PathBuf,
        gui: PathBuf,
        cwd: PathBuf,
        mock: bool,
        office: bool,
    ) -> Result<Self> {
        let root = dir.join("rust");
        private_dir(&root)?;
        let sessions = root.join("web-sessions");
        let files = root.join("web-files");
        private_dir(&sessions)?;
        private_dir(&files)?;
        let lock = options()
            .create(true)
            .read(true)
            .write(true)
            .open(root.join("host.lock"))
            .map_err(storage)?;
        lock.try_lock()
            .map_err(|_| Fault::new("UNAVAILABLE", "已有进程在使用这个数据目录。"))?;
        let profile = settings::Profile {
            dir,
            gui,
            cwd,
            mock,
            office,
        };
        Ok(Self {
            sessions,
            files,
            profile,
            _lock: lock,
        })
    }

    pub fn config(&self) -> Result<Config> {
        self.profile.load()
    }
}

#[async_trait]
impl WebStore for Disk {
    async fn cleanup(&self, core: &dyn agent_api::AgentCore) -> Result<()> {
        self.sweep(core).await
    }

    async fn update(&self, change: Change) -> Result<Config> {
        let profile = self.profile.clone();
        spawn_blocking(move || profile.update(change))
            .await
            .map_err(storage)?
    }

    async fn prepare(
        &self,
        session: &str,
        message: &str,
        files: &[String],
        images: ImagePolicy,
        cancel: &CancellationToken,
    ) -> Result<PreparedInput> {
        self.check_session(session)?;
        self.prepare_files(session, message, files, images, cancel)
            .await
    }
}

impl Disk {
    fn check_session(&self, id: &str) -> Result<()> {
        segment(id)?;
        match fs::symlink_metadata(self.sessions.join(format!("{id}.jsonl"))) {
            Ok(m) if !m.is_file() || m.len() > HARD => Err(storage("session")),
            Ok(m) if m.len() >= SOFT => Err(Fault::new("TOO_LARGE", "对话文件较大，请新建对话。")),
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(storage(e)),
            _ => Ok(()),
        }
    }
}

#[async_trait]
impl Storage for Disk {
    async fn list(&self) -> Result<Vec<String>> {
        let dir = self.sessions.clone();
        spawn_blocking(move || {
            check_dir(&dir)?;
            let mut sessions = vec![];
            for entry in fs::read_dir(&dir).map_err(storage)? {
                let item = entry.map_err(storage)?;
                if !item.file_type().map_err(storage)?.is_file() {
                    continue;
                }
                let path = item.path();
                if path.extension().is_none_or(|ext| ext != "jsonl") {
                    continue;
                }
                if let Some(id) = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .filter(|s| segment(s).is_ok())
                {
                    sessions.push((
                        item.metadata()
                            .and_then(|m| m.modified())
                            .map_err(storage)?,
                        id.to_owned(),
                    ));
                }
            }
            sessions.sort_unstable_by(|a, b| b.cmp(a));
            Ok(sessions.into_iter().map(|(_, s)| s).collect())
        })
        .await
        .map_err(storage)?
    }

    async fn load(&self, id: &str) -> Result<Vec<Value>> {
        segment(id)?;
        let path = self.sessions.join(format!("{id}.jsonl"));
        spawn_blocking(move || {
            check_dir(path.parent().unwrap())?;
            let file = regular(&path)?;
            if file.metadata().map_err(storage)?.len() > HARD {
                return Err(storage("session"));
            }
            let mut records = vec![];
            let mut reader = BufReader::new(file);
            let mut line = Vec::new();
            while reader.read_until(b'\n', &mut line).map_err(storage)? != 0 {
                if line.last() != Some(&b'\n') {
                    return Err(storage("truncated"));
                }
                records.push(serde_json::from_slice(&line).map_err(storage)?);
                line.clear();
            }
            if records.is_empty() {
                return Err(storage("empty"));
            }
            Ok(records)
        })
        .await
        .map_err(storage)?
    }

    async fn append(&self, id: &str, entry: Value) -> Result<()> {
        segment(id)?;
        let path = self.sessions.join(format!("{id}.jsonl"));
        spawn_blocking(move || {
            check_dir(path.parent().unwrap())?;
            let mut bytes = serde_json::to_vec(&entry).map_err(storage)?;
            bytes.push(b'\n');
            if fs::symlink_metadata(&path).is_ok_and(|m| !m.is_file()) {
                return Err(storage("session"));
            }
            let mut file = options()
                .append(true)
                .create(true)
                .open(&path)
                .map_err(storage)?;
            let stat = file.metadata().map_err(storage)?;
            if !stat.is_file() || stat.len() + bytes.len() as u64 > HARD {
                return Err(storage("session"));
            }
            if let Err(err) = file.write_all(&bytes).and_then(|()| file.sync_all()) {
                let _ = file.set_len(stat.len());
                return Err(storage(err));
            }
            Ok(())
        })
        .await
        .map_err(storage)?
    }

    async fn publish(
        &self,
        session: &str,
        path: &Path,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let source = self.profile.cwd.join(path);
        let name = source
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(missing)?;
        let file = tokio::fs::File::from_std(regular(&source)?);
        let meta = file.metadata().await.map_err(storage)?;
        if meta.len() > files::PUBLISH_LIMIT {
            return Err(files::large());
        }
        self.store(session, name, file, Some((&source, meta)), cancel)
            .await
    }
}
