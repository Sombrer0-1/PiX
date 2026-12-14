//! The raw transcript stays available for history and for reversible ACP operations.
//! Ranges may contain only whole, completed user turns. Message indices are stable.
use agent_api::{Fault, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

use crate::session::invalid_record;

#[derive(Clone, Serialize, Deserialize)]
struct Block {
    id: String,
    from: usize,
    to: usize,
    summary: String,
}

#[derive(Default)]
pub(crate) struct Context {
    pub messages: Vec<Arc<Value>>,
    blocks: Vec<Block>,
}

impl Context {
    pub fn load(&mut self, v: &Value) -> Result<()> {
        let blocks: Vec<Block> = serde_json::from_value(v.clone()).map_err(|_| invalid_record())?;
        let mut last = 0;
        for b in &blocks {
            if b.from < last || b.from >= b.to || b.to > self.messages.len() {
                return Err(invalid_record());
            }
            last = b.to;
        }
        self.blocks = blocks;
        Ok(())
    }

    pub fn repair(&mut self) {
        let Some(last) = self.messages.iter().rposition(|m| m["role"] == "assistant") else {
            return;
        };
        if let Some(calls) = self.messages[last]["calls"].as_array()
            && calls.iter().any(|call| {
                !self.messages[last + 1..]
                    .iter()
                    .any(|m| m["role"] == "tool" && m["id"] == call["id"])
            })
        {
            self.messages.truncate(last);
            self.messages.push(Arc::new(json!({"role":"user","content":"上一轮有未写回的工具调用。继续前先核对文件，不要假定操作成功。"})));
        }
    }

    pub fn visible(&self) -> Vec<Arc<Value>> {
        let mut out = vec![];
        let mut last = 0;
        for block in &self.blocks {
            out.extend_from_slice(&self.messages[last..block.from]);
            out.push(Arc::new(
                json!({"role":"user","content":format!("[之前的对话摘要] {}",block.summary)}),
            ));
            last = block.to;
        }
        out.extend_from_slice(&self.messages[last..]);
        out
    }

    fn starts(&self) -> Vec<usize> {
        self.messages
            .iter()
            .enumerate()
            .filter(|(_, m)| m["role"] == "user")
            .map(|(i, _)| i)
            .collect()
    }

    pub fn auto_range(&self, window: u64) -> Option<(usize, String)> {
        let turns = self.starts();
        if turns.len() < 2 {
            return None;
        }
        let to = turns[turns.len() - 1];
        if self
            .blocks
            .first()
            .is_some_and(|b| b.from == 0 && b.to >= to)
        {
            return None;
        }
        let visible = self.visible();
        let n = visible
            .iter()
            .map(|m| m["content"].as_str().map_or(0, str::len) as u64 + 32)
            .sum::<u64>();
        if n < window.saturating_mul(2) {
            return None;
        }
        let prior_count = visible.len().saturating_sub(self.messages.len() - to);
        let mut input = String::new();
        for msg in visible.into_iter().take(prior_count) {
            input.push_str(
                &json!({"role":msg["role"],"content":msg["content"],"name":msg["name"]})
                    .to_string(),
            );
            input.push('\n');
        }
        let max = (window as usize).saturating_mul(2).min(512 * 1024);
        if input.len() > max {
            input.drain(..input.ceil_char_boundary(input.len() - max));
        }
        Some((to, input))
    }

    pub fn auto_block(&self, to: usize, summary: &str) -> Value {
        json!([Block {
            id: Uuid::new_v4().to_string(),
            from: 0,
            to,
            summary: summary.to_string()
        }])
    }

    pub fn action(&self, name: &str, args: &Value) -> Result<(String, Option<Value>)> {
        let bad = || Fault::new("INVALID", "请先用 acp_status 查询可用范围。");
        let starts = self.starts();
        let mut next = self.blocks.clone();
        let answer = match name {
            "acp_status" => {
                let ranges:Vec<_>=starts.windows(2).map(|pair|json!({"startId":(pair[0]+1).to_string(),"endId":pair[1].to_string(),"preview":self.messages[pair[0]]["content"].as_str().unwrap_or_default().chars().take(80).collect::<String>()})).collect();
                return Ok((json!({"ranges":ranges,"blocks":next}).to_string(), None));
            }
            "search_context" => {
                let query = args["query"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(bad)?;
                let mut out = String::new();
                for (i, m) in self.messages.iter().enumerate() {
                    let text = m["content"].as_str().unwrap_or_default();
                    if let Some(pos) = text.find(query) {
                        let start = text.ceil_char_boundary(pos.saturating_sub(160));
                        let end = text.floor_char_boundary((pos + 800).min(text.len()));
                        out.push_str(&format!("{}: {}\n", i + 1, &text[start..end]));
                        if out.len() >= 16384 {
                            break;
                        }
                    }
                }
                return Ok((out, None));
            }
            "decompress" => {
                let p = next
                    .iter()
                    .position(|b| b.id == args["blockId"])
                    .ok_or_else(bad)?;
                next.remove(p);
                "已恢复原始上下文".into()
            }
            "compress" => {
                let ranges = args["content"]
                    .as_array()
                    .filter(|v| !v.is_empty())
                    .ok_or_else(bad)?;
                for item in ranges {
                    let from = item["startId"]
                        .as_str()
                        .and_then(|s| s.parse::<usize>().ok())
                        .and_then(|n| n.checked_sub(1))
                        .ok_or_else(bad)?;
                    let to = item["endId"]
                        .as_str()
                        .and_then(|s| s.parse().ok())
                        .ok_or_else(bad)?;
                    if from >= to
                        || !starts.contains(&from)
                        || !starts.contains(&to)
                        || next.iter().any(|b| b.from < to && from < b.to)
                    {
                        return Err(bad());
                    }
                    let summary = item["summary"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .ok_or_else(bad)?;
                    next.push(Block {
                        id: Uuid::new_v4().to_string(),
                        from,
                        to,
                        summary: summary.into(),
                    });
                }
                next.sort_by_key(|b| b.from);
                "已压缩指定的旧轮次".into()
            }
            _ => return Err(bad()),
        };
        Ok((answer, Some(json!(next))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn active_compression_keeps_complete_turns_and_can_restore_the_original() {
        let mut context = Context {
            messages: vec![
                Arc::new(json!({"role":"user","content":"原文"})),
                Arc::new(json!({"role":"assistant","calls":[{"id":"one"}]})),
                Arc::new(json!({"role":"tool","id":"one","content":"材料"})),
                Arc::new(json!({"role":"assistant","content":"完成"})),
                Arc::new(json!({"role":"user","content":"续写"})),
            ],
            ..Default::default()
        };
        let args = json!({"content":[{"startId":"1","endId":"4","summary":"摘要"}]});
        let (_, blocks) = context.action("compress", &args).unwrap();
        let blocks = blocks.unwrap();
        context.load(&blocks).unwrap();
        assert!(context.action("compress", &args).is_err());
        assert_eq!(context.visible().len(), 2);
        assert!(
            context
                .action("search_context", &json!({"query":"材料"}))
                .unwrap()
                .0
                .contains("材料")
        );
        let (_, next) = context
            .action("decompress", &json!({"blockId":blocks[0]["id"]}))
            .unwrap();
        context.load(&next.unwrap()).unwrap();
        assert_eq!(context.messages, context.visible());
        context
            .messages
            .push(Arc::new(json!({"role":"assistant","calls":[{"id":"two"}]})));
        context.repair();
        assert_eq!(context.visible().last().unwrap()["role"], "user");
        assert_eq!(context.visible().len(), 6);
    }
}
