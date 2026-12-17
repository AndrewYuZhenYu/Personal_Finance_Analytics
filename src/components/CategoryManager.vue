<script setup lang="ts">
import { computed, ref } from 'vue'
import { useLedgerStore } from '../stores/ledger'
const store = useLedgerStore()
const name = ref(''),
  kind = ref<'expense' | 'income'>('expense'),
  parent = ref(''),
  color = ref('#4779b9'),
  message = ref(''),
  mergeTarget = ref<Record<string, string>>({})
const parentOptions = computed(() =>
  store.ledger.categories.filter((c) => !c.archived && !c.parentId && c.kind === kind.value),
)
const saving = ref<Record<string, boolean>>({})
async function saveAction(id: string, action: () => Promise<unknown>, input?: HTMLInputElement) {
  if (saving.value[id]) return
  saving.value[id] = true
  try {
    await action()
    message.value = '类别已保存'
  } catch (error) {
    message.value = error instanceof Error ? error.message : '保存失败'
  } finally {
    saving.value[id] = false
    if (input) input.value = store.ledger.categories.find((c) => c.categoryId === id)?.name ?? ''
  }
}
async function add() {
  if (saving.value.add) return
  saving.value.add = true
  try {
    await store.addCategory(name.value, kind.value, parent.value || null, color.value)
    name.value = ''
    message.value = '类别已新增'
  } catch (e) {
    message.value = e instanceof Error ? e.message : '保存失败'
  } finally {
    saving.value.add = false
  }
}
async function merge(id: string) {
  const target = mergeTarget.value[id]
  if (!target || saving.value[id]) return
  if (!confirm('将该类别的历史交易迁移至目标类别并归档原类别？')) return
  saving.value[id] = true
  try {
    await store.mergeCategory(id, target)
    message.value = '类别已合并'
  } catch (e) {
    message.value = e instanceof Error ? e.message : '合并失败'
  } finally {
    saving.value[id] = false
  }
}
</script>
<template>
  <div>
    <p v-if="message" class="notice" role="status">{{ message }}</p>
    <div class="form-grid">
      <label>新类别名称<input v-model="name" placeholder="例如：宠物用品" /></label
      ><label
        >适用性质<select v-model="kind" @change="parent = ''">
          <option value="expense">消费</option>
          <option value="income">收入（兼容历史来源标签，不改变收入金额）</option>
        </select></label
      ><label
        >上级类别<select v-model="parent">
          <option value="">一级类别</option>
          <option v-for="c in parentOptions" :key="c.categoryId" :value="c.categoryId">{{ c.name }}</option>
        </select></label
      ><label>颜色<input v-model="color" type="color" /></label
      ><button class="primary" type="button" :disabled="saving.add" @click="add">新增类别</button>
    </div>
    <div class="category-list">
      <div
        v-for="c in [...store.ledger.categories].sort(
          (a, b) => a.order - b.order || a.name.localeCompare(b.name),
        )"
        :key="c.categoryId"
        :class="{ child: c.parentId }"
      >
        <span class="category-dot" :style="{ background: c.color }"></span
        ><input
          :value="c.name"
          :aria-label="`重命名 ${c.name}`"
          :disabled="c.archived || saving[c.categoryId]"
          @change="
            saveAction(
              c.categoryId,
              () => store.renameCategory(c.categoryId, ($event.target as HTMLInputElement).value),
              $event.target as HTMLInputElement,
            )
          "
        /><small>{{ c.archived ? '已归档' : c.kind === 'expense' ? '支出' : '收入' }}</small
        ><select v-if="!c.archived" v-model="mergeTarget[c.categoryId]" :aria-label="`合并 ${c.name} 至`">
          <option value="">合并至…</option>
          <option
            v-for="target in store.ledger.categories.filter(
              (x) =>
                x.categoryId !== c.categoryId &&
                !x.archived &&
                x.kind === c.kind &&
                x.parentId === c.parentId,
            )"
            :key="target.categoryId"
            :value="target.categoryId"
          >
            {{ target.name }}
          </option></select
        ><button
          v-if="mergeTarget[c.categoryId]"
          class="text-button"
          type="button"
          @click="merge(c.categoryId)"
        >
          合并</button
        ><button
          class="text-button"
          :disabled="saving[c.categoryId]"
          type="button"
          @click="saveAction(c.categoryId, () => store.archiveCategory(c.categoryId, !c.archived))"
        >
          {{ c.archived ? '恢复' : '归档' }}
        </button>
      </div>
    </div>
  </div>
</template>
