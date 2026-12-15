use agent_api::{AgentEvent, CancellationToken, Emit};
use serde_json::json;
use std::fs;
use std::sync::Arc;
use std::time::Duration;
use tools::{Execution, Input};

#[tokio::test]
async fn line_scans_keep_crlf_offsets_utf8_errors_and_grep_previews() {
    let dir = tempfile::tempdir().unwrap();
    let signal = CancellationToken::new();
    let emit: Emit = Arc::new(|_| panic!("unexpected input"));
    let tools = Execution {
        input: &Input::default(),
        emit: &emit,
        cwd: dir.path(),
        cancel: &signal,
        mode: "read-only",
    };
    let file = dir.path().join("lines");
    fs::write(&file, "first\r\n\nnext\r\nlast\r").unwrap();
    assert_eq!(
        tools
            .run("read", &json!({"path":"lines","offset":2}))
            .await
            .unwrap(),
        "\nnext\nlast\r\n"
    );
    fs::write(&file, b"one\n\xFF\ntwo\n").unwrap();
    assert!(
        tools
            .run("read", &json!({"path":"lines","offset":3}))
            .await
            .is_err()
    );
    assert_eq!(
        tools.run("grep", &json!({"pattern":"."})).await.unwrap(),
        "lines:1: one\n"
    );
    fs::write(
        &file,
        format!("skip\n{}\r\nzero\0\nmore\n", "文".repeat(2048)),
    )
    .unwrap();
    assert_eq!(
        tools
            .run("grep", &json!({"pattern":"文|more"}))
            .await
            .unwrap(),
        format!("lines:2: {}\n", "文".repeat(1024))
    );
    fs::write(&file, "文".repeat(24000)).unwrap();
    let read = tools.run("read", &json!({"path":"lines"})).await.unwrap();
    assert_eq!(read.lines().next().unwrap().len(), 65535);
    assert!(read.ends_with("第 1 行开始]"));
    let common = tools::definitions(false);
    let acp = tools::definitions(true);
    assert_eq!(&acp[..common.len()], common);
    assert_eq!(acp.len(), common.len() + 4);
    assert!(common.iter().all(|tool| tool["name"] != "compress"));
}

#[tokio::test]
async fn utf8_ranges_and_exact_edits_preserve_unmatched_lines() {
    let dir = tempfile::tempdir().unwrap();
    let signal = CancellationToken::new();
    let emit: Emit = Arc::new(|_| panic!("unexpected input"));
    let tools = Execution {
        input: &Input::default(),
        emit: &emit,
        cwd: dir.path(),
        cancel: &signal,
        mode: "approval",
    };
    tools
        .run(
            "write",
            &json!({"path":"test.txt","content":"one\r\ntwo\r\nthree\r\n"}),
        )
        .await
        .unwrap();
    tools.run("edit",&json!({"path":"test.txt","edits":[{"oldText":"one\ntwo","newText":"壹\n贰"},{"oldText":"three","newText":"叁"}]})).await.unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join("test.txt")).unwrap(),
        "壹\r\n贰\r\n叁\r\n"
    );
    assert!(tools.run("edit",&json!({"path":"test.txt","edits":[{"oldText":"壹\n贰","newText":"a"},{"oldText":"壹","newText":"b"}]})).await.is_err());
    assert_eq!(
        tools
            .run("read", &json!({"path":"test.txt","offset":2,"limit":1}))
            .await
            .unwrap()
            .lines()
            .next(),
        Some("贰")
    );
    assert!(
        tools
            .run("grep", &json!({"pattern":"贰","glob":"*.txt"}))
            .await
            .unwrap()
            .contains("test.txt:2:")
    );
    assert!(
        tools
            .run("find", &json!({"pattern":"*.txt"}))
            .await
            .unwrap()
            .contains("test.txt")
    );
    assert!(
        tools
            .run("ls", &json!({}))
            .await
            .unwrap()
            .contains("test.txt")
    );
    fs::write(
        dir.path().join("edge"),
        format!("{}\n下一行", "a".repeat(65536)),
    )
    .unwrap();
    assert!(
        tools
            .run("read", &json!({"path":"edge"}))
            .await
            .unwrap()
            .contains("已截断")
    );
    #[cfg(unix)]
    assert!(
        tools
            .run("write", &json!({"path":r"C:\bogus","content":"x"}))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn approval_is_explicit_single_use_and_revocable() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().join("work");
    fs::create_dir(&cwd).unwrap();
    let target = dir.path().join("outside.txt");
    for decision in ["允许执行", "拒绝", "取消"] {
        let signal = CancellationToken::new();
        let stop = signal.clone();
        let input = Arc::new(Input::default());
        let control = input.clone();
        let emit: Emit = Arc::new(move |event| {
            if let AgentEvent::Question(req) = event {
                assert_eq!(req["purpose"], "tool_approval");
                let mut response = json!({"id":req["id"],"answers":{"approval":"以后都允许"}});
                assert!(!control.respond(response.clone()));
                if decision == "取消" {
                    stop.cancel();
                    return;
                }
                response["answers"]["approval"] = json!(decision);
                assert!(control.respond(response.clone()));
                assert!(!control.respond(response));
            }
        });
        let tools = Execution {
            input: &input,
            emit: &emit,
            cwd: &cwd,
            cancel: &signal,
            mode: "approval",
        };
        let ok = tools
            .run("write", &json!({"path":target,"content":decision}))
            .await
            .is_ok();
        assert_eq!(ok, decision == "允许执行");
        assert_eq!(fs::read_to_string(&target).unwrap(), "允许执行");
    }
    let emit: Emit = Arc::new(|_| panic!("no questions expected"));
    let signal = CancellationToken::new();
    let mut tools = Execution {
        input: &Input::default(),
        emit: &emit,
        cwd: &cwd,
        cancel: &signal,
        mode: "read-only",
    };
    for name in ["write", "edit", "bash", "publish_file"] {
        assert!(
            tools
                .run(
                    name,
                    &json!({"path":target,"command":"echo test","content":"no"})
                )
                .await
                .is_err()
        );
    }
    tools.mode = "unattended";
    tools
        .run("write", &json!({"path":target,"content":"yes"}))
        .await
        .unwrap();
    assert_eq!(fs::read_to_string(target).unwrap(), "yes");
}

#[tokio::test]
async fn bash_runs_locally_and_cancellation_reaps_its_children() {
    let dir = tempfile::tempdir().unwrap();
    let signal = CancellationToken::new();
    let emit: Emit = Arc::new(|_| panic!("no questions expected"));
    let tools = Execution {
        input: &Input::default(),
        emit: &emit,
        cwd: dir.path(),
        cancel: &signal,
        mode: "approval",
    };
    let out = tools
        .run(
            "bash",
            &json!({"command":"printf done > sample; cat sample"}),
        )
        .await
        .unwrap();
    assert_eq!(out, "done");
    assert_eq!(
        fs::read_to_string(dir.path().join("sample")).unwrap(),
        "done"
    );
    let stop = signal.clone();
    let started = dir.path().join("started");
    let monitor = tokio::spawn(async move {
        for _ in 0..200 {
            if started.exists() {
                stop.cancel();
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("shell not started");
    });
    let result=tools.run("bash",&json!({"command":"(printf ready > started; sleep 1; printf failed > after) & wait","timeout":8})).await;
    monitor.await.unwrap();
    assert!(result.is_err());
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert!(!dir.path().join("after").exists());
}
