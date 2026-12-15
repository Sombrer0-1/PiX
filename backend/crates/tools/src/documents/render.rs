//! Optional single-shot conversion. All input names passed to soffice are generated here.
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use agent_api::CancellationToken;
use serde_json::Value;
use tokio::process::Command;
use url::Url;

use super::{bytes, check, format, save};
use crate::bash::group;

// Calc and Writer use different numeric values for "never update links".
// This file only exists in the disposable per-conversion user profile.
const PROFILE: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
 <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
  <prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
  <prop oor:name="DisableActiveContent" oor:op="fuse"><value>true</value></prop>
  <prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop>
 </item>
 <item oor:path="/org.openoffice.Office.Calc/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>1</value></prop></item>
 <item oor:path="/org.openoffice.Office.Writer/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>2</value></prop></item>
</oor:items>"#;

fn executable() -> Option<PathBuf> {
    if let Some(value) = env::var_os("PIX_SOFFICE") {
        let path = PathBuf::from(value);
        return (path.is_absolute() && path.is_file()).then_some(path);
    }
    #[cfg(windows)]
    let names = ["soffice.com", "soffice.exe"];
    #[cfg(not(windows))]
    let names = ["soffice", "libreoffice"];
    let path = env::var_os("PATH").unwrap_or_default();
    let mut dirs: Vec<_> = env::split_paths(&path)
        .filter(|p| p.is_absolute())
        .collect();
    #[cfg(windows)]
    if let Some(programs) = env::var_os("ProgramFiles") {
        dirs.push(PathBuf::from(programs).join("LibreOffice").join("program"));
    }
    #[cfg(unix)]
    dirs.push(PathBuf::from("/usr/bin"));
    dirs.into_iter()
        .flat_map(|dir| names.map(|name| dir.join(name)))
        .find(|p| p.is_file())
}

pub(super) async fn convert(
    cwd: &Path,
    path: PathBuf,
    output: PathBuf,
    cancel: &CancellationToken,
) -> Result<Value, String> {
    let from = format(&path)?;
    let target = format(&output)?;
    let conversion = match (from.as_str(), target.as_str()) {
        ("docx" | "xlsx" | "pptx", "pdf") => "pdf",
        ("xlsx", "xlsx") => "xlsx:Calc MS Excel 2007 XML",
        _ => return Err("支持 Word、PPT、Excel 导出 PDF 或 Excel 重算后另存为 xlsx。".into()),
    };
    let program = executable().ok_or("未安装或未配置 LibreOffice，仍可读写文档和检查结构。")?;
    let source = cwd.join(path);
    let dir = tokio::task::spawn_blocking(move || {
        let data = bytes(&source, office::MAX_BYTES)?;
        office::check_render_input(&from, &data)?;
        let io_error = |_| "无法准备转换临时目录。";
        let dir = tempfile::tempdir().map_err(io_error)?;
        fs::create_dir(dir.path().join("converted")).map_err(io_error)?;
        let user = dir.path().join("profile/user");
        fs::create_dir_all(&user).map_err(io_error)?;
        fs::write(user.join("registrymodifications.xcu"), PROFILE).map_err(io_error)?;
        let input = dir.path().join(format!("source.{from}"));
        fs::write(&input, data).map_err(io_error)?;
        Ok::<_, String>((dir, input))
    })
    .await
    .map_err(|_| "无法检查文档。")??;
    let (dir, input) = dir;
    let profile =
        Url::from_directory_path(dir.path().join("profile")).map_err(|_| "无效的转换配置路径。")?;
    let mut cmd = Command::new(program);
    cmd.current_dir(dir.path()).env_clear();
    for key in [
        "PATH",
        "LANG",
        "LC_ALL",
        "SystemRoot",
        "WINDIR",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "COMSPEC",
        "PATHEXT",
    ] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
    for key in [
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
    ] {
        cmd.env(key, dir.path());
    }
    cmd.arg(format!("-env:UserInstallation={profile}"))
        .args([
            "--headless",
            "--nologo",
            "--nodefault",
            "--norestore",
            "--convert-to",
            conversion,
            "--outdir",
        ])
        .arg(dir.path().join("converted"))
        .arg(input)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    #[cfg(unix)]
    cmd.process_group(0);
    check(cancel)?;
    let mut child = cmd.spawn().map_err(|_| "无法启动 LibreOffice。")?;
    let tree = group::attach(&child).map_err(|_| "无法管理转换进程。")?;
    let status = tokio::select! {
        biased;
        _=cancel.cancelled()=>Err("已取消转换。"),
        _=tokio::time::sleep(Duration::from_secs(90))=>Err("LibreOffice 转换超过 90 秒。"),
        result=child.wait()=>result.map_err(|_|"无法获取转换结果。")
    };
    drop(tree);
    if status.is_err() {
        let _ = child.kill().await;
    }
    if !status?.success() {
        return Err("LibreOffice 转换失败，原件未改动。".into());
    }
    let (cwd, signal) = (cwd.to_owned(), cancel.clone());
    tokio::task::spawn_blocking(move || {
        let file = dir
            .path()
            .join("converted")
            .join(format!("source.{target}"));
        let data = bytes(&file, office::MAX_BYTES)
            .map_err(|_| "LibreOffice 未生成有效文件，或结果超过 32 MiB。")?;
        let details = office::validate(&target, &data)?;
        let mut result = save(&cwd, &output, data, &signal)?;
        result["summary"] = details;
        Ok(result)
    })
    .await
    .map_err(|_| "无法读取转换结果。")?
}
