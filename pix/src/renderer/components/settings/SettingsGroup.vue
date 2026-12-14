<script setup lang="ts">
defineProps<{ title: string }>();
</script>

<template>
  <section class="settings-group" :aria-label="title">
    <h2>{{ title }}</h2>
    <div class="settings-card"><slot /></div>
  </section>
</template>

<style scoped>
.settings-group {
  margin-bottom: 30px;
}
h2 {
  font-size: 17px;
  font-weight: 600;
  margin-bottom: 10px;
}
.settings-card {
  background: white;
  border: 1px solid var(--pix-border-light);
  border-radius: 16px;
  padding: 0 22px;
  box-shadow: 0 3px 12px #34463504;
}
@media (max-width: 760px) {
  .settings-card {
    padding: 0 14px;
  }
}
</style>
