<template>
  <section class="operation-history" :aria-busy="loading">
    <div class="heading">
      <h3>外部操作记录</h3>
      <button :disabled="loading" @click="load">{{ loading ? '正在查询…' : '查询最新结果' }}</button>
    </div>
    <p class="hint">查询只读取已有记录。发送状态不确定时，请先核对原邮箱的已发送邮件，避免重复发送。</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="operations.length && (loading || error)" role="status">以下为上次查询的记录，最新结果尚未确认。</p>
    <p v-if="checked && !operations.length && !error && !loading">暂无操作记录</p>
    <article v-for="op in operations" :key="op.id">
      <strong>{{ accountAddress(op.accountId) }}</strong> · {{ labels.get(op.kind) || '未知操作' }}
      <span :class="{ warning: op.state==='uncertain' || op.state==='failed' }">{{ outcome(op) }}</span>
      <small>发起时间 {{ new Date(op.createdAt).toLocaleString() }}</small>
    </article>
  </section>
</template>
<script setup>
import { ref, onMounted, onBeforeUnmount, watch } from 'vue'
import { session } from '@/auth/session.js'
import { request } from '@/request/unified.js'
import { useUnifiedStore } from '@/store/unified.js'
import { useUserStore } from '@/store/user.js'
import { operationStatus, safeCode, stale } from './status.js'

const labels = new Map(Object.entries({
  send:'发送', reply:'回复', forward:'转发', delete:'删除', 'mark-read':'标为已读', 'mark-unread':'标为未读'
}))
const failures = new Map(Object.entries({
  AUTH_REQUIRED:'请在上方检查此邮箱的授权。', RATE_LIMITED:'服务商限制了请求频率，请稍后核对。',
  STORAGE_FULL:'存储空间不足，请联系管理员。', PROVIDER_TIMEOUT:'服务商响应超时，请先核对原邮箱。',
  RESYNC_REQUIRED:'同步位置已变化，请核对原邮箱，暂勿解绑。'
}))
function outcome(op) {
  if (op.state==='succeeded' && ['send','reply','forward'].includes(op.kind)) return '服务商已接受，尚未确认送达'
  if (op.state==='uncertain') return operationStatus(op) + '（SEND_UNCERTAIN）'
  if (op.state==='failed') return '操作失败。' + (failures.get(op.errorCode) || '请核对原邮箱和账号状态。')
  return ['queued','running','succeeded'].includes(op.state) ? operationStatus(op) : '状态未知，请核对原邮箱。'
}
const unavailable = new Map(Object.entries({
  SYNC_UNAVAILABLE:'暂时无法联系同步服务。请稍后查询，本地邮箱仍可使用。',
  RATE_LIMITED:'查询过于频繁，请稍后再试。', UNAUTHORIZED:'请重新登录后查询。',
  FORBIDDEN:'当前账号无权查询这些记录。'
}))
const store = useUnifiedStore(), owner = useUserStore()
const operations = ref([]), error = ref(''), loading = ref(false), checked = ref(false)
let generation = 0
watch(() => [owner.user.userId, owner.user.email], () => {
  generation++
  operations.value = []
  error.value = ''
  loading.value = checked.value = false
}, {flush:'sync'})
const accountAddress = id => store.accounts.find(a => a.id===id)?.address || '未匹配到邮箱地址'

function validRecord(op) {
  return typeof op?.id==='string' && op.id.length>0 && typeof op.accountId==='string' &&
    typeof op.kind==='string' && typeof op.state==='string' &&
    Number.isSafeInteger(op.createdAt) && Number.isFinite(new Date(op.createdAt).getTime())
}
async function load() {
  if (loading.value) return
  const lease = session.lease(), run = ++generation
  loading.value = true
  error.value = ''
  try {
    const data = await request('/external/operations', {signal:lease.signal})
    lease.assertCurrent()
    if (run!==generation) return
    if (!Array.isArray(data?.operations) || !data.operations.every(validRecord)) throw new Error('INVALID_RESULT')
    operations.value = data.operations
    checked.value = true
  } catch (e) {
    if (lease.current() && run===generation && !stale(e)) {
      error.value = unavailable.get(safeCode(e)) || '暂时无法查询操作记录，请稍后再试。'
    }
  } finally {
    if (run===generation) loading.value = false
  }
}
onMounted(load)
onBeforeUnmount(() => { generation++ })
</script>
<style scoped>
.operation-history { margin:24px 0 40px }
.heading { display:flex; gap:12px; align-items:center; flex-wrap:wrap }
.heading h3 { font-size:16px }
article { padding:12px 0; border-bottom:1px solid var(--el-border-color); overflow-wrap:anywhere; line-height:1.6 }
article span { margin-inline-start:8px }
small { display:block; color:var(--el-text-color-secondary) }
.hint { font-size:13px; color:var(--el-text-color-regular) }
button { cursor:pointer; padding:7px 10px; border:1px solid var(--el-border-color); border-radius:5px; background:var(--el-bg-color); color:inherit }
button:disabled { cursor:wait }
[role=alert],.warning { color:var(--el-color-danger) }
[role=status] { font-weight:600 }
</style>
