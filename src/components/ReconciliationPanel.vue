<script setup lang="ts">
import { computed, ref } from 'vue'
import { balanceChecks, refundCandidates, transferCandidates } from '../domain/reconciliation'
import { formatAmount } from '../domain/money'
import { useLedgerStore } from '../stores/ledger'
const store = useLedgerStore()
const transfers = computed(() => transferCandidates(store.ledger).slice(0, 100))
const refunds = computed(() => refundCandidates(store.ledger).slice(0, 100))
const checks = computed(() => balanceChecks(store.ledger))
const message = ref('')
async function link(type: 'transfer' | 'refund', ids: string[]) {
  try {
    await store.addLink(type, ids)
    message.value = '关联已确认，统计已更新'
  } catch (e) {
    message.value = e instanceof Error ? e.message : '确认失败'
  }
}
function label(id: string) {
  return store.ledger.accounts.find((a) => a.accountId === id)?.displayName ?? id
}
</script>
<template>
  <section class="panel">
    <div class="section-heading">
      <div>
        <span class="eyebrow">RECONCILIATION</span>
        <h2>关联候选与余额核对</h2>
        <p>候选需要人工确认；余额证据不足时不会给出通过结论。</p>
      </div>
    </div>
    <p v-if="message" class="notice" role="status">{{ message }}</p>
    <h3>自有账户互转候选 · {{ transfers.length }}</h3>
    <div
      v-for="candidate in transfers"
      :key="candidate.from.txId + '-' + candidate.to.txId"
      class="reconcile-row"
    >
      <div>
        <strong
          >{{ candidate.from.bookingDate }} · {{ label(candidate.from.accountId) }} →
          {{ label(candidate.to.accountId) }}</strong
        ><span
          >{{ formatAmount(candidate.from.amount, candidate.from.currency, store.ledger.settings.privacy) }} ·
          {{ candidate.reasons.join('；') }}</span
        >
      </div>
      <button class="ghost" type="button" @click="link('transfer', [candidate.from.txId, candidate.to.txId])">
        确认互转
      </button>
    </div>
    <div v-if="!transfers.length" class="empty-small">暂无具有对手证据的自有账户转账候选。</div>
    <h3>退款候选 · {{ refunds.length }}</h3>
    <div
      v-for="candidate in refunds"
      :key="candidate.expense.txId + '-' + candidate.refund.txId"
      class="reconcile-row"
    >
      <div>
        <strong
          >{{ candidate.refund.bookingDate }} ·
          {{ store.ledger.settings.privacy ? '••••' : candidate.refund.counterpartyName }}</strong
        ><span
          >{{
            formatAmount(candidate.refund.amount, candidate.refund.currency, store.ledger.settings.privacy)
          }}
          · {{ candidate.reasons.join('；') }}</span
        >
      </div>
      <button
        class="ghost"
        type="button"
        @click="link('refund', [candidate.expense.txId, candidate.refund.txId])"
      >
        确认退款
      </button>
    </div>
    <div v-if="!refunds.length" class="empty-small">暂无可依据商户和金额核对的退款候选。</div>
    <h3>余额链 · {{ checks.length }} 对</h3>
    <div class="stat-strip">
      <span
        >通过 <b>{{ checks.filter((c) => c.status === 'pass').length }}</b></span
      ><span
        >差异 <b>{{ checks.filter((c) => c.status === 'difference').length }}</b></span
      ><span
        >证据不足 <b>{{ checks.filter((c) => c.status === 'insufficient').length }}</b></span
      >
    </div>
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th>账户</th>
            <th>上一笔 → 当前笔</th>
            <th>状态</th>
            <th>差额</th>
            <th>说明</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="c in checks.slice(0, 100)" :key="c.currentId">
            <td>{{ label(c.accountId) }}</td>
            <td>{{ c.previousId.slice(0, 8) }} → {{ c.currentId.slice(0, 8) }}</td>
            <td>{{ c.status }}</td>
            <td>{{ c.status === 'difference' ? c.difference : '—' }}</td>
            <td>{{ c.reason }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
