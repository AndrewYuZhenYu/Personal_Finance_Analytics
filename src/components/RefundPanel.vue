<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useLedgerStore } from '../stores/ledger'
import { formatAmount, moneyDecimal } from '../domain/money'
import type { RefundChange } from '../repositories/refunds'
const store = useLedgerStore(),
  currency = ref('CNY'),
  page = ref(1),
  search = ref(''),
  purchaseSearch = ref(''),
  selectedPurchase = ref<Record<string, string>>({}),
  evidence = ref<Record<string, string>>({}),
  message = ref('')
const candidates = computed(() =>
  store.refundState.candidates.filter(
    (c) =>
      c.refund.currency === currency.value &&
      (!search.value ||
        `${c.refund.summary} ${c.refund.counterpartyName} ${c.refund.bookingDate}`.includes(search.value)),
  ),
)
const pages = computed(() => Math.max(1, Math.ceil(candidates.value.length / 50)))
watch([currency, search], () => {
  page.value = 1
})
watch(pages, (count) => {
  page.value = Math.min(page.value, count)
})
const confirmedPage = ref(1),
  positivePage = ref(1),
  confirmedFilter = ref<'all' | 'high-confidence' | 'manual'>('all'),
  confirmedSearch = ref('')
const confirmed = computed(() =>
  store.refundState.index.valid.filter((a) => {
    if (a.currency !== currency.value) return false
    if (confirmedFilter.value !== 'all' && a.mode !== confirmedFilter.value) return false
    if (!confirmedSearch.value.trim()) return true
    const q = confirmedSearch.value.trim().toLowerCase()
    const hay = `${label(a.purchaseTxId)} ${label(a.refundTxId)} ${a.evidence} ${a.confirmedAt}`.toLowerCase()
    return hay.includes(q)
  }),
)
const autoConfirmedCount = computed(
  () => store.refundState.index.valid.filter((a) => a.currency === currency.value && a.mode === 'high-confidence').length,
)
watch([confirmedFilter, confirmedSearch], () => {
  confirmedPage.value = 1
})

const totals = computed(() => {
  const rows = store.analysisRows.filter((row) => row.tx.currency === currency.value)
  return {
    amount: rows.reduce((sum, row) => sum.plus(row.refundAllocated), moneyDecimal(null)),
    full: rows.filter((row) => row.refundStatus === 'full').length,
    partial: rows.filter((row) => row.refundStatus === 'partial').length,
    pending: candidates.value.reduce((sum, c) => sum.plus(moneyDecimal(c.refund.amount)), moneyDecimal(null)),
  }
})
const manualRefund = ref(''),
  manualPurchase = ref(''),
  manualEvidence = ref(''),
  manualPage = ref(1)
const positiveRows = computed(() =>
  store.analysisRows.filter(
    (row) =>
      row.tx.currency === currency.value &&
      row.rawSigned.gt(0) &&
      !store.refundState.index.byRefund.has(row.tx.txId) &&
      row.refundStatus !== 'excluded' &&
      (!search.value ||
        `${row.tx.summary} ${row.tx.counterpartyName} ${row.tx.bookingDate}`.includes(search.value)),
  ),
)
const purchases = computed(() =>
  store.analysisRows.filter(
    (row) =>
      row.tx.currency === currency.value &&
      row.effectiveSigned.lt(0) &&
      (!purchaseSearch.value ||
        `${row.tx.summary} ${row.tx.counterpartyName} ${row.tx.bookingDate}`.includes(purchaseSearch.value)),
  ),
)
watch([() => confirmed.value.length, () => positiveRows.value.length], () => {
  confirmedPage.value = Math.min(confirmedPage.value, Math.max(1, Math.ceil(confirmed.value.length / 50)))
  positivePage.value = Math.min(positivePage.value, Math.max(1, Math.ceil(positiveRows.value.length / 50)))
})
watch([purchaseSearch, currency], () => {
  manualPage.value = 1
  manualPurchase.value = ''
})
watch(currency, () => {
  manualRefund.value = ''
})
watch(
  () => purchases.value.length,
  (count) => {
    manualPage.value = Math.min(manualPage.value, Math.max(1, Math.ceil(count / 50)))
  },
)
const txById = computed(() => new Map(store.ledger.transactions.map((tx) => [tx.txId, tx]))),
  accountById = computed(() => new Map(store.ledger.accounts.map((account) => [account.accountId, account])))
function label(id: string) {
  const tx = txById.value.get(id)
  return tx
    ? `${tx.bookingDate} · ${accountById.value.get(tx.accountId)?.displayName ?? '账户'} · ${store.ledger.settings.privacy ? '••••' : tx.counterpartyName || tx.summary} · ${formatAmount(tx.amount, tx.currency, store.ledger.settings.privacy)}`
    : '原始流水缺失'
}
async function save(changes: RefundChange[]) {
  if (store.refundBusy) return
  try {
    const result = await store.changeRefunds(changes)
    message.value = `已处理${result.applied.length}笔，失败${result.failed.length}笔${result.errors.length ? '：' + result.errors.join('；') : ''}`
  } catch (error) {
    message.value = error instanceof Error ? error.message : '退款保存失败'
  }
}
function confirm(refundTxId: string, purchaseTxId: string, reason: string, high = false) {
  if (!purchaseTxId) {
    message.value = '请选择原支付'
    return
  }
  void save([
    {
      refundTxId,
      purchaseTxId,
      status: 'confirmed',
      evidence: reason || '用户核对两端流水后人工确认',
      mode: high ? 'high-confidence' : 'manual',
    },
  ])
}
function confirmHigh() {
  const targets = candidates.value.filter((c) => c.confidence === 'high')
  if (!targets.length) {
    message.value = '没有无竞争的高可信候选'
    return
  }
  void save(
    targets.map((c) => ({
      refundTxId: c.refund.txId,
      purchaseTxId: c.purchases[0]!.txId,
      status: 'confirmed',
      evidence: c.evidence.join('；').slice(0, 300),
      mode: 'high-confidence',
    })),
  )
}
</script>
<template>
  <section class="panel">
    <h2>退款核对</h2>
    <p v-if="store.refundMatching" role="status">正在后台分析退款候选；已确认抵扣金额可正常使用。</p>
    <p v-if="store.refundMatchError" class="notice warning">
      {{ store.refundMatchError }}
      <button class="ghost" type="button" @click="store.retryRefundMatching">重试候选分析</button>
    </p>
    <p>
      分层识别规则：<strong>一级（同日同账户同对手等额唯一）</strong>与<strong>二级（前15天内同账户同对手等额唯一）</strong>会在导入时自动冲销；<strong>三级</strong>按「同对手不限时间 + 前15天不限对手等额」打包供人工核对，也可标记为非退款（如商家返现）。所有冲销记录完整保留，可随时查询并手动撤销，原始银行流水与余额永不篡改。
    </p>
    <div class="button-row">
      <select v-model="currency" :disabled="store.refundBusy">
        <option
          v-for="value in [...new Set(['CNY', ...store.ledger.transactions.map((tx) => tx.currency)])]"
          :key="value"
        >
          {{ value }}
        </option></select
      ><input v-model="search" placeholder="搜索退款日期、商户或摘要" :disabled="store.refundBusy" /><button
        class="primary"
        type="button"
        :disabled="store.refundBusy"
        @click="confirmHigh"
      >
        一键自动冲销（一级/二级）
      </button>
    </div>
    <p>
      已抵扣 {{ formatAmount(totals.amount, currency, store.ledger.settings.privacy) }}（其中模型自动冲销
      {{ autoConfirmedCount }} 笔）· 全额退款 {{ totals.full }} 笔 · 部分退款 {{ totals.partial }} 笔 · 待核对退款
      {{ formatAmount(totals.pending, currency, store.ledger.settings.privacy) }}
    </p>
    <p v-if="message" class="notice" role="status">{{ message }}</p>
    <div
      v-for="candidate in candidates.slice((page - 1) * 50, page * 50)"
      :key="candidate.refund.txId"
      class="panel"
    >
      <strong>{{ label(candidate.refund.txId) }}</strong>
      <p>
        <span class="status-pill">{{
          candidate.tier === 1
            ? '一级·同日锁定'
            : candidate.tier === 2
              ? '二级·15天内唯一'
              : '三级·人工复核'
        }}</span>
        {{
          {
            high: '高可信（可自动冲销）',
            review: '需人工核对',
            ambiguous: '存在多笔候选或竞争，请人工选择',
            unmatched: '未找到匹配原支付',
          }[candidate.confidence]
        }}
        · 候选 {{ candidate.totalCandidates }} 笔
      </p>
      <p>{{ store.ledger.settings.privacy ? '••••' : candidate.evidence.join('；') }}</p>
      <div class="button-row">
        <select v-model="selectedPurchase[candidate.refund.txId]" :disabled="store.refundBusy">
          <option value="">选择原支付</option>
          <option v-for="purchase in candidate.purchases" :key="purchase.txId" :value="purchase.txId">
            {{ candidate.candidateHints?.[purchase.txId] ? `[${candidate.candidateHints[purchase.txId]}] ` : ''
            }}{{ label(purchase.txId) }}
          </option></select
        ><input
          v-model="evidence[candidate.refund.txId]"
          maxlength="300"
          placeholder="核对依据/跨卡、商户变化等人工理由"
          :disabled="store.refundBusy"
        /><button
          class="primary"
          type="button"
          :disabled="store.refundBusy"
          @click="
            confirm(
              candidate.refund.txId,
              selectedPurchase[candidate.refund.txId] ||
                (candidate.confidence === 'high' ? (candidate.purchases[0]?.txId ?? '') : ''),
              evidence[candidate.refund.txId] || candidate.evidence.join('；'),
              candidate.confidence === 'high',
            )
          "
        >
          确认退款抵扣</button
        ><button
          class="ghost"
          type="button"
          :disabled="store.refundBusy"
          @click="
            save([
              {
                refundTxId: candidate.refund.txId,
                status: 'rejected',
                evidence: '用户标记为非退款（计入正常收入）',
              },
            ])
          "
        >
          标记为非退款（计入收入）
        </button>
      </div>
    </div>
    <div class="pagination">
      <button :disabled="page <= 1" @click="page--">上一页</button
      ><span>{{ page }} / {{ pages }} · {{ candidates.length }} 笔</span
      ><button :disabled="page >= pages" @click="page++">下一页</button>
    </div>
    <details>
      <summary>人工搜索原支付（跨卡、缺商户、未识别退款）</summary>
      <p>先搜索退款，再搜索原支付；明确选择两端并填写理由，不能跨币种或超额。</p>
      <div class="button-row">
        <select v-model="manualRefund" :disabled="store.refundBusy">
          <option value="">选择正向退款流水</option>
          <option
            v-for="row in positiveRows.slice((positivePage - 1) * 50, positivePage * 50)"
            :key="row.tx.txId"
            :value="row.tx.txId"
          >
            {{ label(row.tx.txId) }}
          </option></select
        ><button class="ghost" type="button" :disabled="positivePage <= 1" @click="positivePage--">退款上一页</button
        ><span>{{ positivePage }} / {{ Math.max(1, Math.ceil(positiveRows.length / 50)) }}</span
        ><button class="ghost" type="button" :disabled="positivePage * 50 >= positiveRows.length" @click="positivePage++">
          退款下一页
        </button>
      </div>
      <div class="button-row" style="margin-top: 8px">
        <input v-model="purchaseSearch" placeholder="搜索原支付日期/商户/摘要" /><select
          v-model="manualPurchase"
          :disabled="store.refundBusy"
        >
          <option value="">选择原支付</option>
          <option
            v-for="row in purchases.slice((manualPage - 1) * 50, manualPage * 50)"
            :key="row.tx.txId"
            :value="row.tx.txId"
          >
            {{ label(row.tx.txId) }}
          </option></select
        ><button class="ghost" type="button" :disabled="manualPage <= 1" @click="manualPage--">原支付上一页</button
        ><span>{{ manualPage }} / {{ Math.max(1, Math.ceil(purchases.length / 50)) }}</span
        ><button class="ghost" type="button" :disabled="manualPage * 50 >= purchases.length" @click="manualPage++">
          原支付下一页
        </button>
      </div>
      <div class="button-row" style="margin-top: 8px">
        <input v-model="manualEvidence" maxlength="300" placeholder="必填：人工核对理由" /><button
          class="primary"
          type="button"
          :disabled="store.refundBusy || manualEvidence.trim().length < 3"
          @click="confirm(manualRefund, manualPurchase, manualEvidence)"
        >
          人工确认
        </button>
      </div>
    </details>
    <h3>已冲销记录（可查、可人工手动撤销）</h3>
    <div class="button-row">
      <select v-model="confirmedFilter" :disabled="store.refundBusy" aria-label="筛选冲销来源">
        <option value="all">全部冲销记录</option>
        <option value="high-confidence">仅看模型自动冲销</option>
        <option value="manual">仅看人工确认</option>
      </select>
      <input
        v-model="confirmedSearch"
        placeholder="搜索已冲销的原消费、退款商户、日期或依据"
        :disabled="store.refundBusy"
      />
    </div>
    <div class="pagination">
      <button type="button" :disabled="confirmedPage <= 1" @click="confirmedPage--">上一页</button
      ><span>{{ confirmedPage }} / {{ Math.max(1, Math.ceil(confirmed.length / 50)) }} · 共 {{ confirmed.length }} 笔</span
      ><button type="button" :disabled="confirmedPage * 50 >= confirmed.length" @click="confirmedPage++">下一页</button>
    </div>
    <div
      v-for="allocation in confirmed.slice((confirmedPage - 1) * 50, confirmedPage * 50)"
      :key="allocation.refundTxId"
      class="setting-row"
    >
      <span>
        <span class="status-pill">{{ allocation.mode === 'high-confidence' ? '自动冲销' : '人工确认' }}</span>
        {{ label(allocation.purchaseTxId) }} ← {{ label(allocation.refundTxId) }}；{{
          store.ledger.settings.privacy ? '••••' : allocation.evidence
        }}
        <small>（{{ allocation.confirmedAt.slice(0, 10) }}）</small>
      </span>
      <button
        class="ghost"
        type="button"
        :disabled="store.refundBusy"
        @click="
          save([
            {
              refundTxId: allocation.refundTxId,
              purchaseTxId: allocation.purchaseTxId,
              status: 'revoked',
              evidence: '用户手动撤销退款冲销',
            },
          ])
        "
      >
        手动撤销冲销
      </button>
    </div>
    <details v-if="store.ledger.links.some((link) => link.type === 'refund' && link.status === 'confirmed')">
      <summary>旧版退款关联</summary>
      <div
        v-for="link in store.ledger.links.filter(
          (link) => link.type === 'refund' && link.status === 'confirmed',
        )"
        :key="link.linkId"
      >
        {{ link.txIds.map(label).join(' ↔ ')
        }}<button
          class="ghost"
          type="button"
          :disabled="store.refundBusy"
          @click="store.removeLink(link.linkId).catch((error) => (message = error.message))"
        >
          撤销旧关联（保留流水）
        </button>
      </div>
    </details>
    <h3 v-if="store.refundState.index.invalid.length">无效关联（未抵扣）</h3>
    <div v-for="(issue, index) in store.refundState.index.invalid" :key="index" class="notice warning">
      {{ issue.message }} · {{ issue.refundTxId
      }}<button
        v-if="!issue.refundTxId.includes(',')"
        class="ghost"
        type="button"
        :disabled="store.refundBusy"
        @click="
          save([
            {
              refundTxId: issue.refundTxId,
              purchaseTxId: issue.purchaseTxId,
              status: 'revoked',
              evidence: '用户清理无效退款关联',
            },
          ])
        "
      >
        撤销无效关联
      </button>
    </div>
    <details>
      <summary>已标记非退款 / 已手动撤销记录</summary>
      <div
        v-for="allocation in (store.ledger.refundAllocations ?? []).filter((a) => a.status !== 'confirmed')"
        :key="allocation.refundTxId"
      >
        {{ label(allocation.refundTxId) }} ·
        {{ allocation.status === 'rejected' ? '已标记为非退款（计入正常收入）' : '已手动撤销冲销' }}
        <button
          class="ghost"
          type="button"
          :disabled="store.refundBusy"
          @click="
            save([
              {
                refundTxId: allocation.refundTxId,
                purchaseTxId: allocation.purchaseTxId,
                status: 'revoked',
                evidence: '用户重新开放退款核对',
              },
            ])
          "
        >
          恢复待核对
        </button>
      </div>
    </details>
  </section>
</template>
