<script setup lang="ts">
/**
 * Root App Component (web)
 * 全应用只有这一处订阅 Web 连接，卸载时只解除订阅。
 */
import { onMounted, onUnmounted, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useWebStore } from "./stores/web-store";
import { useAuthStore } from "./stores/auth-store";
import { useTheme } from "./composables/useTheme";

const store = useWebStore();
const auth = useAuthStore();
const route = useRoute();
const router = useRouter();
const { initTheme } = useTheme();

onMounted(() => {
  initTheme();
  void store.boot();
});

onUnmounted(() => {
  store.dispose();
});

watch(
  () => [store.connection, !!store.state, route.path] as const,
  () => {
    if (store.connection === "login") {
      auth.clearSensitive();
      if (route.path !== "/") void router.replace("/");
      return;
    }
    if (store.state && route.path === "/" && (store.connection === "online" || store.connection === "offline")) {
      void router.replace("/workspace");
    }
  },
);
</script>

<template>
  <v-app>
    <router-view v-if="route.path === '/' || store.state" />
    <div v-else class="connecting" role="status">
      <img src="./assets/pix-mark.svg" width="44" height="44" alt="PiX Lite" />
      {{ store.error || "正在打开对话…" }}
      <button v-if="store.error" type="button" @click="store.sync()">重新连接</button>
    </div>
  </v-app>
</template>
