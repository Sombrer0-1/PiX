<script setup lang="ts">
/**
 * SessionTreeView - Visualize session branch tree
 */
import { ref, onMounted } from "vue";
import SessionTreeItem from "./SessionTreeItem.vue";
import { useWorkspaceRpc } from "../../composables/useWorkspaceRpc";
import type { TreeEntry } from "@/types/rpc";

const rpc = useWorkspaceRpc();
const tree = ref<TreeEntry[]>([]);
const loading = ref(true);
const expandedNodes = ref<Set<string>>(new Set());

async function loadTree(): Promise<void> {
  loading.value = true;
  tree.value = [];
  expandedNodes.value = new Set();
  try {
    const result = await rpc.getTree();
    if (result) {
      tree.value = result;
      const allIds = new Set<string>();
      function collect(node: TreeEntry) {
        allIds.add(node.id);
        node.children?.forEach(collect);
      }
      result.forEach(collect);
      expandedNodes.value = allIds;
    }
  } catch (err) {
    console.error("[SessionTreeView] Failed to load tree:", err);
  } finally {
    loading.value = false;
  }
}

onMounted(() => void loadTree());

function toggleNode(id: string): void {
  const next = new Set(expandedNodes.value);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  expandedNodes.value = next;
}

async function navigateTo(targetId: string): Promise<void> {
  try {
    await rpc.navigateTree(targetId);
    alert("已切换到所选分支节点，会话视图将重新加载。");
  } catch (err) {
    console.error("[SessionTreeView] Navigation failed:", err);
  }
}
</script>

<template>
  <div class="tree-view">
    <div v-if="loading" class="tree-loading">正在加载分支树...</div>
    <div v-else-if="tree.length === 0" class="tree-empty">暂无会话分支树。</div>
    <div v-else class="tree-content">
      <template v-for="root in tree" :key="root.id">
        <SessionTreeItem
          :node="root"
          :expanded="expandedNodes"
          :depth="0"
          @toggle="toggleNode"
          @navigate="navigateTo"
        />
      </template>
    </div>
  </div>
</template>

<style scoped>
.tree-view {
  height: 100%;
  overflow-y: auto;
  max-width: var(--pix-content-max-width);
  margin: 0 auto;
}

.tree-loading,
.tree-empty {
  padding: var(--pix-space-xl);
  text-align: center;
  color: var(--pix-text-muted);
  font-size: var(--pix-text-sm);
}


.tree-content {
  padding: var(--pix-space-md);
  background: rgba(255, 255, 255, 0.94);
  border: 1px solid var(--pix-border-light);
  border-radius: var(--pix-radius-xl);
  box-shadow: var(--pix-shadow-xs);
}

</style>
