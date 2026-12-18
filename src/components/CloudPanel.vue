<script setup lang="ts">
import { ref } from 'vue'
import { FirebaseError } from 'firebase/app'
import {
  firebaseConfigured,
  cloudCacheTrusted,
  loadCloud,
  loginEmail,
  logoutCloud,
  resetCloudPassword,
  setCloudCacheTrusted,
} from '../repositories/cloud'
import { useLedgerStore } from '../stores/ledger'

const store = useLedgerStore()
const email = ref(''),
  password = ref(''),
  trusted = ref(cloudCacheTrusted()),
  scopeConfirmed = ref(localStorage.getItem('pfa-cloud-scope-confirmed') === 'true'),
  busy = ref(false),
  status = ref('未登录'),
  error = ref(''),
  uid = ref('')
function describeError(e: unknown): string {
  if (e instanceof FirebaseError) {
    if (['auth/invalid-credential', 'auth/wrong-password', 'auth/user-not-found'].includes(e.code)) return '邮箱或密码错误'
    if (e.code === 'auth/invalid-email') return '邮箱格式不正确'
    if (e.code === 'auth/too-many-requests') return '尝试次数过多，请稍后再试'
    if (e.code === 'auth/network-request-failed') return '网络连接失败，请检查网络后重试'
    if (e.code === 'permission-denied') return '当前账号无权访问云账本，请检查 Firebase UID 和安全规则'
  }
  return e instanceof Error ? e.message : '连接失败'
}
async function connect() {
  if (!scopeConfirmed.value) {
    error.value = '请先确认同步范围'
    return
  }
  busy.value = true
  error.value = ''
  status.value = '正在连接'
  try {
    const user = await loginEmail(email.value, password.value)
    uid.value = user.uid
    const ledger = await loadCloud(user.uid, trusted.value)
    setCloudCacheTrusted(trusted.value)
    ledger.settings.syncConfirmed = true
    await store.enterCloud(user.uid, ledger)
    localStorage.setItem('pfa-cloud-scope-confirmed','true')
    status.value = '已连接'
  } catch (e) {
    error.value = describeError(e)
    if (store.mode !== 'cloud') { uid.value = ''; await logoutCloud() }
    status.value = '连接失败'
  } finally {
    password.value = ''
    busy.value = false
  }
}
async function resetPassword() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await resetCloudPassword(email.value)
    status.value = '密码重置邮件已发送，请查收邮箱'
  } catch (e) {
    error.value = describeError(e)
  } finally {
    busy.value = false
  }
}
async function disconnect() {
  if (busy.value) return
  if (store.importing) {
    error.value = '入库进行中，请完成后退出'
    return
  }
  busy.value = true
  error.value = ''
  try {
    await logoutCloud()
    uid.value = ''
    status.value = '未登录'
    await store.switchMode(import.meta.env.PROD ? 'guest' : 'local')
  } catch (e) {
    error.value = describeError(e)
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <section class="panel cloud-panel">
    <div class="section-heading">
      <div>
        <span class="eyebrow">FIREBASE SYNC</span>
        <h2>Firebase 云账本</h2>
        <p>云模式使用独立账本；账户由本人在 Firebase 控制台创建。</p>
      </div>
      <span class="status-pill">{{ store.mode === 'cloud' ? store.cloudStatus : status }}</span>
    </div>
    <div v-if="!firebaseConfigured" class="notice">
      尚未配置 Firebase。复制 .env.example 为
      .env.local，填写项目配置后重启开发服务器。本地与演示模式仍可使用。
    </div>
    <template v-else-if="store.mode !== 'cloud'"
      ><div class="scope-box">
        <strong>首次同步范围</strong>
        <p>
          同步规范化交易（日期、金额、摘要、对手名称）、账户别名、分类、规则、关联、批次和偏好。原始
          PDF、完整账号、原始列 JSON、绝对路径与密码不上传。对手名称和备注仍可能敏感。
        </p>
        <label class="checkbox"
          ><input v-model="scopeConfirmed" type="checkbox" />我已了解同步范围，选择连接云账本</label
        ><label class="checkbox"
          ><input v-model="trusted" type="checkbox" />信任此设备，启用 Firebase 浏览器持久缓存</label
        >
      </div>
      <div class="form-grid">
        <label>邮箱<input v-model="email" type="email" autocomplete="username" /></label
        ><label>密码<input v-model="password" type="password" autocomplete="current-password" /></label>
      </div>
      <div class="button-row">
        <button class="primary" type="button" :disabled="busy || !email || !password" @click="connect">
          邮箱登录</button
        ><button
          class="ghost"
          type="button"
          :disabled="busy || !email"
          @click="resetPassword"
        >
          重置密码</button
        ><button
          v-if="uid || store.cloudUid"
          class="ghost"
          type="button"
          :disabled="busy || store.importing"
          @click="disconnect"
        >
          退出登录
        </button>
      </div>
      <div v-if="uid || store.cloudUid" class="cloud-details">
        <span
          >当前 UID：<code>{{ uid || store.cloudUid }}</code></span
        ><span>上次确认同步：{{ store.cloudLastSync || '尚无' }}</span>
      </div>
      <p v-if="error || store.error" class="notice warning" role="alert">
        {{ error || store.error }}
      </p></template
    >
    <div v-if="firebaseConfigured && store.mode === 'cloud'" class="cloud-details"><p>已连接云账本 · {{ store.cloudStatus }}</p><p>设备缓存选项仅保存在本机，改变后需关闭所有本网站标签并重新打开；退出登录不会擦除已启用的持久缓存。</p><button class="ghost" type="button" :disabled="busy || store.importing" @click="async () => { busy = true; try { await store.reconnectCloud() } catch (e) { error = describeError(e) } finally { busy = false } }">重新连接</button><p v-if="error" role="alert">{{ error }}</p><p>上次确认同步：{{ store.cloudLastSync || '尚无' }}</p><button class="ghost" type="button" :disabled="busy || store.importing" @click="disconnect">退出登录</button></div>
  </section>
</template>
