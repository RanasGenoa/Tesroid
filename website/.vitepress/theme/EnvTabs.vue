<script setup lang="ts">
import { ref } from "vue";

interface TabItem {
  id: "linux" | "nas" | "windows";
  label: string;
}

const tabs: TabItem[] = [
  { id: "linux", label: "Linux" },
  { id: "nas", label: "NAS（Docker GUI）" },
  { id: "windows", label: "Windows" },
];

const active = ref<TabItem["id"]>("linux");
</script>

<template>
  <div class="env-tabs">
    <div class="env-tabs__bar" role="tablist" aria-label="サーバー環境の選択">
      <button
        v-for="tab in tabs"
        :key="tab.id"
        type="button"
        role="tab"
        class="env-tabs__btn"
        :class="{ 'is-active': active === tab.id }"
        :aria-selected="active === tab.id"
        @click="active = tab.id"
      >
        {{ tab.label }}
      </button>
    </div>
    <div class="env-tabs__panel" role="tabpanel">
      <div v-show="active === 'linux'">
        <slot name="linux" />
      </div>
      <div v-show="active === 'nas'">
        <slot name="nas" />
      </div>
      <div v-show="active === 'windows'">
        <slot name="windows" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.env-tabs {
  margin: 16px 0 24px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 10px;
  overflow: hidden;
  background: var(--vp-c-bg-soft);
}

.env-tabs__bar {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 8px 10px 0;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
}

.env-tabs__btn {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 14px;
  font-weight: 600;
  padding: 10px 16px;
  border-bottom: 2px solid transparent;
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease;
}

.env-tabs__btn:hover {
  color: var(--vp-c-text-1);
}

.env-tabs__btn.is-active {
  color: var(--vp-c-brand-1);
  border-bottom-color: var(--vp-c-brand-1);
}

.env-tabs__panel {
  padding: 16px 20px;
  background: var(--vp-c-bg);
}

.env-tabs__panel :deep(> div > :first-child) {
  margin-top: 0;
}

.env-tabs__panel :deep(> div > :last-child) {
  margin-bottom: 0;
}
</style>
