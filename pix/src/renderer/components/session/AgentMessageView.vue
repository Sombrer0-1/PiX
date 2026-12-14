<script setup lang="ts">
/**
 * Agent message block. Primitive props keep unchanged content from re-parsing.
 * HTML is sanitized here, before v-html. Code copy is handled in this component.
 */
import { computed, onUnmounted, ref } from "vue";
import { codeCheckIcon, codeCopyIcon, renderMarkdown, sanitizeViewHtml } from "@/utils/markdown";

const props = defineProps<{
  content: string;
  isStreaming: boolean;
}>();

const html = computed(() => sanitizeViewHtml(renderMarkdown(props.content)));
const articleBody = ref<HTMLElement | null>(null);
const copyLabel = ref("复制正文");
let feedbackTimer: number | undefined;
onUnmounted(() => window.clearTimeout(feedbackTimer));

function isSafeLink(href: string): boolean {
  return /^https?:\/\//i.test(href);
}

async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 剪贴板权限失败时改用选区复制。
  }
  const textarea = document.createElement("textarea");
  try {
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

async function copyAnswer(): Promise<void> {
  if (!props.content) return;
  const copied = await writeClipboardText(articleBody.value?.innerText.trim() || props.content);
  copyLabel.value = copied ? "已复制" : "复制失败，请手动选择正文";
  window.clearTimeout(feedbackTimer);
  feedbackTimer = window.setTimeout(() => { copyLabel.value = "复制正文"; }, 2000);
}

async function onActivate(event: MouseEvent): Promise<void> {
  const target = event.target;
  if (!target || typeof (target as Element).closest !== "function") return;
  const element = target as Element;

  const copyButton = element.closest("button.code-copy-btn, button[data-copy-code='true']");
  if (copyButton) {
    event.preventDefault();
    event.stopPropagation();
    const next = copyButton.nextElementSibling;
    const code = copyButton.closest(".code-block")?.querySelector("code")
      ?? (next && next.tagName.toUpperCase() === "PRE" ? next.querySelector("code") : null);
    const text = code?.textContent ?? "";
    if (!text) return;
    const copied = await writeClipboardText(text);
    if (!copied || !copyButton.isConnected) return;
    copyButton.classList.add("copied");
    copyButton.setAttribute("title", "已复制");
    copyButton.setAttribute("aria-label", "已复制");
    copyButton.innerHTML = codeCheckIcon;
    window.setTimeout(() => {
      if (!copyButton.isConnected) return;
      copyButton.classList.remove("copied");
      copyButton.setAttribute("title", "复制代码");
      copyButton.setAttribute("aria-label", "复制代码");
      copyButton.innerHTML = codeCopyIcon;
    }, 1200);
    return;
  }

  const link = element.closest("a");
  if (!link) return;
  event.stopPropagation();
  const href = link.getAttribute("href") ?? "";
  if (!isSafeLink(href)) event.preventDefault();
}
</script>

<template>
  <div class="agent-block" @click="onActivate">
    <div
      ref="articleBody"
      class="agent-content markdown-body"
      :class="{ streaming: isStreaming }"
      v-html="html"
    ></div>
    <button
      v-if="content"
      class="copy-answer"
      type="button"
      aria-live="polite"
      @click.stop="copyAnswer"
    >
      <i class="mdi" :class="copyLabel === '已复制' ? 'mdi-check' : 'mdi-content-copy'" aria-hidden="true"></i>
      {{ copyLabel }}
    </button>
  </div>
</template>

<style scoped>
.agent-block {
  min-width: 0;
  animation: block-in 0.18s ease-out;
}

.copy-answer {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 44px;
  min-height: 44px;
  margin: 5px 0 0 -9px;
  padding: 0 9px;
  border-radius: var(--pix-radius-md);
  color: var(--pix-text-muted);
  font-size: var(--pix-text-md);
}
.copy-answer .mdi { font-size: 17px; }
.copy-answer:hover { color: var(--pix-accent); background: var(--pix-accent-light); }

.agent-content {
  font-size: var(--pix-text-lg);
  line-height: 1.85;
  overflow-wrap: anywhere;
  color: var(--pix-text-body);
  max-width: 100%;
}

.agent-content :deep(p) { margin-bottom: var(--pix-space-sm); }
.agent-content :deep(p:last-child) { margin-bottom: 0; }
.agent-content :deep(ul), .agent-content :deep(ol) { margin: var(--pix-space-sm) 0; padding-left: var(--pix-space-xl); }
.agent-content :deep(li) { margin-bottom: var(--pix-space-xs); }
.agent-content :deep(h1), .agent-content :deep(h2), .agent-content :deep(h3), .agent-content :deep(h4) { margin: var(--pix-space-lg) 0 var(--pix-space-sm); font-weight: var(--pix-weight-semibold); line-height: var(--pix-leading-tight); }
.agent-content :deep(h1) { font-size: var(--pix-text-xl); }
.agent-content :deep(h2) { font-size: 20px; }
.agent-content :deep(h3), .agent-content :deep(h4) { font-size: var(--pix-text-lg); }
.agent-content :deep(:first-child) { margin-top: 0; }
.agent-content :deep(blockquote) { border-left: 3px solid var(--pix-border); padding-left: var(--pix-space-md); color: var(--pix-text-secondary); margin: var(--pix-space-md) 0; }
.agent-content :deep(table) {
  border-collapse: collapse;
  margin: var(--pix-space-md) 0;
  font-size: 16px;
  width: 100%;
  display: block;
  max-width: 100%;
  overflow-x: auto;
}
.agent-content :deep(img) { max-width: 100%; height: auto; }
.agent-content :deep(pre) { max-width: 100%; overflow-x: auto; }
.agent-content :deep(th), .agent-content :deep(td) { border: 1px solid var(--pix-border-light); padding: var(--pix-space-xs) var(--pix-space-md); text-align: left; }
.agent-content :deep(th) { background: var(--pix-bg-code); font-weight: var(--pix-weight-semibold); }
.agent-content :deep(hr) { border: none; border-top: 1px solid var(--pix-border-light); margin: var(--pix-space-lg) 0; }
.agent-content :deep(strong) { font-weight: var(--pix-weight-semibold); }
.agent-content :deep(a) { color: var(--pix-accent); }
.agent-content :deep(code) {
  font-size: 0.94em;
}
.agent-content :deep(.code-block) {
  position: relative;
  margin: var(--pix-space-md) 0;
}
.agent-content :deep(.code-block pre) {
  margin: 0;
  padding: var(--pix-space-lg);
  padding-top: 56px;
  background: var(--pix-bg-code);
  border-color: var(--pix-border-light);
  color: var(--pix-text-body);
  font-size: var(--pix-text-md);
  line-height: 1.65;
}
.agent-content :deep(.code-block code) {
  font-size: inherit;
  color: inherit;
}
.agent-content :deep(.code-copy-btn) {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  width: 44px;
  height: 44px;
  border-radius: var(--pix-radius-md);
  background: #ffffff;
  border: 1px solid var(--pix-border);
  color: var(--pix-text-secondary);
  box-shadow: var(--pix-shadow-xs);
}
.agent-content :deep(.code-copy-btn:hover) {
  color: var(--pix-text-primary);
  background: var(--pix-accent-light);
}
.agent-content :deep(.code-copy-btn.copied) {
  color: var(--pix-success);
  border-color: #bbf7d0;
}

.agent-content.streaming :deep(p:last-child::after) {
  content: '';
  display: inline-block;
  width: 6px;
  height: 14px;
  background: var(--pix-accent);
  margin-left: 2px;
  vertical-align: text-bottom;
  animation: cursor-blink 1s step-end infinite;
}

@keyframes cursor-blink {
  50% { opacity: 0; }
}

@keyframes block-in {
  from {
    opacity: 0;
    transform: translateY(4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
</style>
