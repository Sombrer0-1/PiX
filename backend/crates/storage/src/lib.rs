//! Local disk adapters. Rust never enumerates the TypeScript session or attachment trees.
mod files;
mod settings;

use std::fs;
use std::io::{Read, Seek, Write};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(windows)]
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};

use agent_api::{
    CancellationToken, Config, Fault, PreparedInput, Result, SessionFile, SessionRevision, Storage,
};
use async_trait::async_trait;
use serde_json::Value;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    task::spawn_blocking,
};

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
const SMALL_SESSION: u64 = 512 << 10;

enum SessionInput {
    Buffered(Vec<u8>),
    Stream(fs::File),
}

fn session_revision(meta: &fs::Metadata) -> Result<SessionRevision> {
    #[cfg(unix)]
    let identity = [
        meta.dev(),
        meta.ino(),
        meta.ctime() as u64,
        meta.ctime_nsec() as u64,
    ];
    #[cfg(windows)]
    let identity = [
        meta.creation_time(),
        u64::from(meta.file_attributes()),
        0,
        0,
    ];
    #[cfg(not(any(unix, windows)))]
    let identity = [0; 4];
    Ok(SessionRevision {
        modified: meta.modified().map_err(storage)?,
        len: meta.len(),
        identity,
    })
}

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

fn regular(path: &Path) -> Result<(fs::File, fs::Metadata)> {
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
    let opened = file.metadata().map_err(storage)?;
    if !opened.is_file() {
        return Err(Fault::new("BAD_FILE", "文件类型已更改。"));
    }
    Ok((file, opened))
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
    async fn session_input(&self, id: &str) -> Result<SessionInput> {
        segment(id)?;
        let path = self.sessions.join(format!("{id}.jsonl"));
        spawn_blocking(move || {
            check_dir(path.parent().unwrap())?;
            let (mut file, meta) = regular(&path)?;
            let len = meta.len();
            if len > HARD {
                return Err(storage("session"));
            }
            // Finish short sessions on the same worker that opened the file.
            if len <= SMALL_SESSION {
                let mut bytes = Vec::with_capacity(len as usize + 1);
                (&file)
                    .take(SMALL_SESSION + 1)
                    .read_to_end(&mut bytes)
                    .map_err(storage)?;
                if bytes.len() as u64 <= SMALL_SESSION {
                    return Ok(SessionInput::Buffered(bytes));
                }
                // A concurrent append crossed the threshold. Replay from the same handle.
                file.rewind().map_err(storage)?;
            }
            Ok(SessionInput::Stream(file))
        })
        .await
        .map_err(storage)?
    }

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
    async fn list(&self) -> Result<Vec<SessionFile>> {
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
                    let meta = item.metadata().map_err(storage)?;
                    if meta.is_file() {
                        sessions.push((id.to_owned(), session_revision(&meta)?));
                    }
                }
            }
            sessions.sort_unstable_by(|(a, left), (b, right)| {
                right.modified.cmp(&left.modified).then_with(|| b.cmp(a))
            });
            Ok(sessions
                .into_iter()
                .map(|(id, revision)| SessionFile {
                    id,
                    revision: Some(revision),
                })
                .collect())
        })
        .await
        .map_err(storage)?
    }

    async fn load(&self, id: &str) -> Result<Vec<Value>> {
        let mut records = vec![];
        self.visit(id, &mut |record| {
            records.push(record);
            Ok(())
        })
        .await?;
        Ok(records)
    }

    async fn visit(
        &self,
        id: &str,
        visit: &mut (dyn FnMut(Value) -> Result<()> + Send),
    ) -> Result<()> {
        let mut parse = |line: &str| {
            if !line.ends_with('\n') {
                return Err(storage("truncated"));
            }
            visit(serde_json::from_str(line).map_err(storage)?)
        };
        let file = match self.session_input(id).await? {
            SessionInput::Buffered(bytes) => {
                if bytes.is_empty() {
                    return Err(storage("empty"));
                }
                return std::str::from_utf8(&bytes)
                    .map_err(storage)?
                    .split_inclusive('\n')
                    .try_for_each(parse);
            }
            SessionInput::Stream(file) => file,
        };
        // Bound the read even if another process extends the file after the metadata check.
        let mut reader =
            BufReader::with_capacity(128 << 10, tokio::fs::File::from_std(file)).take(HARD + 1);
        let mut line = String::new();
        while reader.read_line(&mut line).await.map_err(storage)? != 0 {
            if reader.limit() == 0 {
                return Err(storage("session"));
            }
            parse(&line)?;
            line.clear();
        }
        if reader.limit() == HARD + 1 {
            return Err(storage("empty"));
        }
        Ok(())
    }

    async fn append(&self, id: &str, entry: Value) -> Result<Value> {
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
            Ok(entry)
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
        let (file, meta) = regular(&source)?;
        if meta.len() > files::PUBLISH_LIMIT {
            return Err(files::large());
        }
        self.store(
            session,
            name,
            tokio::fs::File::from_std(file),
            Some((&source, meta)),
            cancel,
        )
        .await
    }
}
