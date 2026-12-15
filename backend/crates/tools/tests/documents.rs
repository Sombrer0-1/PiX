use std::fs;
use std::sync::Arc;

use agent_api::{AgentEvent, CancellationToken, Emit};
use serde_json::{Value, json};
use tools::{Execution, Input};

#[test]
fn small_catalog_and_trusted_format_guides() {
    for acp in [true, false] {
        let base = tools::definitions(acp);
        let all = tools::definitions_for_documents(acp);
        assert!(all.starts_with(base));
        assert!(base.iter().any(|d| d["name"] == "load_skill"));
        assert!(!base.iter().any(|d| d["name"] == "office_create"));
        assert_eq!(all.len(), base.len() + 5);
    }
    for name in ["docx", "pptx", "xlsx", "pdf"] {
        assert!(tools::guide(name).unwrap().contains("office_read"));
    }
    assert!(tools::guide("../docx").is_none());
    assert!(tools::guide("custom").is_none());
}

#[tokio::test]
async fn writes_use_approval_and_never_replace_the_original() {
    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().join("work");
    fs::create_dir(&cwd).unwrap();
    let cancel = CancellationToken::new();
    let input = Arc::new(Input::default());
    let control = input.clone();
    let emit: Emit = Arc::new(move |event| {
        if let AgentEvent::Question(q) = event {
            assert_eq!(q["purpose"], "tool_approval");
            assert!(control.respond(json!({"id":q["id"],"answers":{"approval":"拒绝"}})));
        }
    });
    let mut exec = Execution {
        cwd: &cwd,
        mode: "approval",
        input: &input,
        cancel: &cancel,
        emit: &emit,
    };
    let create = json!({"output":"提纲.docx","content":{"paragraphs":["第一项"]}});
    let outside = json!({"output":"../outside.docx","content":{"paragraphs":["不可写"]}});
    assert!(
        exec.run("office_create", &outside)
            .await
            .unwrap_err()
            .contains("拒绝")
    );
    assert!(!tmp.path().join("outside.docx").exists());
    exec.run("office_create", &create).await.unwrap();
    let original = fs::read(cwd.join("提纲.docx")).unwrap();
    let edit = json!({"path":"提纲.docx","output":"副本.docx","operations":[{"action":"replace_text","paragraph":1,"find":"第一项","replace":"新内容"}]});
    assert!(exec.run("office_create", &create).await.is_err());
    let mut invalid = edit.clone();
    invalid["operations"][0]["paragraph"] = json!(999);
    assert!(exec.run("office_edit", &invalid).await.is_err());
    assert!(!cwd.join("副本.docx").exists());
    exec.mode = "read-only";
    assert!(exec.run("office_edit", &edit).await.is_err());
    assert!(
        exec.run(
            "office_render",
            &json!({"path":"提纲.docx","output":"提纲.pdf"})
        )
        .await
        .is_err()
    );
    assert!(
        exec.run("office_read", &json!({"path":"提纲.docx"}))
            .await
            .unwrap()
            .contains("第一项")
    );
    exec.run("office_validate", &json!({"path":"提纲.docx"}))
        .await
        .unwrap();
    exec.mode = "unattended";
    exec.run("office_edit", &edit).await.unwrap();
    assert_eq!(fs::read(cwd.join("提纲.docx")).unwrap(), original);
    assert!(
        exec.run("office_read", &json!({"path":"副本.docx"}))
            .await
            .unwrap()
            .contains("新内容")
    );
    cancel.cancel();
    assert!(exec.run("office_create", &outside).await.is_err());
    assert!(!tmp.path().join("outside.docx").exists());
}

#[tokio::test]
async fn optional_libreoffice_or_unavailable_without_affecting_native_editing() {
    let tmp = tempfile::tempdir().unwrap();
    let signal = CancellationToken::new();
    let emit: Emit = Arc::new(|_| panic!("unexpected approval"));
    let exec = Execution {
        cwd: tmp.path(),
        mode: "approval",
        cancel: &signal,
        emit: &emit,
        input: &Input::default(),
    };
    let workbook =
        json!({"sheets":[{"name":"数据","rows":[[19],[23],[{"formula":"SUM(A1:A2)"}]]}]});
    let cases = [
        ("表格.xlsx", workbook, 1),
        ("文稿.docx", json!({"paragraphs":["第一项","第二项"]}), 1),
        (
            "幻灯片.pptx",
            json!({"slides":[{"title":"第一页"},{"title":"第二页","body":"完成"}]}),
            2,
        ),
    ];
    for (name, content, pages) in cases {
        exec.run("office_create", &json!({"output":name,"content":content}))
            .await
            .unwrap();
        let path = format!("{name}.pdf");
        let result = exec
            .run("office_render", &json!({"path":name,"output":path}))
            .await;
        if std::env::var_os("PIX_TEST_LIBREOFFICE").is_none()
            && result
                .as_ref()
                .is_err_and(|err| err.contains("未安装或未配置"))
        {
            assert!(!tmp.path().join(&path).exists());
            continue;
        }
        let meta: Value = serde_json::from_str(&result.unwrap()).unwrap();
        assert_eq!(meta["summary"]["page_count"], pages);
        if name.ends_with(".xlsx") {
            exec.run("office_render", &json!({"path":name,"output":"重算.xlsx"}))
                .await
                .unwrap();
            let result = exec
                .run("office_read", &json!({"path":"重算.xlsx"}))
                .await
                .unwrap();
            let read: Value = serde_json::from_str(&result).unwrap();
            assert_eq!(read["rows"][2]["cells"]["A3"]["cached"].as_f64(), Some(42.));
        }
    }
}
