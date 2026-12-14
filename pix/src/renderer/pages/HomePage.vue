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
    <header class="pix-brand">
      <img src="../assets/pix-mark.svg" alt="" width="38" height="38" />
      <span>PiX <small>Lite</small></span>
    </header>
    <div class="home-main">
      <div class="welcome">
        <img class="desk" src="../assets/writing-desk.svg" alt="" />
        <h1>欢迎来到写作助手</h1>
        <p>写文章、整理材料，或是润色手头的文稿。</p>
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
        <p class="privacy">上传的材料和读取的文件内容可能会发送给所选模型。</p>
      </form>
    </div>
  </main>
</template>

<style scoped>
.home-page {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: radial-gradient(ellipse at 50% 42%, #fffefa, transparent 66%), #f5f6ef;
  overflow: auto;
  padding: clamp(18px, 4vw, 44px);
}
.home-main {
  width: min(100%, 410px);
  padding: 24px 0 max(36px, 8vh);
  margin: auto;
}
.welcome { text-align: center; }
.desk { display: block; width: min(75%, 268px); margin: auto; }
h1 {
  margin: 22px 0 10px;
  font: 700 clamp(28px, 6vw, 36px)/1.35 var(--pix-font-book);
  color: #193d33;
  letter-spacing: .035em;
}
.welcome p { font-size: 16px; color: var(--pix-text-muted); }
form { margin-top: 34px; }
label { display: block; margin-bottom: 8px; font-size: 16px; font-weight: 600; }
.token-field {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 5px 4px 15px;
  color: var(--pix-text-muted);
  background: white;
  border: 1px solid #cdd8ce;
  border-radius: 14px;
}
.token-field:focus-within { border-color: #578976; box-shadow: 0 0 0 4px #22625210; }
input { flex: 1; min-width: 0; height: 44px; font-size: 17px; outline: none; }
.reveal { width: 44px; height: 44px; color: inherit; border-radius: 9px; }
.reveal:hover { background: #edf3ef; color: var(--pix-accent); }
[role="alert"] { margin-top: 10px; font-size: 16px; color: var(--pix-error); }
.login-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  margin-top: 18px;
  width: 100%;
  min-height: 52px;
  color: white;
  font-size: 18px;
  font-weight: 600;
  background: var(--pix-accent);
  border-radius: 14px;
  box-shadow: 0 3px 6px #234e3c14;
}
.login-btn:hover:not(:disabled) { background: var(--pix-accent-hover); }
.privacy { text-align: center; font-size: 14px; color: var(--pix-text-muted); margin: 22px auto 0; }
@media (max-height: 630px) {
  .desk { width: 160px; }
  form { margin-top: 20px; }
  .home-main { padding-block: 14px; }
}
</style>
