<script setup lang="ts">
/**
 * Root App Component (web)
 */
import { onMounted } from "vue";
import { useSettingsStore } from "./stores/settings-store";
import { useTheme } from "./composables/useTheme";

const settingsStore = useSettingsStore();
const { initTheme } = useTheme();

onMounted(async () => {
  try {
    await settingsStore.load();
  } catch (err) {
    console.warn("[App] settings load failed:", err);
  }
  initTheme();
});
</script>

<template>
  <v-app>
    <router-view />
  </v-app>
</template>
