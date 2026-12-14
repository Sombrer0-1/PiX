<script setup lang="ts">
import { computed } from "vue";
import { useWebStore } from "../../stores/web-store";
import { thinkingLevelLabel } from "../../utils/thinking-labels";
import type { FileRef } from "@shared/web-api";

defineEmits<{ close: []; model: []; thinking: [] }>();
const web = useWebStore();
const session = computed(() => web.state?.session);
const usage = computed(() => web.state?.usage);
const context = computed(() => usage.value?.contextUsage);
const percent = computed(() => context.value?.percent);
const files = computed(() => {
  const refs = new Map<string, FileRef>();
  for (const run of web.state?.runs ?? []) {
    for (const file of [...run.inputs, ...run.results]) refs.set(file.id, file);
  }
  return [...refs.values()].reverse();
});
const metrics = computed(() => [
  ["输入", usage.value?.tokens.input],
  ["输出", usage.value?.tokens.output],
  ["缓存读取", usage.value?.tokens.cacheRead],
  ["缓存写入", usage.value?.tokens.cacheWrite],
] as const);
const number = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
function format(value?: number | null): string {
  return value == null ? "—" : number.format(value);
}
</script>

<template>
  <div class="context-panel">
    <header>
      <h2>上下文</h2>
      <button type="button" title="收起上下文" aria-label="收起上下文" @click="$emit('close')"><i class="mdi mdi-dock-right"></i></button>
    </header>
    <div class="cards">
      <section>
        <h3>Token 用量 <span v-if="session?.acp?.enabled" class="badge">ACP</span></h3>
        <div class="usage-line">
          <strong>{{ percent == null ? "—" : percent.toFixed(1) + "%" }}</strong>
          <span>{{ format(context?.tokens) }} / {{ format(context?.contextWindow) }}</span>
        </div>
        <div class="track" role="progressbar" aria-label="上下文占用" :aria-valuenow="percent ?? undefined" aria-valuemin="0" aria-valuemax="100">
          <span :class="{ warning: (percent ?? 0) >= 70, full: (percent ?? 0) >= 90 }"
            :style="{width: Math.max(0, Math.min(100, percent ?? 0)) + '%'}"></span>
        </div>
        <dl>
          <div v-for="[label, value] in metrics" :key="label"><dt>{{ label }}</dt><dd :title="value?.toLocaleString()">{{ format(value) }}</dd></div>
        </dl>
        <div class="summary">
          <span>总计 <b>{{ format(usage?.tokens.total) }}</b></span>
          <span title="根据模型目录中的价格估算">费用 <b class="cost">{{ usage ? (usage.cost > 0 && usage.cost < .01 ? '<$0.01' : '$' + usage.cost.toFixed(2)) : '—' }}</b></span>
        </div>
      </section>
      <section>
        <h3>当前会话</h3>
        <button type="button" class="row" :disabled="web.busy || web.changing" @click="$emit('model')">
          <span>模型</span><b :title="session?.model?.id">{{ session?.model?.id || "选择模型" }}</b><i class="mdi mdi-chevron-right"></i>
        </button>
        <div class="row"><span>提供商</span><b :title="session?.model?.provider">{{ session?.model?.provider || '—' }}</b></div>
        <button type="button" class="row" :disabled="!session?.model || web.busy || web.changing" @click="$emit('thinking')">
          <span>思考深度</span><b>{{ thinkingLevelLabel(session?.thinkingLevel ?? "off") }}</b><i class="mdi mdi-chevron-right"></i>
        </button>
        <div class="row"><span>Office 工具</span><b>{{ web.state?.office === "ready" ? "可用" : "未安装" }}</b></div>
      </section>
      <section class="files">
        <h3>会话文件 <span class="count">{{ files.length }}</span></h3>
        <template v-if="files.length">
          <button v-for="file in files" :key="file.id" type="button" class="file" :aria-label="'下载 ' + file.name" @click="web.download(file)">
            <i class="mdi" :class="file.kind === 'image' ? 'mdi-image-outline' : 'mdi-file-document-outline'"></i>
            <span><b :title="file.name">{{ file.name }}</b><small>{{ file.source === "result" ? "生成" : "上传" }} · {{ format(file.size) }}B</small></span>
            <i class="mdi mdi-download-outline"></i>
          </button>
        </template>
        <p v-else>暂无附件或生成的文件</p>
        <button v-if="web.state?.before" class="earlier" type="button" @click="web.loadEarlier()">加载更早的会话内容</button>
      </section>
    </div>
  </div>
</template>

<style scoped>
.context-panel { height: 100%; display: flex; flex-direction: column; background: var(--pix-bg-right); font-size: 13px; }
header, h3, .usage-line, .summary, dl div, .row, .file { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
header { height: var(--pix-topbar-height); flex: none; padding-inline: 18px 12px; border-bottom: 1px solid var(--pix-border-light); }
h2 { font-size: 14px; font-weight: 600; }
header button { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 7px; color: var(--pix-text-secondary); }
header button:hover, button.row:hover, .file:hover { color: var(--pix-accent); background: var(--pix-bg-hover); }
header .mdi { font-size: 18px; }
.cards { padding: 16px 14px; overflow-y: auto; }
section { padding: 14px 16px; margin-bottom: 12px; background: white; border-radius: 11px; border: 1px solid var(--pix-border); }
h3 { font-size: 14px; font-weight: 600; margin-bottom: 11px; }
.badge, .count { font-size: 12px; color: var(--pix-accent); background: var(--pix-accent-light); padding: 0 7px; border-radius: 5px; }
.usage-line { align-items: baseline; color: var(--pix-text-muted); font-variant-numeric: tabular-nums; }
.usage-line strong { color: var(--pix-text-primary); font-size: 23px; font-weight: 600; }
.track { height: 5px; margin: 7px 0 16px; overflow: hidden; background: #eceef5; border-radius: 8px; }
.track span { display: block; height: 100%; background: var(--pix-accent); }
.track .warning { background: var(--pix-warning); }
.track .full { background: var(--pix-error); }
dl { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: 8px 20px; }
dt, .summary, .row span, small, p { color: var(--pix-text-muted); }
dd, b { font-weight: 550; color: var(--pix-text-primary); }
.summary { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--pix-border-light); }
.cost, .earlier, .file > i:first-child { color: var(--pix-accent); }
.row, .file { width: calc(100% + 12px); margin-inline: -6px; padding: 6px; font-size: 13px; border-radius: 7px; }
.row span { flex: none; }
.row b { margin-left: auto; }
.row b, .file b { min-width: 0; text-overflow: ellipsis; white-space: nowrap; overflow: hidden; }
.row .mdi { font-size: 15px; margin-left: -6px; }
.file { text-align: left; color: var(--pix-text-muted); }
.file span { display: grid; flex: 1; min-width: 0; }
.file .mdi { font-size: 19px; }
small { font-size: 12px; }
.earlier { font-size: 13px; padding-top: 9px; }
</style>
