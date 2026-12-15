use super::auth::{Gate, Ticket, single};
use agent_api::{CancellationToken, Fault, Result};
use axum::{
    Json,
    body::{Body, to_bytes},
    extract::{
        FromRequestParts, Request, State,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use futures_util::TryStreamExt;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde_json::{Value, json};
use service::{Host, valid_id};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use storage::{Disk, UPLOAD_LIMIT, valid_filename};
use tokio::{
    fs::{self, File},
    io::AsyncReadExt,
    time::{Instant, interval_at, sleep_until, timeout},
};
use tokio_util::io::{ReaderStream, StreamReader};

const RFC3986: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');
const URI_COMPONENT: &AsciiSet = &RFC3986
    .remove(b'!')
    .remove(b'(')
    .remove(b')')
    .remove(b'\'')
    .remove(b'*');

pub struct App {
    pub host: Arc<Host>,
    pub disk: Arc<Disk>,
    pub gate: Mutex<Gate>,
    pub root: Option<PathBuf>,
    pub closing: CancellationToken,
}

fn invalid() -> Fault {
    Fault::new("INVALID", "请求格式无效。")
}
fn missing() -> Fault {
    Fault::new("NOT_FOUND", "没有这个接口。")
}
fn too_large() -> Fault {
    Fault::new("TOO_LARGE", "请求体过大。")
}
fn unsupported() -> Fault {
    Fault::new("UNSUPPORTED", "不支持的内容类型。")
}

fn failure(fault: Fault) -> Response {
    let status = match fault.code.as_str() {
        "INVALID" | "BAD_FILE" | "BAD_CONFIG" => 400,
        "UNAUTHENTICATED" => 401,
        "ORIGIN" => 403,
        "NOT_FOUND" => 404,
        "METHOD" => 405,
        "BUSY" | "STALE_SESSION" | "STALE_HEAD" | "STALE_INPUT" | "ID_CONFLICT"
        | "MODEL_REQUIRED" => 409,
        "TOO_LARGE" => 413,
        "UNSUPPORTED" => 415,
        "RATE_LIMIT" => 429,
        "UNAVAILABLE" => 503,
        _ => 500,
    };
    let error = if fault.message.chars().count() > 240 || fault.message.contains(['\r', '\n']) {
        "请求无法完成。"
    } else {
        &fault.message
    };
    (
        StatusCode::from_u16(status).unwrap(),
        Json(json!({"success":false,"code":fault.code,"error":error,"retryable":fault.retryable})),
    )
        .into_response()
}

fn ok(status: StatusCode, data: Value) -> Response {
    let mut envelope = json!({"success":true});
    envelope["data"] = data;
    (status, Json(envelope)).into_response()
}

pub async fn dispatch(State(app): State<Arc<App>>, request: Request) -> Response {
    let may_have_body = request.method() != Method::GET && request.method() != Method::HEAD;
    let mut response = route(app, request).await.unwrap_or_else(failure);
    // Host, origin, media type and declared length can all reject a request before its
    // body is consumed. Never let clients pool that HTTP/1 connection for a new write.
    if may_have_body && !response.status().is_success() {
        response
            .headers_mut()
            .insert(header::CONNECTION, HeaderValue::from_static("close"));
    }
    let headers = response.headers_mut();
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    headers.insert(
        "content-security-policy",
        HeaderValue::from_static("frame-ancestors 'none'"),
    );
    headers
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    response
}

fn query(raw: &str, allowed: &[&str]) -> Result<HashMap<String, String>> {
    let mut out = HashMap::new();
    for (key, value) in url::form_urlencoded::parse(raw.as_bytes()) {
        if !allowed.contains(&&*key)
            || !valid_id(&value)
            || out.insert(key.into_owned(), value.into_owned()).is_some()
        {
            return Err(invalid());
        }
    }
    Ok(out)
}

fn check_length(headers: &HeaderMap, limit: u64) -> Result<()> {
    if let Some(raw) = single(headers, "content-length")
        && raw.parse::<u64>().map_err(|_| invalid())? > limit
    {
        return Err(too_large());
    }
    Ok(())
}

async fn json_body(headers: &HeaderMap, body: Body, settings: bool) -> Result<Value> {
    let mut parts = single(headers, "content-type")
        .ok_or_else(unsupported)?
        .split(';')
        .map(str::trim);
    if !parts
        .next()
        .unwrap_or_default()
        .eq_ignore_ascii_case("application/json")
        || parts.filter_map(|p| p.split_once('=')).any(|(k, v)| {
            k.trim().eq_ignore_ascii_case("charset")
                && !v.trim().trim_matches('"').eq_ignore_ascii_case("utf-8")
        })
    {
        return Err(unsupported());
    }
    let limit = if settings { 1 << 20 } else { 65536 };
    check_length(headers, limit)?;
    let bytes = to_bytes(body, limit as usize)
        .await
        .map_err(|_| too_large())?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if bytes.len() > 65536 && value["type"] != "set_custom_providers" {
        return Err(too_large());
    }
    Ok(value)
}

fn filename(headers: &HeaderMap) -> Result<String> {
    let bad = || Fault::new("BAD_FILE", "文件名无效。");
    let raw = single(headers, "x-pix-name")
        .filter(|s| s.len() <= 2048)
        .ok_or_else(bad)?;
    let decoded = percent_decode_str(raw).decode_utf8().map_err(|_| bad())?;
    if !valid_filename(&decoded)
        || !utf8_percent_encode(&decoded, URI_COMPONENT)
            .to_string()
            .eq_ignore_ascii_case(raw)
    {
        return Err(bad());
    }
    Ok(decoded.into_owned())
}

fn cookie(mut response: Response, cookie: String) -> Response {
    response
        .headers_mut()
        .insert(header::SET_COOKIE, HeaderValue::from_str(&cookie).unwrap());
    response
}

async fn route(app: Arc<App>, req: Request) -> Result<Response> {
    let (mut parts, body) = req.into_parts();
    let path = parts.uri.path();
    let raw = parts.uri.query().unwrap_or("");
    let method = &parts.method;
    let headers = &parts.headers;
    let upgrade = headers.contains_key(header::UPGRADE);
    app.gate.lock().unwrap().check(headers, method, upgrade)?;
    if upgrade {
        if path != "/ws" || !raw.is_empty() {
            return Err(missing());
        }
        let ticket = app.gate.lock().unwrap().identify(headers)?;
        let permit = ticket
            .sockets
            .clone()
            .try_acquire_owned()
            .map_err(|_| Fault::new("RATE_LIMIT", "连接过多。").retry())?;
        let ws = WebSocketUpgrade::from_request_parts(&mut parts, &())
            .await
            .map_err(|_| invalid())?;
        return Ok(ws
            .max_message_size(65536)
            .max_frame_size(65536)
            .max_write_buffer_size(1 << 20)
            .on_upgrade(move |ws| async move {
                let _permit = permit;
                websocket(app, ticket, ws).await;
            }));
    }
    let expected = match path {
        "/api/health" | "/api/state" | "/api/sessions" | "/api/history" => Method::GET,
        "/api/login" | "/api/logout" | "/api/settings" | "/api/command" | "/api/files" => {
            Method::POST
        }
        p if p.starts_with("/api/files/") => Method::GET,
        "/api" | "/ws" => return Err(missing()),
        p if p.starts_with("/api/") => return Err(missing()),
        _ => return serve_static(app.root.as_deref(), path, method).await,
    };
    if expected != *method {
        return Err(Fault::new("METHOD", "请求方法不被接受。"));
    }
    if !matches!(path, "/api/health" | "/api/login" | "/api/logout") {
        app.gate.lock().unwrap().identify(headers)?;
    }
    let params = query(
        raw,
        match path {
            "/api/history" => &["sessionId", "before"],
            "/api/sessions" => &["before"],
            "/api/files" => &["sessionId"],
            _ => &[],
        },
    )?;
    let session = || {
        params
            .get("sessionId")
            .map(String::as_str)
            .ok_or_else(invalid)
    };
    let data = match path {
        "/api/health" => return Ok(Json(json!({"ok":true})).into_response()),
        "/api/login" => {
            let input = json_body(headers, body, false).await?;
            if input.as_object().is_none_or(|map| map.len() != 1) {
                return Err(invalid());
            }
            let mut gate = app.gate.lock().unwrap();
            match gate.login(input["token"].as_str().ok_or_else(invalid)?) {
                Ok((value, expires)) => {
                    return Ok(cookie(
                        ok(StatusCode::OK, json!({"expiresAt":expires})),
                        value,
                    ));
                }
                Err(err) if err.code == "RATE_LIMIT" => {
                    let mut response = failure(err);
                    response
                        .headers_mut()
                        .insert(header::RETRY_AFTER, HeaderValue::from(gate.retry_after()));
                    return Ok(response);
                }
                Err(err) => return Err(err),
            }
        }
        "/api/logout" => {
            if json_body(headers, body, false).await? != json!({}) {
                return Err(invalid());
            }
            return Ok(cookie(
                ok(StatusCode::OK, Value::Null),
                app.gate.lock().unwrap().logout(headers)?,
            ));
        }
        "/api/state" => app.host.state().await?,
        "/api/sessions" => app.host.sessions(params.get("before").cloned()).await?,
        "/api/history" => {
            app.host
                .history(session()?, params.get("before").ok_or_else(invalid)?)
                .await?
        }
        "/api/settings" => {
            app.host
                .settings(json_body(headers, body, true).await?)
                .await?
        }
        "/api/command" => {
            let cmd = json_body(headers, body, false).await?;
            let prompt = cmd["type"] == "prompt";
            let result = app.host.command(cmd).await?;
            if prompt && result["replayed"] == false {
                return Ok(ok(StatusCode::ACCEPTED, result));
            }
            result
        }
        "/api/files" => {
            let session = session()?;
            if !single(headers, "content-type")
                .and_then(|s| s.split(';').next())
                .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/octet-stream"))
            {
                return Err(unsupported());
            }
            check_length(headers, UPLOAD_LIMIT)?;
            let name = filename(headers)?;
            drop(app.host.file_guard(session).await?);
            let reader = StreamReader::new(body.into_data_stream().map_err(std::io::Error::other));
            let file = app
                .disk
                .receive(session, &name, reader, app.closing.child_token())
                .await?;
            drop(app.host.file_guard(session).await?);
            return Ok(ok(StatusCode::CREATED, file));
        }
        _ => {
            let Some((session, id)) = path.trim_start_matches("/api/files/").split_once('/') else {
                return Err(missing());
            };
            let session = percent_decode_str(session)
                .decode_utf8()
                .map_err(|_| invalid())?;
            let id = percent_decode_str(id)
                .decode_utf8()
                .map_err(|_| invalid())?;
            if !valid_id(&session) || !valid_id(&id) {
                return Err(invalid());
            }
            let file = app.host.download_ref(&session, &id).await?;
            let stream = app.disk.download(&session, &file)?;
            let name = file["name"].as_str().ok_or_else(invalid)?;
            let ascii: String = name
                .chars()
                .map(|c| {
                    if c.is_ascii_graphic() && !matches!(c, '"' | '\\' | ';') {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            let encoded = utf8_percent_encode(name, RFC3986);
            let disposition =
                format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{encoded}");
            let size = file["size"].as_u64().ok_or_else(invalid)?;
            return Response::builder()
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .header(header::CONTENT_DISPOSITION, disposition)
                .header(header::CONTENT_LENGTH, size)
                .body(Body::from_stream(ReaderStream::with_capacity(
                    stream.take(size),
                    size.clamp(4096, 65536) as usize,
                )))
                .map_err(|_| invalid());
        }
    };
    Ok(ok(StatusCode::OK, data))
}

async fn serve_static(root: Option<&Path>, path: &str, method: &Method) -> Result<Response> {
    let root = root.ok_or_else(missing)?;
    if !matches!(*method, Method::GET | Method::HEAD) {
        return Err(missing());
    }
    let path = percent_decode_str(path)
        .decode_utf8()
        .map_err(|_| missing())?;
    let path = match path.trim_matches('/') {
        "" | "workspace" | "settings" => "index.html",
        p => p,
    };
    if path.split('/').any(|p| !valid_filename(p) || p.trim() != p) {
        return Err(missing());
    }
    let real = fs::canonicalize(root).await.map_err(|_| missing())?;
    let file = fs::canonicalize(real.join(path))
        .await
        .map_err(|_| missing())?;
    if !file.starts_with(real) || !file.is_file() {
        return Err(missing());
    }
    let mime = match file
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "jpeg" | "jpg" => "image/jpeg",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    };
    let file = File::open(file).await.map_err(|_| missing())?;
    let size = file.metadata().await.map_err(|_| missing())?.len();
    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from_stream(ReaderStream::with_capacity(
            file,
            size.clamp(4096, 65536) as usize,
        ))
    };
    Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, size)
        .header(
            header::CACHE_CONTROL,
            if mime.starts_with("text/html") {
                "no-cache"
            } else {
                "public, max-age=3600"
            },
        )
        .body(body)
        .map_err(|_| missing())
}

async fn websocket(app: Arc<App>, ticket: Ticket, mut ws: WebSocket) {
    let (ready, mut feed) = app.host.subscribe();
    if ws
        .send(Message::Text(ready.to_string().into()))
        .await
        .is_err()
    {
        return;
    }
    let period = Duration::from_secs(30);
    let mut heartbeat = interval_at(Instant::now() + period, period);
    let mut alive = true;
    let code = loop {
        let outbound = tokio::select! {
            biased;
            _=ticket.revoked.cancelled()=>break 4401,
            _=sleep_until(ticket.expires)=>break 4401,
            _=app.closing.cancelled()=>break 1001,
            _=heartbeat.tick()=>{
                if !alive{return}
                alive=false;
                Message::Ping(Default::default())
            }
            item=ws.recv()=>match item{
                Some(Ok(Message::Pong(_)))=>{alive=true;continue}
                Some(Ok(Message::Ping(_)))=>continue,
                Some(Ok(Message::Text(_)|Message::Binary(_)))=>break 1008,
                _=>return
            },
            event=feed.recv()=>match event{
                Ok(frame)=>Message::Text(frame.try_into().expect("service frames are JSON")),
                Err(_)=>break 1013
            }
        };
        if !matches!(
            timeout(Duration::from_secs(5), ws.send(outbound)).await,
            Ok(Ok(()))
        ) {
            return;
        }
    };
    let _ = timeout(
        Duration::from_secs(1),
        ws.send(Message::Close(Some(CloseFrame {
            code,
            reason: "".into(),
        }))),
    )
    .await;
}
