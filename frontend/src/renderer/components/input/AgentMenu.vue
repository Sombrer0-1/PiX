<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";

const props = defineProps<{
  anchor: HTMLElement | null;
  label: string;
  width: number;
  below?: boolean;
}>();
const emit = defineEmits<{ close: [] }>();
const panel = ref<HTMLDialogElement | null>(null);

function position(): void {
  const element = panel.value;
  const anchor = props.anchor?.getBoundingClientRect();
  if (!anchor || !element) return;
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  const right = left + (viewport?.width ?? window.innerWidth);
  const bottom = top + (viewport?.height ?? window.innerHeight);
  const width = Math.min(props.width, right - left - 24);
  const x = props.below ? anchor.right - width : anchor.left;
  const space = props.below ? bottom - anchor.bottom : anchor.top - top;
  const floating = space < 280;
  element.style.width = width + "px";
  element.style.left = Math.max(left + 12, Math.min(x, right - width - 12)) + "px";
  element.style.maxHeight = (floating ? bottom - top : space) - 24 + "px";
  element.style.top = props.below && !floating ? anchor.bottom + 8 + "px" : "auto";
  element.style.bottom = props.below && !floating ? "auto"
    : window.innerHeight - (floating ? bottom - 12 : anchor.top - 8) + "px";
}

function handleKeys(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === "Escape") {
    event.preventDefault();
    emit("close");
    return;
  }
  const items = Array.from(panel.value?.querySelectorAll<HTMLButtonElement>("[data-option]:not(:disabled)") ?? []);
  if (!items.length) return;
  if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
    event.preventDefault();
    items[0].click();
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const index = items.findIndex((item) => item === document.activeElement);
  const next = event.key === "ArrowDown" ? (index + 1) % items.length : index <= 0 ? items.length - 1 : index - 1;
  items[next].focus();
}

onMounted(async () => {
  position();
  panel.value?.showModal();
  window.addEventListener("resize", position);
  window.visualViewport?.addEventListener("resize", position);
  window.visualViewport?.addEventListener("scroll", position);
  await nextTick();
  const target = panel.value?.querySelector<HTMLElement>("[autofocus]") ??
    panel.value?.querySelector<HTMLElement>("[aria-pressed=true]") ??
    panel.value?.querySelector<HTMLElement>("[data-option]");
  target?.focus({ preventScroll: true });
});

onBeforeUnmount(() => {
  window.removeEventListener("resize", position);
  window.visualViewport?.removeEventListener("resize", position);
  window.visualViewport?.removeEventListener("scroll", position);
  panel.value?.close();
  props.anchor?.focus({ preventScroll: true });
});
</script>

<template>
  <dialog ref="panel" :aria-label="label" @cancel.prevent="emit('close')" @click.self="emit('close')" @keydown.stop="handleKeys">
    <div class="panel-body">
      <header>
        <strong>{{ label }}</strong>
        <button type="button" aria-label="关闭" @click="emit('close')"><i class="mdi mdi-close"></i></button>
      </header>
      <slot />
    </div>
  </dialog>
</template>

<style scoped>
dialog {
  position: fixed;
  max-width: calc(100vw - 24px);
  margin: 0;
  padding: 0;
  border: 1px solid var(--pix-border);
  border-radius: 14px;
  color: var(--pix-text-primary);
  background: white;
  box-shadow: var(--pix-shadow-xl);
  overflow: hidden;
}
dialog::backdrop { background: transparent; }
.panel-body { display: flex; flex-direction: column; max-height: inherit; padding: 0 0 7px; overflow-y: auto; }
header { display: flex; align-items: center; justify-content: space-between; padding: 10px 11px 5px 16px; }
strong { font-size: 14px; font-weight: 600; }
header button { width: 30px; height: 30px; display: grid; place-items: center; color: var(--pix-text-muted); border-radius: 7px; }
header button:hover { background: var(--pix-bg-hover); }
header button .mdi { font-size: 18px; }
@media (max-width: 600px) {
  dialog::backdrop { background: #151b2c38; }
}
</style>
