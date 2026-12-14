<script setup lang="ts">
import { computed, ref } from "vue";
import { useWebStore } from "../stores/web-store";

const store = useWebStore();
const token = ref("");
const busy = ref(false);
const reveal = ref(false);
const localError = ref("");
const visibleError = computed(() => localError.value || store.error || "");
const connecting = computed(() => busy.value || store.connection === "checking");

async function onSubmit(): Promise<void> {
  if (connecting.value) return;
  const value = token.value.trim();
  if (!value) {
    localError.value = "请输入访问口令";
    return;
  }
  token.value = "";
  reveal.value = false;
  localError.value = "";
  busy.value = true;
  try {
    await store.login(value);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <main class="home-page">
    <div class="home-main">
      <div class="welcome">
        <img src="../assets/pix-mark.svg" alt="" width="48" height="48" />
        <h1>PiX <span>Lite</span></h1>
        <p>登录 Agent 工作区</p>
      </div>
      <form @submit.prevent="onSubmit">
        <label for="pix-token">访问口令</label>
        <div class="token-field">
          <i class="mdi mdi-lock-outline" aria-hidden="true"></i>
          <input
            id="pix-token" v-model="token" :type="reveal ? 'text' : 'password'"
            placeholder="请粘贴或输入访问口令" name="token" autocomplete="off"
            :disabled="connecting" :aria-invalid="!!visibleError" aria-describedby="login-message"
            @input="localError = ''; store.error = null"
          />
          <button
            type="button" class="reveal" :aria-label="reveal ? '隐藏口令' : '显示口令'"
            :aria-pressed="reveal" @click="reveal = !reveal"
          ><i :class="['mdi', reveal ? 'mdi-eye-off' : 'mdi-eye']" aria-hidden="true"></i></button>
        </div>
        <p v-if="visibleError" id="login-message" role="alert">{{ visibleError }}</p>
        <button class="login-btn" type="submit" :disabled="connecting">
          {{ connecting ? "正在连接…" : "登录" }}<i class="mdi mdi-arrow-right" aria-hidden="true"></i>
        </button>
        <p class="privacy">Agent 可操作服务器文件。任务内容可能会发送给所选模型。</p>
      </form>
    </div>
  </main>
</template>

<style scoped>
.home-page {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: radial-gradient(ellipse at 50% 35%, #edeaff, transparent 64%), #f8f9fc;
  overflow: auto;
  padding: clamp(18px, 4vw, 44px);
}
.home-main {
  width: min(100%, 392px);
  padding: 36px 32px 26px;
  border: 1px solid var(--pix-border-light);
  border-radius: 18px;
  background: white;
  box-shadow: 0 16px 60px #342b8010;
  margin: auto;
}
.welcome { text-align: center; }
h1 { font-size: 28px; letter-spacing: -1px; margin: 6px 0 0; }
h1 span { color: var(--pix-accent); font-weight: 500; }
.welcome p { font-size: 14px; color: var(--pix-text-muted); }
form { margin-top: 34px; }
label { display: block; margin-bottom: 8px; font-size: 14px; font-weight: 600; }
.token-field {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 5px 4px 15px;
  color: var(--pix-text-muted);
  background: white;
  border: 1px solid var(--pix-border);
  border-radius: 10px;
}
.token-field:focus-within { border-color: var(--pix-accent); box-shadow: 0 0 0 4px var(--pix-accent-light); }
input { flex: 1; min-width: 0; height: 38px; font-size: 16px; outline: none; }
.reveal { width: 36px; height: 36px; color: inherit; border-radius: 9px; }
.reveal:hover { background: var(--pix-bg-hover); color: var(--pix-accent); }
[role="alert"] { margin-top: 10px; font-size: 14px; color: var(--pix-error); }
.login-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  margin-top: 18px;
  width: 100%;
  min-height: 44px;
  color: white;
  font-size: 15px;
  font-weight: 600;
  background: var(--pix-accent);
  border-radius: 10px;
  box-shadow: 0 3px 6px #234e3c14;
}
.login-btn:hover:not(:disabled) { background: var(--pix-accent-hover); }
.privacy { text-align: center; font-size: 12px; color: var(--pix-text-muted); margin: 22px auto 0; }
@media (max-height: 630px) {
  form { margin-top: 20px; }
  .home-main { padding-block: 14px; }
}
</style>
