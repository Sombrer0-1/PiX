mod auth;
mod transport;

use std::{
    env,
    path::PathBuf,
    process::{ExitCode, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};

use agent_api::{CancellationToken, Fault, Result};
use service::Host;
use storage::Disk;
use tokio::{
    net::TcpListener,
    process::Command,
    time::{sleep, timeout},
};

use auth::Gate;
use transport::App;

fn bad_config() -> Fault {
    Fault::new("BAD_CONFIG", "请检查后端端口、路径和环境变量。")
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

async fn office() -> bool {
    let probe = Command::new("python")
        .args(["-I", "-c", "import docx,pptx"])
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    matches!(timeout(Duration::from_secs(8),probe).await,Ok(Ok(status)) if status.success())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    if let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! {
            _=term.recv()=>{},
            _=tokio::signal::ctrl_c()=>{}
        }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}

async fn run(secret: String) -> Result<()> {
    let home = env::home_dir().ok_or_else(bad_config)?;
    let work = match env_path("PIX_WORKDIR") {
        Some(p) if p.is_absolute() && p.is_dir() => p,
        None => {
            let path = home.join("PiX");
            std::fs::create_dir_all(&path).map_err(|_| bad_config())?;
            path
        }
        _ => return Err(bad_config()),
    };
    if env::var("PIX_HOST").is_ok_and(|s| s != "127.0.0.1") {
        return Err(bad_config());
    }
    let port = env::var("PIX_PORT")
        .unwrap_or_else(|_| "8787".into())
        .parse::<u16>()
        .map_err(|_| bad_config())?;
    if port == 0 {
        return Err(bad_config());
    }
    let root = env_path("PIX_RENDERER_DIR");
    if root
        .as_ref()
        .is_some_and(|dir| !dir.is_absolute() || !dir.join("index.html").is_file())
    {
        return Err(bad_config());
    }
    let origin = env::var("PIX_ORIGIN").unwrap_or_else(|_| {
        format!(
            "http://127.0.0.1:{}",
            if root.is_some() { port } else { 5173 }
        )
    });
    let gate = Gate::new(&secret, &origin)?;
    drop(secret);
    let mock = env::var("PIX_MOCK").is_ok_and(|s| s == "1");
    let mut data =
        env_path("PI_CODING_AGENT_DIR").unwrap_or_else(|| home.join(".pi").join("agent"));
    let gui = if mock {
        data.push("web-mock");
        data.clone()
    } else if cfg!(windows) {
        env_path("APPDATA")
            .unwrap_or_else(|| home.join("AppData").join("Roaming"))
            .join("pix")
    } else {
        env_path("XDG_CONFIG_HOME")
            .unwrap_or_else(|| home.join(".config"))
            .join("pix")
    };
    if !data.is_absolute() || !gui.is_absolute() {
        return Err(bad_config());
    }
    let disk = Arc::new(Disk::open(data, gui, work, mock, office().await)?);
    let config = Arc::new(disk.config()?);
    let core = agent_core::create(config.clone(), disk.clone()).await?;
    let host = Host::new(core, disk.clone(), config);
    let closing = CancellationToken::new();
    let app = Arc::new(App {
        gate: Mutex::new(gate),
        host: host.clone(),
        disk,
        root,
        closing: closing.clone(),
    });
    let router = axum::Router::new()
        .fallback(transport::dispatch)
        .with_state(app);
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|_| Fault::new("UNAVAILABLE", "回环端口无法监听。"))?;
    println!("PiX Lite http://127.0.0.1:{port}");
    let sweeper = tokio::spawn({
        let host = host.clone();
        async move {
            loop {
                let _ = host.sweep().await;
                sleep(Duration::from_secs(86400)).await;
            }
        }
    });
    let signal = closing.clone();
    let server = axum::serve(listener, router)
        .with_graceful_shutdown(async move { signal.cancelled().await });
    let mut serving = tokio::spawn(async move { server.await });
    tokio::select! {
        _=shutdown_signal()=>{},
        _=&mut serving=>return Err(Fault::new("UNAVAILABLE","HTTP 服务意外退出。"))
    }
    closing.cancel();
    sweeper.abort();
    host.shutdown().await;
    if timeout(Duration::from_secs(5), &mut serving).await.is_err() {
        serving.abort()
    }
    Ok(())
}

fn main() -> ExitCode {
    let token = env::var("PIX_WEB_TOKEN").unwrap_or_default();
    // SAFETY: before Tokio or any other threads start. Child processes must not inherit the login token.
    unsafe {
        env::remove_var("PIX_WEB_TOKEN");
        #[cfg(unix)]
        libc::umask(0o077);
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("Tokio");
    match runtime.block_on(run(token)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("{err}");
            ExitCode::FAILURE
        }
    }
}
