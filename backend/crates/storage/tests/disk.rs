use std::fs;
use std::io::Cursor;

use agent_api::{CancellationToken, Storage};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageFormat};
use serde_json::json;
use storage::{Change, Disk, ImagePolicy, WebStore};
use tempfile::tempdir;
use tokio::io::AsyncReadExt;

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
