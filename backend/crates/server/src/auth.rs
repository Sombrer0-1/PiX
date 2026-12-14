//! Ephemeral same-origin tickets. Each ticket owns its WebSocket cancellation signal.
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use agent_api::{CancellationToken, Fault, Result};
use axum::http::{HeaderMap, Method};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use subtle::ConstantTimeEq;
use tokio::{sync::Semaphore, time::Instant};
use url::Url;

const COOKIE: &str = "pix_session";
const AGE: u64 = 604800;

#[derive(Clone)]
pub struct Ticket {
    pub revoked: CancellationToken,
    pub expires: Instant,
    pub sockets: Arc<Semaphore>,
    id: String,
}

pub struct Gate {
    expected: [u8; 32],
    origin: String,
    host: String,
    secure: bool,
    tickets: VecDeque<Ticket>,
    revoked: VecDeque<String>,
    failures: u8,
    locked_until: Instant,
}

fn token(encoded: &str) -> Option<[u8; 32]> {
    if encoded.len() != 43 {
        return None;
    }
    URL_SAFE_NO_PAD.decode(encoded).ok()?.try_into().ok()
}

fn unauthorized() -> Fault {
    Fault::new("UNAUTHENTICATED", "请先登录。")
}
fn origin_error() -> Fault {
    Fault::new("ORIGIN", "请求来源与入口不一致。")
}

pub fn single<'a>(headers: &'a HeaderMap, key: &str) -> Option<&'a str> {
    let mut values = headers.get_all(key).iter();
    let first = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(first)
}

fn ticket_id(headers: &HeaderMap) -> Result<&str> {
    let cookie = single(headers, "cookie").ok_or_else(unauthorized)?;
    let mut ids = cookie
        .split(';')
        .filter_map(|s| s.split_once('='))
        .filter_map(|(k, v)| (k.trim() == COOKIE).then_some(v.trim()));
    let id = ids
        .next()
        .filter(|v| v.len() == 43)
        .ok_or_else(unauthorized)?;
    if ids.next().is_some() {
        return Err(unauthorized());
    }
    Ok(id)
}

impl Gate {
    pub fn new(secret: &str, origin: &str) -> Result<Self> {
        let bad = || Fault::new("BAD_CONFIG", "访问口令或浏览器入口无效。");
        let expected = token(secret).ok_or_else(bad)?;
        let url = Url::parse(origin).map_err(|_| bad())?;
        if url.origin().ascii_serialization() != origin
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(bad());
        }
        let secure = match url.scheme() {
            "https" => true,
            "http" if matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")) => false,
            _ => return Err(bad()),
        };
        let host = origin.split_once("://").ok_or_else(bad)?.1.to_owned();
        Ok(Self {
            expected,
            host,
            origin: origin.to_owned(),
            secure,
            tickets: VecDeque::new(),
            revoked: VecDeque::new(),
            failures: 0,
            locked_until: Instant::now(),
        })
    }

    pub fn check(&self, headers: &HeaderMap, method: &Method, upgrade: bool) -> Result<()> {
        if single(headers, "host") != Some(&self.host) {
            return Err(origin_error());
        }
        if (headers.contains_key("origin")
            || upgrade
            || !matches!(*method, Method::GET | Method::HEAD))
            && single(headers, "origin") != Some(&self.origin)
        {
            return Err(origin_error());
        }
        Ok(())
    }

    fn retire(&mut self, index: usize) {
        if let Some(ticket) = self.tickets.remove(index) {
            ticket.revoked.cancel();
            self.revoked.push_back(ticket.id);
            if self.revoked.len() > 32 {
                self.revoked.pop_front();
            }
        }
    }

    fn expire(&mut self) {
        while self
            .tickets
            .front()
            .is_some_and(|t| t.expires <= Instant::now())
        {
            self.retire(0)
        }
    }

    pub fn identify(&mut self, headers: &HeaderMap) -> Result<Ticket> {
        self.expire();
        let id = ticket_id(headers)?;
        self.tickets
            .iter()
            .find(|t| t.id == id)
            .cloned()
            .ok_or_else(unauthorized)
    }

    fn cookie(&self, value: &str, age: u64) -> String {
        let secure = if self.secure { "; Secure" } else { "" };
        format!("{COOKIE}={value}; HttpOnly; SameSite=Strict; Path=/; Max-Age={age}{secure}")
    }

    pub fn logout(&mut self, headers: &HeaderMap) -> Result<String> {
        let id = ticket_id(headers)?;
        if let Some(index) = self.tickets.iter().position(|t| t.id == id) {
            self.retire(index);
        } else if !self.revoked.iter().any(|x| x == id) {
            return Err(unauthorized());
        }
        Ok(self.cookie("", 0))
    }

    pub fn retry_after(&self) -> u64 {
        self.locked_until
            .saturating_duration_since(Instant::now())
            .as_secs_f64()
            .ceil()
            .max(1.) as u64
    }

    pub fn login(&mut self, presented: &str) -> Result<(String, String)> {
        let rate = || Fault::new("RATE_LIMIT", "尝试次数过多，请稍后再试。").retry();
        let now = Instant::now();
        if self.locked_until > now {
            return Err(rate());
        }
        if !token(presented).is_some_and(|got| bool::from(self.expected.ct_eq(&got))) {
            self.failures += 1;
            if self.failures >= 5 {
                self.failures = 0;
                self.locked_until = now + Duration::from_secs(60);
                return Err(rate());
            }
            return Err(Fault::new("UNAUTHENTICATED", "访问口令不正确。"));
        }
        self.failures = 0;
        self.expire();
        while self.tickets.len() >= 4 {
            self.retire(0)
        }
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).map_err(|_| Fault::new("UNAVAILABLE", "无法创建登录票据。"))?;
        let id = URL_SAFE_NO_PAD.encode(bytes);
        let cookie = self.cookie(&id, AGE);
        self.tickets.push_back(Ticket {
            id,
            expires: now + Duration::from_secs(AGE),
            sockets: Arc::new(Semaphore::new(4)),
            revoked: CancellationToken::new(),
        });
        Ok((cookie, (Utc::now() + Duration::from_secs(AGE)).to_rfc3339()))
    }
}
