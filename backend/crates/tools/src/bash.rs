use agent_api::CancellationToken;
use std::io;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};

#[cfg(windows)]
pub(super) mod group {
    use super::*;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };

    pub fn command() -> Command {
        let git = Path::new(r"C:\Program Files\Git\bin\bash.exe");
        let mut cmd = Command::new(if git.exists() { git } else { Path::new("bash") });
        cmd.creation_flags(0x0800_0000);
        cmd
    }

    pub fn attach(child: &Child) -> io::Result<OwnedHandle> {
        let proc = child
            .raw_handle()
            .ok_or_else(|| io::Error::other("bash terminated"))?;
        // The returned kernel handle has unique ownership. Closing it also terminates
        // any children still belonging to this job, even after the shell exits.
        unsafe {
            let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if raw.is_null() {
                return Err(io::Error::last_os_error());
            }
            let job = OwnedHandle::from_raw_handle(raw);
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                size_of_val(&info) as u32,
            ) == 0
                || AssignProcessToJobObject(job.as_raw_handle(), proc) == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(job)
        }
    }
}

#[cfg(unix)]
pub(super) mod group {
    use super::*;
    pub struct Group(i32);
    impl Drop for Group {
        fn drop(&mut self) {
            // Only the private group created below, never the host process group.
            unsafe {
                libc::kill(-self.0, libc::SIGKILL);
            }
        }
    }

    pub fn command() -> Command {
        let mut cmd = Command::new("bash");
        cmd.process_group(0);
        cmd
    }

    pub fn attach(child: &Child) -> io::Result<Group> {
        let id = child
            .id()
            .filter(|id| *id > 1)
            .ok_or_else(|| io::Error::other("bash terminated"))?;
        Ok(Group(id as i32))
    }
}

async fn drain(mut pipe: impl AsyncRead + Unpin) -> io::Result<String> {
    const CAP: usize = 32768;
    let mut data = Vec::new();
    let mut buf = [0; 4096];
    let mut truncated = false;
    loop {
        let n = pipe.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        let keep = n.min(CAP - data.len());
        data.extend_from_slice(&buf[..keep]);
        truncated |= keep < n;
    }
    let mut text = String::from_utf8_lossy(&data).into_owned();
    if truncated {
        text.push_str("\n[输出过长，已截断]");
    }
    Ok(text)
}

pub(crate) async fn run(
    cwd: &Path,
    script: &str,
    seconds: u64,
    cancel: &CancellationToken,
) -> Result<String, String> {
    let mut child = group::command()
        .args(["--noprofile", "--norc", "-s"])
        .env_remove("PIX_WEB_TOKEN")
        .env_remove("BASH_ENV")
        .current_dir(cwd)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动 Bash：{e}"))?;
    // Do not supply any command until the process tree belongs to this run.
    let tree = group::attach(&child).map_err(|e| e.to_string())?;
    let mut input = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let output = tokio::select! {
        biased;
        _=cancel.cancelled()=>Err("已停止命令。".to_string()),
        _=tokio::time::sleep(Duration::from_secs(seconds.clamp(1,600)))=>Err("命令超时。".to_string()),
        result=async{
            let write=async move {
                input.write_all(script.as_bytes()).await?;
                input.write_all(b"\n").await?;
                input.shutdown().await
            };
            tokio::try_join!(write,child.wait(),drain(stdout),drain(stderr))
        }=>result.map_err(|e|e.to_string())
    };
    drop(tree);
    if output.is_err() {
        let _ = child.kill().await;
    }
    let (_, status, out, err) = output?;
    let text = format!("{out}{err}");
    if !status.success() {
        Err(format!("{status}\n{text}"))
    } else {
        Ok(text)
    }
}
