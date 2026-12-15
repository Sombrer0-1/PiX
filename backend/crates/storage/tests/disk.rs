use std::fs;
use std::io::Cursor;

use agent_api::{CancellationToken, Fault, Storage};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageFormat};
use serde_json::json;
use storage::{Change, Disk, ImagePolicy, UPLOAD_LIMIT, WebStore};
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex, repeat};

#[tokio::test]
async fn fragmented_upload_preserves_bytes_and_cleans_up_cancelled_or_excess_input() {
    let root = tempdir().unwrap();
    let path = root.path();
    let store = Disk::open(
        path.join("profile"),
        path.join("gui"),
        path.to_owned(),
        false,
        false,
    )
    .unwrap();
    let mut data = b"\x89PNG\r\n\x1a\n".to_vec();
    data.resize((128 << 10) + 1, 0x66);
    let (mut tx, rx) = duplex(127);
    let (_, file) = tokio::join!(
        async {
            tx.write_all(&data[..3]).await.unwrap();
            tokio::task::yield_now().await;
            tx.write_all(&data[3..]).await.unwrap();
            tx.shutdown().await.unwrap();
        },
        store.receive("s", "test.png", rx, CancellationToken::new()),
    );
    let file = file.unwrap();
    assert_eq!(file["kind"], "image");
    let mut actual = Vec::new();
    store
        .download("s", &file)
        .unwrap()
        .read_to_end(&mut actual)
        .await
        .unwrap();
    assert_eq!(actual, data);
    let cancel = CancellationToken::new();
    let (mut tx, rx) = duplex(127);
    let (_, result) = tokio::join!(
        async {
            tx.write_all(b"partial").await.unwrap();
            tokio::task::yield_now().await;
            cancel.cancel();
        },
        store.receive("s", "cancel.txt", rx, cancel.clone()),
    );
    assert_eq!(result.unwrap_err().code, "INTERRUPTED");
    let input = repeat(0).take(UPLOAD_LIMIT + 1);
    let too_large = store
        .receive("s", "large.bin", input, CancellationToken::new())
        .await;
    assert_eq!(too_large.unwrap_err().code, "TOO_LARGE");
    assert_eq!(
        fs::read_dir(path.join("profile/rust/web-files/s"))
            .unwrap()
            .count(),
        1
    );
}

#[tokio::test]
async fn stream_records_across_buffers_and_list_fresh_revisions() {
    let root = tempdir().unwrap();
    let path = root.path();
    let store = Disk::open(
        path.join("profile"),
        path.join("gui"),
        path.to_owned(),
        false,
        false,
    )
    .unwrap();
    let sessions = path.join("profile/rust/web-sessions");
    let log = sessions.join("a.jsonl");
    let first = json!({"text":"跨缓冲区\n".repeat(45000)});
    let next = json!({"n":2});
    assert_eq!(store.append("a", first.clone()).await.unwrap(), first);
    let original = store.list().await.unwrap()[0].revision.unwrap();
    assert_eq!(store.append("a", next.clone()).await.unwrap(), next);
    store.append("b", json!(1)).await.unwrap();
    // Identical modification times must still sort by descending session id.
    let modified = fs::metadata(&log).unwrap().modified().unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(sessions.join("b.jsonl"))
        .unwrap()
        .set_modified(modified)
        .unwrap();
    let listed = store.list().await.unwrap();
    assert_eq!(listed[0].id, "b");
    assert_eq!(listed[1].id, "a");
    let revision = listed[1].revision.unwrap();
    assert_eq!(revision.modified, modified);
    assert_eq!(revision.len, fs::metadata(&log).unwrap().len());
    assert!(revision.len > original.len);
    let mut records = Vec::new();
    store
        .visit("a", &mut |v| {
            records.push(v);
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(records, [first, next]);
    assert_eq!(store.load("a").await.unwrap(), records);
    let mut calls = 0;
    let error = store
        .visit("a", &mut |_| {
            calls += 1;
            Err(Fault::new("VISITOR", "stop"))
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "VISITOR");
    assert_eq!(calls, 1);
    for content in ["", "{}", "{}\n{", "{}\n\n", "bad\n"] {
        fs::write(&log, content).unwrap();
        assert_eq!(store.load("a").await.unwrap_err().code, "STORAGE");
        assert_eq!(fs::read_to_string(&log).unwrap(), content);
    }
    fs::File::create(&log)
        .unwrap()
        .set_len((32 << 20) + 1)
        .unwrap();
    assert_eq!(store.load("a").await.unwrap_err().code, "STORAGE");
    assert!(store.append("a", json!({})).await.is_err());
    assert!(store.load("../a").await.is_err());
}

#[cfg(any(unix, windows))]
#[tokio::test]
async fn revision_detects_changes_with_identical_size_and_modification_time() {
    let root = tempdir().unwrap();
    let path = root.path();
    let store = Disk::open(
        path.join("profile"),
        path.join("gui"),
        path.to_owned(),
        false,
        false,
    )
    .unwrap();
    let log = path.join("profile/rust/web-sessions/s.jsonl");
    store.append("s", json!(1)).await.unwrap();
    let before = store.list().await.unwrap()[0].revision.unwrap();
    #[cfg(unix)]
    {
        let replacement = log.with_extension("tmp");
        fs::write(&replacement, b"2\n").unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&replacement)
            .unwrap()
            .set_modified(before.modified)
            .unwrap();
        fs::rename(&replacement, &log).unwrap();
    }
    #[cfg(windows)]
    let original = {
        let permissions = fs::metadata(&log).unwrap().permissions();
        let mut changed = permissions.clone();
        changed.set_readonly(true);
        fs::set_permissions(&log, changed).unwrap();
        permissions
    };
    let after = store.list().await.unwrap()[0].revision.unwrap();
    #[cfg(windows)]
    fs::set_permissions(&log, original).unwrap();
    assert_eq!(before.len, after.len);
    assert_eq!(before.modified, after.modified);
    assert_ne!(before.identity, after.identity);
}

#[tokio::test]
async fn resize_block_and_original_do_not_change_the_upload() {
    let root = tempdir().unwrap();
    let path = root.path();
    let store = Disk::open(
        path.join("profile"),
        path.join("gui"),
        path.to_owned(),
        false,
        false,
    )
    .unwrap();
    let mut data = Vec::new();
    DynamicImage::new_rgb8(3200, 80)
        .write_to(Cursor::new(&mut data), ImageFormat::Png)
        .unwrap();
    let file = store
        .receive(
            "session",
            "原图.png",
            data.as_slice(),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(file["kind"], "image");
    let ids = [file["id"].as_str().unwrap().to_owned()];
    for (policy, width) in [
        (ImagePolicy::Resize, 2000),
        (ImagePolicy::Original, 3200),
        (ImagePolicy::Blocked, 0),
    ] {
        let input = store
            .prepare("session", "", &ids, policy, &CancellationToken::new())
            .await
            .unwrap();
        if width == 0 {
            assert!(input.images.is_empty());
            continue;
        }
        let bytes = STANDARD
            .decode(input.images[0]["data"].as_str().unwrap())
            .unwrap();
        if policy == ImagePolicy::Original {
            assert_eq!(bytes, data)
        }
        assert_eq!(image::load_from_memory(&bytes).unwrap().width(), width);
    }
    let mut original = Vec::new();
    store
        .download("session", &file)
        .unwrap()
        .read_to_end(&mut original)
        .await
        .unwrap();
    assert_eq!(original, data);
    assert!(store.download("other", &file).is_err());
}

#[tokio::test]
async fn reject_broken_files_unsafe_paths_and_duplicate_hosts() {
    let root = tempdir().unwrap();
    let path = root.path();
    let open = || {
        Disk::open(
            path.join("profile"),
            path.join("gui"),
            path.to_owned(),
            false,
            false,
        )
    };
    let store = open().unwrap();
    assert!(open().is_err());
    let data = &b"data"[..];
    for name in ["..", "a/b", "NUL.txt", "C:\\file", "com1", ".", "a\nb"] {
        assert!(
            store
                .receive("session", name, data, CancellationToken::new())
                .await
                .is_err()
        );
    }
    assert!(
        store
            .receive("../other", "ok.txt", data, CancellationToken::new())
            .await
            .is_err()
    );
    let signal = CancellationToken::new();
    signal.cancel();
    assert!(
        store
            .receive("session", "ok.txt", data, signal)
            .await
            .is_err()
    );
    assert_eq!(
        fs::read_dir(path.join("profile/rust/web-files/session"))
            .unwrap()
            .count(),
        0
    );
    assert!(
        store
            .publish("session", path, CancellationToken::new())
            .await
            .is_err()
    );
    let session = path.join("profile/rust/web-sessions/broken.jsonl");
    fs::write(&session, b"{").unwrap();
    assert!(store.load("broken").await.is_err());
    assert_eq!(fs::read(session).unwrap(), b"{");
    let config = path.join("profile/auth.json");
    fs::write(&config, b"{").unwrap();
    assert!(
        store
            .update(Change::Auth {
                provider: "openai".into(),
                key: Some("test".into())
            })
            .await
            .is_err()
    );
    assert_eq!(fs::read(&config).unwrap(), b"{");
    fs::write(config, b"{}").unwrap();
    let changed = store
        .update(Change::Preferences(
            json!({"autoResizeImages":false,"enabledModels":["a"]}),
        ))
        .await
        .unwrap();
    assert_eq!(changed.preferences["autoResizeImages"], false);
    let changed = store
        .update(Change::Preferences(
            json!({"autoResizeImages":true,"enabledModels":null}),
        ))
        .await
        .unwrap();
    assert_eq!(changed.preferences["autoResizeImages"], true);
    let settings = fs::read_to_string(path.join("profile/settings.json")).unwrap();
    assert!(!settings.contains("enabledModels"));
}
