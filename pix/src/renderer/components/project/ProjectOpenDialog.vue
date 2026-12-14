<script setup lang="ts">
/**
 * ProjectOpenDialog (lite web)
 *
 * Ask for a server-side working directory path. Native folder pickers are
 * unavailable in the browser; the user types an absolute path the backend can see.
 */
import { ref, computed, watch } from "vue";
import type { ProjectLocationInput } from "@/types/session";

const props = defineProps<{
  modelValue: boolean;
  defaultCwd?: string;
  submitting?: boolean;
  error?: string | null;
}>();

const emit = defineEmits<{
  (event: "update:modelValue", value: boolean): void;
  (event: "open", value: ProjectLocationInput): void;
}>();

const pathValue = ref("");

const open = computed<boolean>({
  get: () => props.modelValue,
  set: (value) => emit("update:modelValue", value),
});

const canSubmit = computed(() => pathValue.value.trim().length > 0);

watch(
  () => props.modelValue,
  (visible) => {
    if (!visible) return;
    pathValue.value = props.defaultCwd?.trim() || "";
  },
);

function submit(): void {
  const physicalPath = pathValue.value.trim();
  if (!physicalPath) return;
  // resolve-project-location accepts physicalPath / logicalPath, not "path".
  emit("open", {
    environment: { kind: "windows" },
    physicalPath,
    logicalPath: physicalPath,
  });
}
</script>

<template>
  <v-dialog v-model="open" max-width="560" persistent>
    <v-card>
      <v-card-title class="text-h6">打开工作目录</v-card-title>
      <v-card-text>
        <p class="mb-3 text-medium-emphasis">
          输入服务器上的绝对路径。Agent 会在该目录中读写文件。
        </p>
        <v-text-field
          v-model="pathValue"
          label="工作目录路径"
          placeholder="/home/user/docs"
          hide-details="auto"
          :disabled="submitting"
          @keyup.enter="submit"
        />
        <v-alert v-if="error" type="error" variant="tonal" class="mt-3" density="compact">
          {{ error }}
        </v-alert>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" :disabled="submitting" @click="open = false">取消</v-btn>
        <v-btn color="primary" :disabled="!canSubmit || submitting" :loading="submitting" @click="submit">
          打开
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>
