use std::collections::HashSet;
use std::fs::Metadata;
use std::path::{Path, PathBuf};
use std::time::Duration;

use agent_api::{AgentCore, CancellationToken, Fault, PreparedInput, Result, Storage};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use tokio::{
    fs::{self, File},
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
};
use uuid::Uuid;

use super::{Disk, ImagePolicy, check_dir, missing, private_dir, regular, segment, storage};

pub const UPLOAD_LIMIT: u64 = 16 << 20;
pub(super) const PUBLISH_LIMIT: u64 = 32 << 20;
const TTL: Duration = Duration::from_secs(86400);

pub(super) fn large() -> Fault {
    Fault::new("TOO_LARGE", "文件大小超过限制。")
}
fn invalid() -> Fault {
    Fault::new("BAD_FILE", "文件名无效或文件已改变。")
}

pub fn valid_filename(name: &str) -> bool {
    let base = name.trim_end_matches([' ', '.']);
    if base.is_empty()
        || name.chars().count() > 160
        || name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
    {
        return false;
    }
    let stem = base
        .split('.')
        .next()
        .unwrap()
        .trim_end()
        .to_ascii_uppercase();
    !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !matches!(
            stem.as_bytes(),
            [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']
        )
}

fn extension(name: &str) -> String {
    let name = name.trim_end_matches([' ', '.']);
    match name.rsplit_once('.') {
        Some((base, ext))
            if !base.is_empty()
                && ext.len() <= 8
                && ext.bytes().all(|b| b.is_ascii_alphanumeric()) =>
        {
            ext.to_ascii_lowercase()
        }
        _ => "bin".to_owned(),
    }
}

fn image_type(header: &[u8]) -> Option<&'static str> {
    if header.starts_with(b"\x89PNG\r\n\x1a\n") && !header.windows(4).any(|b| b == b"acTL") {
        Some("image/png")
    } else if header.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if header.starts_with(b"GIF8") {
        Some("image/gif")
    } else if header.starts_with(b"RIFF") && header.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

// Bound decoded pixels before allocating a framebuffer. Only transform the model's
// copy, never the source served by the download endpoint.
fn model_image(
    bytes: Vec<u8>,
    policy: ImagePolicy,
    budget: u64,
    cancel: CancellationToken,
) -> Option<(Value, u64)> {
    use image::{
        DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits, codecs::jpeg::JpegEncoder,
    };
    use std::io::Cursor;
    let mime = image_type(&bytes[..bytes.len().min(4096)])?;
    let mut reader = ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = Limits::default();
    limits.max_alloc = Some(128 << 20);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    let (w, h) = decoder.dimensions();
    if !(1..=16_000_000).contains(&w.saturating_mul(h)) || cancel.is_cancelled() {
        return None;
    }
    let limit = budget.min(3_538_944) as usize; // 4.5 MiB after base64
    let encoded = |mime: &str, buf: &[u8]| {
        let mut image = json!({"mimeType":mime});
        image["data"] = Value::String(STANDARD.encode(buf));
        (image, buf.len() as u64)
    };
    if policy == ImagePolicy::Original || (w <= 2000 && h <= 2000 && bytes.len() <= limit) {
        drop(decoder);
        return Some(encoded(mime, &bytes));
    }
    let orientation = decoder.orientation().ok()?;
    let mut picture = DynamicImage::from_decoder(decoder).ok()?;
    drop(bytes);
    picture.apply_orientation(orientation);
    if w > 2000 || h > 2000 {
        picture = picture.thumbnail(2000, 2000)
    }
    let mut buf = Vec::new();
    if cancel.is_cancelled() {
        return None;
    }
    if picture.color().has_alpha() {
        picture
            .write_to(Cursor::new(&mut buf), ImageFormat::Png)
            .ok()?;
        if buf.len() <= limit {
            return Some(encoded("image/png", &buf));
        }
    }
    let rgb = picture.into_rgb8();
    for quality in [80, 55, 40] {
        if cancel.is_cancelled() {
            return None;
        }
        buf.clear();
        JpegEncoder::new_with_quality(&mut buf, quality)
            .encode_image(&rgb)
            .ok()?;
        if buf.len() <= limit {
            return Some(encoded("image/jpeg", &buf));
        }
    }
    None
}

fn same(a: &Metadata, b: &Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if a.dev() != b.dev() || a.ino() != b.ino() {
            return false;
        }
    }
    b.is_file()
        && a.len() == b.len()
        && a.modified().ok() == b.modified().ok()
        && a.created().ok() == b.created().ok()
}

struct Record {
    file: Value,
    path: PathBuf,
    reader: File,
    size: u64,
}

impl Disk {
    pub async fn receive(
        &self,
        session: &str,
        name: &str,
        reader: impl AsyncRead + Unpin,
        cancel: CancellationToken,
    ) -> Result<Value> {
        self.store(session, name, reader, None, cancel).await
    }

    pub(super) async fn store(
        &self,
        session: &str,
        name: &str,
        mut reader: impl AsyncRead + Unpin,
        original: Option<(&Path, Metadata)>,
        cancel: CancellationToken,
    ) -> Result<Value> {
        segment(session)?;
        if !valid_filename(name) {
            return Err(invalid());
        }
        check_dir(&self.files)?;
        if fs2::available_space(&self.files).map_err(storage)? < 256 << 20 {
            return Err(Fault::new("STORAGE", "剩余空间不足 256 MiB。"));
        }
        let parent = self.files.join(session);
        private_dir(&parent)?;
        let staging = tempfile::Builder::new()
            .prefix(".part-")
            .tempdir_in(&parent)
            .map_err(storage)?;
        let ext = extension(name);
        let mut writer = File::create_new(staging.path().join(format!("data.{ext}")))
            .await
            .map_err(storage)?;
        let limit = if original.is_some() {
            PUBLISH_LIMIT
        } else {
            UPLOAD_LIMIT
        };
        let mut image = None;
        let mut size = 0u64;
        let mut buf = vec![0u8; 64 << 10];
        let mut filled = 0;
        loop {
            let n = tokio::select! {
                _=cancel.cancelled()=>return Err(Fault::new("INTERRUPTED","已取消。")),
                n=reader.read(&mut buf[filled..])=>n.map_err(|_|invalid())?
            };
            size += n as u64;
            if size > limit {
                return Err(large());
            }
            // Coalesce short network reads into one disk write using the existing buffer.
            filled += n;
            if filled == buf.len() || n == 0 {
                image.get_or_insert_with(|| image_type(&buf[..filled.min(4096)]).is_some());
                writer.write_all(&buf[..filled]).await.map_err(storage)?;
                filled = 0;
            }
            if n == 0 {
                break;
            }
        }
        if let Some((path, before)) = &original {
            if size != before.len()
                || !same(before, &fs::symlink_metadata(path).await.map_err(storage)?)
            {
                return Err(invalid());
            }
        } else if size == 0 {
            return Err(Fault::new("BAD_FILE", "请上传非空文件。"));
        }
        writer.flush().await.map_err(storage)?;
        writer.sync_all().await.map_err(storage)?;
        drop(writer);
        let kind = if image == Some(true) {
            "image"
        } else if matches!(
            ext.as_str(),
            "txt"
                | "text"
                | "md"
                | "markdown"
                | "csv"
                | "tsv"
                | "json"
                | "jsonl"
                | "log"
                | "xml"
                | "yaml"
                | "yml"
                | "html"
                | "htm"
                | "css"
        ) {
            "text"
        } else {
            "file"
        };
        let id = Uuid::new_v4().to_string();
        let file = json!({"id":id,"name":name,"kind":kind,"size":size,"source":if original.is_some(){"result"}else{"upload"}});
        let meta = json!({"sessionId":session,"file":file});
        let mut description = File::create_new(staging.path().join("meta.json"))
            .await
            .map_err(storage)?;
        description
            .write_all(&serde_json::to_vec(&meta).map_err(storage)?)
            .await
            .map_err(storage)?;
        description.flush().await.map_err(storage)?;
        description.sync_all().await.map_err(storage)?;
        drop(description);
        if cancel.is_cancelled() {
            return Err(Fault::new("INTERRUPTED", "已取消。"));
        }
        fs::rename(staging.path(), parent.join(&id))
            .await
            .map_err(storage)?;
        let _ = staging.keep();
        Ok(file)
    }

    fn record(&self, session: &str, id: &str) -> Result<Record> {
        segment(session)?;
        if Uuid::parse_str(id).is_err() {
            return Err(missing());
        }
        let parent = self.files.join(session);
        let dir = parent.join(id);
        check_dir(&self.files)?;
        check_dir(&parent).map_err(|_| missing())?;
        check_dir(&dir).map_err(|_| missing())?;
        let (raw, meta) = regular(&dir.join("meta.json"))?;
        if meta.len() > 8192 {
            return Err(invalid());
        }
        let mut meta: Value =
            serde_json::from_reader(std::io::BufReader::new(raw)).map_err(storage)?;
        let file = meta["file"].take();
        let name = file["name"]
            .as_str()
            .filter(|s| valid_filename(s))
            .ok_or_else(invalid)?;
        let size = file["size"].as_u64().ok_or_else(invalid)?;
        if meta["sessionId"] != session
            || file["id"] != id
            || size > PUBLISH_LIMIT
            || !matches!(file["kind"].as_str(), Some("file" | "image" | "text"))
            || !matches!(file["source"].as_str(), Some("result" | "upload"))
            || file.as_object().is_none_or(|v| v.len() != 5)
        {
            return Err(invalid());
        }
        let path = dir.join(format!("data.{}", extension(name)));
        let (reader, meta) = regular(&path)?;
        if meta.len() != size {
            return Err(invalid());
        }
        Ok(Record {
            file,
            path,
            reader: File::from_std(reader),
            size,
        })
    }

    pub fn download(&self, session: &str, file: &Value) -> Result<File> {
        let record = self.record(session, file["id"].as_str().ok_or_else(missing)?)?;
        if file != &record.file {
            return Err(missing());
        }
        Ok(record.reader)
    }

    pub(super) async fn prepare_files(
        &self,
        session: &str,
        message: &str,
        ids: &[String],
        policy: ImagePolicy,
        cancel: &CancellationToken,
    ) -> Result<PreparedInput> {
        let mut input = PreparedInput {
            text: message.to_owned(),
            display_text: message.to_owned(),
            ..Default::default()
        };
        let mut total = 0;
        let mut text_left = 32768;
        let mut image_left = 8 << 20;
        for id in ids {
            if cancel.is_cancelled() {
                return Err(Fault::new("INTERRUPTED", "已取消。"));
            }
            let Record {
                file,
                path,
                reader,
                size,
            } = self.record(session, id)?;
            total += size;
            if total > 32 << 20 {
                return Err(large());
            }
            let mut item = json!({"path":path,"name":file["name"],"kind":file["kind"],"size":size});
            let is_text = file["kind"] == "text" && size <= text_left;
            let image = policy != ImagePolicy::Blocked
                && file["kind"] == "image"
                && size <= 4 << 20
                && size <= image_left;
            if is_text || image {
                let mut data = Vec::with_capacity(size as usize + 1);
                reader
                    .take(size + 1)
                    .read_to_end(&mut data)
                    .await
                    .map_err(storage)?;
                if data.len() as u64 != size {
                    return Err(invalid());
                }
                if is_text
                    && !data.contains(&0)
                    && let Ok(text) = std::str::from_utf8(&data)
                {
                    text_left -= size;
                    item["content"] = json!(text.trim_start_matches('\u{feff}'));
                }
                if image {
                    let signal = cancel.clone();
                    if let Some((image, used)) = tokio::task::spawn_blocking(move || {
                        model_image(data, policy, image_left, signal)
                    })
                    .await
                    .map_err(storage)?
                    {
                        image_left -= size.max(used);
                        input.images.push(image);
                    }
                }
            }
            input.inputs.push(file);
            input.attachments.push(item);
        }
        Ok(input)
    }

    // Called with admission suspended and no active run. Unknown sessions may be corrupt.
    pub async fn sweep(&self, core: &dyn AgentCore) -> Result<()> {
        check_dir(&self.files)?;
        check_dir(&self.sessions)?;
        let mut known: Option<HashSet<String>> = None;
        let mut dirs = fs::read_dir(&self.files).await.map_err(storage)?;
        while let Some(dir) = dirs.next_entry().await.map_err(storage)? {
            let id = dir.file_name().to_string_lossy().into_owned();
            if segment(&id).is_err() || check_dir(&dir.path()).is_err() {
                continue;
            }
            let mut refs: Option<HashSet<String>> = None;
            let Ok(mut entries) = fs::read_dir(dir.path()).await else {
                continue;
            };
            while let Ok(Some(item)) = entries.next_entry().await {
                let Ok(stat) = fs::symlink_metadata(item.path()).await else {
                    continue;
                };
                if !stat.is_dir()
                    || !stat
                        .modified()
                        .ok()
                        .and_then(|t| t.elapsed().ok())
                        .is_some_and(|a| a > TTL)
                {
                    continue;
                }
                // A session with only fresh uploads never needs to be replayed for cleanup.
                if refs.is_none() {
                    if known.is_none() {
                        known = Some(self.list().await?.into_iter().map(|s| s.id).collect());
                    }
                    refs = Some(if known.as_ref().unwrap().contains(&id) {
                        let Ok(ids) = core.references(&id).await else {
                            break;
                        };
                        ids.into_iter().collect()
                    } else {
                        HashSet::new()
                    });
                }
                let name = item.file_name().to_string_lossy().into_owned();
                if refs.as_ref().unwrap().contains(&name) {
                    continue;
                }
                if name.starts_with(".part-") || self.record(&id, &name).is_ok() {
                    let _ = fs::remove_dir_all(item.path()).await;
                }
            }
        }
        Ok(())
    }
}
