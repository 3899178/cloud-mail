<template>
  <section class="unified-mailbox" :class="{'show-detail':!!store.detail}">
    <header class="unified-toolbar"><h1>{{selectedAddress || (store.selection.source==='all'?'全部邮箱':'外部邮箱')}}</h1>
      <small v-if="store.items.length" class="result-count">
        已加载 {{store.items.length}} 封<span v-if="completeList"> · 未读 {{unreadCount}}</span>
      </small>
      <button data-refresh :disabled="store.loading" @click="refresh">刷新</button>
      <button data-new-mail type="button" :disabled="importing" @click="ui.startCompose('unified')">写信</button>
    </header>
    <SenderPicker ref="picker" :busy="importing" />
    <form data-mail-search class="unified-search" role="search" aria-label="搜索已收录邮件" @submit.prevent="submitSearch()">
      <select data-search-field v-model="searchField" aria-label="搜索字段"><option value="all">全部内容</option><option value="subject">主题</option><option value="sender">发件人</option><option value="body">正文</option></select>
      <input ref="searchInput" data-search-text v-model="searchText" type="search" maxlength="200" aria-label="搜索关键词" placeholder="搜索当前邮箱范围内已收录的邮件" />
      <button v-if="store.features.unreadFilter || store.unreadOnly" ref="unreadButton" type="button" data-unread-only :aria-pressed="store.unreadOnly" @click="toggleUnread">{{store.features.unreadFilter?(store.unreadOnly?'✓ 只看未读':'只看未读'):'取消未读筛选'}}</button>
      <button v-if="store.features.attachmentFilter || store.attachmentsOnly" type="button" data-attachments-only
        :aria-pressed="store.attachmentsOnly" @click="submitSearch(store.unreadOnly,!store.attachmentsOnly)">
        {{store.features.attachmentFilter?(store.attachmentsOnly?'✓ 含附件':'含附件'):'取消附件筛选'}}
      </button>
      <button type="submit">搜索</button><button data-clear-search type="button" @click="clearSearch">清除</button>
      <small v-if="store.search.text" role="status">搜索条件 · {{store.search.text}}</small>
    </form>
    <p v-if="store.incomplete" class="status-banner" role="status">邮件列表不完整：部分邮箱暂不可用，已显示可读取的邮件；恢复后将刷新列表。<button @click="refresh">重新读取</button></p>
    <p v-if="attentionCount && !store.incomplete && !store.error && !store.accountsError" class="status-banner attention-banner" role="status">
      ⚠ {{attentionCount}} 个账号需要处理，部分邮件可能尚未收录。<button @click="showDiagnosis">查看原因</button>
    </p>
    <p v-if="store.error==='BODY_INDEX_PENDING'" class="status-banner" role="status">
      正在整理邮件正文，搜索结果尚未就绪。可先按主题或发件人搜索。
      <button @click="refresh">继续查找</button>
    </p>
    <p v-else-if="store.error" class="status-banner" role="alert">{{listError}}<button @click="refresh">重试</button><button @click="router.push('/inbox')">打开原收件箱</button></p>
    <p v-if="store.loading && !store.items.length" class="status-banner" role="status">正在读取邮件…</p>
    <p v-if="store.detailError && !store.detail" class="status-banner" role="alert">{{store.detailError==='LIST_TIMEOUT'?'正文读取超时，请重新选择邮件。':'正文读取失败，请重新选择邮件。'+store.detailError}}</p>
    <div class="unified-columns">
      <section ref="listPane" class="message-list" aria-label="统一邮件列表" tabindex="-1">
        <p v-if="!store.loading && !store.error && !store.incomplete && !store.items.length && (attentionCount || store.accountsError)" class="empty">部分账号的同步状态需要核对。当前已收录范围内没有符合条件的邮件。</p>
        <p v-else-if="completeList && !store.items.length" class="empty">{{emptyText}}</p>
        <button v-for="message in store.items" :key="message.ref" :data-message-ref="message.ref" class="message-row" :class="{unread:message.unread,selected:store.detail?.ref===message.ref}" @click="openMessage(message.ref)">
          <span class="row-top"><strong :title="message.from">{{message.from || '未知发件人'}}</strong><time :title="date(message.receivedAt)">{{compactDate(message.receivedAt)}}</time></span>
          <span class="subject"><svg v-if="message.hasAttachments===true" class="attachment-mark" role="img"
            aria-label="含附件" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <path d="M21 11.5 12 20.5a6.36 6.36 0 0 1-9-9l9-9a4.24 4.24 0 0 1 6 6l-9 9a2.12 2.12 0 0 1-3-3l8-8"/>
          </svg>{{message.subject || '（无主题）'}}</span>
          <small class="row-origin" :style="{borderLeft:'3px solid '+accountColor(message.accountId),paddingLeft:'6px'}">{{message.source==='cloud-mail'?'Cloud Mail':sourceAccount(message)?.provider || '外部'}} · <span v-if="message.source==='external' && sourceAccount(message)?.preferences?.alias">{{sourceAccount(message).preferences.alias}} · </span>{{sourceAccount(message)?.address || (message.source==='cloud-mail'?'本地邮箱':'外部邮箱')}} · {{folderName(message.folder)}}</small>
          <small class="row-state" v-if="message.source==='external'">{{store.accountsError || !sourceAccount(message)?'状态待刷新':accountStatus(sourceAccount(message),store.accountsObservedAt)}}</small>
        </button>
        <button v-if="store.nextCursor && !store.resetRequired" class="load-more" :disabled="store.loading" @click="store.load({append:true})">读取更多</button>
      </section>
      <section ref="detailPane" class="message-detail" aria-label="邮件正文" tabindex="-1">
        <p v-if="store.detailError && store.detail" role="alert">{{store.detailError==='LIST_TIMEOUT'?'正文更新超时，当前显示上次读取的内容。':'正文读取失败：'+store.detailError}}</p>
        <template v-if="store.detail">
          <div class="detail-actions"><button ref="backButton" @click="backToList">← 列表</button><button data-mark-read :disabled="operationBusy" @click="store.mutate('read',store.detail.ref,{unread:!store.detail.unread})">{{store.detail.unread?'标为已读':'标为未读'}}</button><button v-if="store.detail.source==='external' || hasPerm('email:delete')" data-trash :disabled="operationBusy" @click="confirmTrash=true">删除</button><button v-if="store.detail.source==='external' || hasPerm('email:send')" @click="compose('reply')">回复</button><button v-if="store.detail.source==='external' || hasPerm('email:send')" @click="compose('forward')">转发</button></div>
          <p v-if="confirmTrash" class="status-banner">{{store.detail.source==='external'?'将移入源邮箱垃圾箱。':'按原 Cloud Mail 规则删除此邮件。'}}<button data-confirm-trash @click="trash">确认删除</button><button @click="confirmTrash=false">取消</button></p>
          <p v-if="store.operation" role="status">{{operationStatus(store.operation)}} {{store.operation.errorCode}} <button v-if="store.operation.id && (operationBusy || store.operation.state==='uncertain')" data-check-operation @click="store.checkOperation()">查询操作结果</button></p>
          <p v-if="store.operationError || actionError" role="alert">{{store.operationError || actionError}}</p>
          <p v-if="importing" role="status">正在读取原附件 {{importProgress?.index||0}} / {{importProgress?.total||0}}：{{importProgress?.filename}} <button data-cancel-import @click="cancelImport(true)">取消转发 / 回复</button></p>
          <h2>{{store.detail.subject || '（无主题）'}}</h2><p class="sender">{{store.detail.from}}</p><p class="message-meta">{{store.detail.source==='cloud-mail'?'Cloud Mail':'外部邮箱'}} · {{sourceAccount(store.detail)?.address || '邮箱'}} · {{folderName(store.detail.folder)}} · {{date(store.detail.receivedAt)}}</p>
          <p v-if="store.detail.html" class="privacy-note">为保护隐私，已屏蔽远程图片、样式和活动内容。</p>
          <SafeBody v-if="store.detail.html" :html="store.detail.html" /><pre v-else class="plain-body">{{store.detail.text || '（无正文）'}}</pre>
          <div v-if="store.detail.attachments?.length" class="attachments"><h3>原附件</h3><a v-for="attachment in store.detail.attachments" :key="attachment.id" :href="attachmentUrl(store.detail.ref,attachment.id)" download>{{attachment.filename}} · {{attachment.size}} bytes</a></div>
        </template>
        <p v-else-if="!store.detailError" class="empty">选择邮件查看正文</p>
      </section>
    </div>
  </section>
</template>
<script setup>
import {whenVisibleAfter} from '@/components/unified-mail/visible-delay.js'
import {computed,nextTick,onMounted,onBeforeUnmount,ref,watch} from 'vue'
import {useRouter} from 'vue-router'
import {useUnifiedStore} from '@/store/unified.js'
import {useUiStore} from '@/store/ui.js'
import {useAccountStore} from '@/store/account.js'
import {useUserStore} from '@/store/user.js'
import {session} from '@/auth/session.js'
import {attachmentUrl} from '@/request/unified.js'
import {hasPerm} from '@/perm/perm.js'
import {openLocalComposer} from '@/utils/local-compose.js'
import SafeBody from '@/components/unified-mail/SafeBody.vue'
import SenderPicker from '@/components/unified-mail/SenderPicker.vue'
import {accountColor,needsAttention,accountStatus,operationStatus,safeCode,stale} from '@/components/unified-mail/status.js'
const store=useUnifiedStore(),ui=useUiStore(),router=useRouter(),confirmTrash=ref(false),actionError=ref('')
const searchText=ref(store.search.text),searchField=ref(store.search.field)
watch(()=>store.search,value=>{searchText.value=value.text;searchField.value=value.field},{flush:'sync'})
const localStore=useAccountStore(),owner=useUserStore()
const affected=computed(()=>store.accounts.filter(a=>needsAttention(a,store.accountsObservedAt) &&
  (store.selection.source==='all' || store.selection.source==='external' && store.selection.accountId===a.id)))
const attentionCount=computed(()=>affected.value.length)
const completeList=computed(()=>!store.loading && !store.nextCursor && !store.error && !store.incomplete &&
  !store.resetRequired && !attentionCount.value && !store.accountsError && !(store.accountsLoading && !store.accountsReceivedAt) &&
  store.items.every(item=>item.source!=='external' || externalById.value.has(item.accountId)))
const unreadCount=computed(()=>store.items.reduce((count,item)=>count+Number(item.unread===true),0))
const emptyText=computed(()=>{
  if(store.search.text)return '未找到匹配邮件'
  if(store.attachmentsOnly)return store.unreadOnly?'暂无含附件的未读邮件':'暂无含附件的邮件'
  return store.unreadOnly?'暂无未读邮件':'暂无邮件'
})
const selectedAddress=computed(()=>store.selection.source==='external'?store.accounts.find(a=>a.id===store.selection.accountId)?.address:'')
const operationBusy=computed(()=>['queued','running'].includes(store.operation?.state))
const externalById=computed(()=>new Map(store.accounts.map(account=>[account.id,account])))
const sourceAccount=message=>{
  if(message.source==='external')return externalById.value.get(message.accountId)
  const known=store.localAccounts.find(a=>String(a.accountId)===String(message.accountId));if(known)return known
  const account=[localStore.currentAccount,owner.user.account].find(a=>a&&String(a.accountId)===String(message.accountId))
  return account?{address:account.email||owner.user.email,name:account.name}:null
}
const folderName=folder=>({Inbox:'收件箱',INBOX:'收件箱',Archive:'归档',archive:'归档'}[folder]||folder)
const date=value=>new Date(value).toLocaleString()
const pad=n=>String(n).padStart(2,'0')
function compactDate(value){
  const d=new Date(value),now=new Date()
  if(!Number.isFinite(d.getTime()))return '时间未知'
  if(d.toDateString()===now.toDateString())return pad(d.getHours())+':'+pad(d.getMinutes())
  const day=pad(d.getMonth()+1)+'/'+pad(d.getDate())
  return d.getFullYear()===now.getFullYear()?day:d.getFullYear()+'/'+day
}
let alive=true,cancelRetry,refreshTimer,cancelPoll,indexAttempts=0,polls=0
const importing=ref(false),importProgress=ref(null)
let importController,importRevision=0
function cancelImport(notice=false){importRevision++;importController?.abort();importing.value=false;importProgress.value=null;if(notice)actionError.value='已取消读取，未打开转发 / 回复窗口。'}
const viewLease=session.lease()
const backButton=ref(null),unreadButton=ref(null),searchInput=ref(null)
const listPane=ref(null),detailPane=ref(null)
function rowFor(ref){
  return Array.from(listPane.value?.querySelectorAll('[data-message-ref]') || [])
    .find(row=>row.dataset.messageRef===ref)
}
function showDiagnosis(){
  const detail=store.detail
  const target=detail?.source==='external' && affected.value.find(a=>a.id===detail.accountId)
  const list=listPane.value
  const top=list.getBoundingClientRect().top
  const anchor=Array.from(list.querySelectorAll('[data-message-ref]')).find(row=>row.getBoundingClientRect().bottom>top)
  // Only the current session can use this one-shot return position. Never put
  // an address, message reference or search string in the navigation URL.
  const position={
    targetId:(target || (affected.value.length===1 && affected.value[0]))?.id,
    listTop:list.scrollTop,anchor:anchor?.dataset.messageRef,offset:anchor?.getBoundingClientRect().top-top,
    detailRef:detail?.ref,detailTop:detailPane.value.scrollTop
  }
  store.readingPosition=position
  router.push('/settings?health=attention#external-mailboxes')
}
function restorePosition(position){
  const list=listPane.value
  list.scrollTop=position.listTop
  const row=position.anchor && rowFor(position.anchor)
  if(row)list.scrollTop+=row.getBoundingClientRect().top-list.getBoundingClientRect().top-position.offset
  const reading=position.detailRef && position.detailRef===store.detail?.ref
  if(reading)detailPane.value.scrollTop=position.detailTop
  const pane=reading?detailPane.value:list
  pane.focus({preventScroll:true})
}
async function openMessage(ref){
  await store.open(ref)
  await nextTick()
  if(store.detail?.ref===ref && window.innerWidth<=1060)backButton.value?.focus()
}
function backToList(){
  const ref=store.detail?.ref
  store.stopDetailRead();store.operationGeneration++
  store.detail=null;store.operation=null;confirmTrash.value=false
  nextTick(()=>(rowFor(ref) || unreadButton.value || searchInput.value)?.focus())
}
function refresh(){indexAttempts=0;cancelRetry?.();store.load({refresh:true})}
function toggleUnread(){submitSearch(!store.unreadOnly)}
function submitSearch(unreadOnly=store.unreadOnly,attachmentsOnly=store.attachmentsOnly){
  try{store.setSearch(searchText.value,searchField.value,unreadOnly,attachmentsOnly);searchText.value=store.search.text;indexAttempts=0;cancelRetry?.();store.load()}
  catch{store.error='INVALID_INPUT'}
}
function clearSearch(){searchText.value='';searchField.value='all';submitSearch(false,false)}
const picker=ref(null)
async function compose(kind){
  cancelImport()
  actionError.value='';const detail=store.detail,lease=session.lease()
  if(detail.source==='external'){ui.externalComposerRef?.open(detail,kind);return}
  const revision=importRevision;importController=new AbortController();importing.value=true
  const check=()=>{lease.assertCurrent();if(store.detail?.ref!==detail.ref||!alive||revision!==importRevision)throw Object.assign(new Error(),{code:'STALE_SESSION'})}
  try{await openLocalComposer(kind,detail,check,{signal:importController.signal,onProgress:progress=>{check();importProgress.value=progress}})}
  catch(e){if(lease.current()&&alive&&revision===importRevision&&!stale(e))actionError.value=`原附件或邮件读取失败，未打开转发 / 回复窗口：${safeCode(e)}`}
  finally{if(lease.current()&&alive&&revision===importRevision)importing.value=false}
}
function trash(){confirmTrash.value=false;store.mutate('trash',store.detail.ref)}
watch(()=>store.detail?.ref,()=>{
  cancelImport();confirmTrash.value=false;actionError.value=''
  if(detailPane.value)detailPane.value.scrollTop=0
})
watch(()=>[store.selection.source,store.selection.accountId],()=>{indexAttempts=0;if(viewLease.current())store.load()})
const indexing = code=>['LOCAL_INDEX_NOT_READY','BODY_INDEX_PENDING'].includes(code)
const listError=computed(()=>{
  if(store.error==='OFFLINE')return '浏览器已离线，联网后将重新读取邮件。'
  if(store.error==='LIST_TIMEOUT')return store.items.length?'邮件列表刷新超时，当前显示上次读取的邮件。':'邮件列表读取超时，请稍后重试。'
  if(store.error==='ATTACHMENT_FILTER_UNAVAILABLE')return '当前服务暂不支持附件筛选，请取消附件筛选后重试。'
  if(store.error==='FILTER_UNAVAILABLE')return '当前服务暂不支持未读筛选，请清除筛选后重试。'
  if(store.error==='LOCAL_INDEX_NOT_READY')return '本地邮件索引正在初始化，请稍候。'
  if(store.error==='STORAGE_FULL')return '同步服务可用空间不足，暂时无法整理邮件正文。可先按主题或发件人搜索。'
  if(store.error==='SYNC_UNAVAILABLE')return '暂时无法查询外部邮箱。请稍后重试或打开原收件箱。'
  return `读取失败：${store.error}`
})
watch(()=>store.error,error=>{
  cancelRetry?.()
  if(indexing(error) && indexAttempts<4){const delay=1000*2**indexAttempts++;cancelRetry=whenVisibleAfter(delay,()=>{if(alive&&viewLease.current())store.load()})}
})
watch(()=>store.operation,operation=>{
  cancelPoll?.()
  if(operation?.id && ['queued','running'].includes(operation.state) && polls++<30)cancelPoll=whenVisibleAfter(2000,()=>{if(alive&&viewLease.current()&&operation===store.operation)store.checkOperation()})
  else if(!operation||!['queued','running'].includes(operation.state))polls=0
},{immediate:true})
function offline(){
  if(!viewLease.current())return
  store.stopInboxRead()
  store.stopDetailRead()
  store.error='OFFLINE'
}
function visible(){
  if(document.hidden || !viewLease.current() || indexing(store.error))return
  if(navigator.onLine===false){offline();return}
  store.load({refresh:true})
}
onMounted(()=>{
  ui.senderPicker=picker.value
  const position=store.readingPosition
  store.readingPosition=null
  // Restore the cached view before the network answers. A slow refresh must
  // never steal the cursor or undo scrolling that happened after returning.
  if(position)restorePosition(position)
  if(navigator.onLine===false)offline()
  else store.load({refresh:!!position})
  refreshTimer=setInterval(visible,10000)
  document.addEventListener('visibilitychange',visible)
  window.addEventListener('offline',offline)
  window.addEventListener('online',visible)
})
// The store owns the pending write across route changes. Session changes and
// selecting another message still invalidate its response. Stop only view timers.
onBeforeUnmount(()=>{
  if(ui.senderPicker===picker.value)ui.senderPicker=null
  alive=false
  cancelImport()
  if(viewLease.current()){
    store.stopInboxRead();store.stopDetailRead()
  }
  cancelRetry?.();cancelPoll?.();clearInterval(refreshTimer)
  document.removeEventListener('visibilitychange',visible)
  window.removeEventListener('offline',offline)
  window.removeEventListener('online',visible)
})
</script>
<style scoped>
.unified-search button[aria-pressed="true"]{color:var(--el-color-primary);background:var(--el-color-primary-light-9);border-color:currentColor;font-weight:600}
.attachment-mark{color:var(--el-color-primary);vertical-align:-2px;margin-right:5px}
.unified-search{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 16px;border-bottom:1px solid var(--el-border-color);flex-shrink:0}.unified-search input{flex:1;min-width:160px}.unified-search input,.unified-search select{padding:8px;color:var(--el-text-color-primary);background:var(--el-bg-color);border:1px solid var(--el-border-color);border-radius:6px}.unified-search small{flex-basis:100%;overflow-wrap:anywhere;color:var(--el-text-color-secondary)}
.unified-mailbox{display:flex;flex-direction:column;min-height:0;height:100%;min-width:0;overflow:hidden;color:var(--el-text-color-primary)}.unified-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--el-border-color);flex-shrink:0}.unified-toolbar h1{font-size:18px;margin:0 auto 0 0;overflow-wrap:anywhere}.unified-columns{display:grid;grid-template-columns:minmax(240px,38%) minmax(0,1fr);flex:1;min-height:0}.message-list,.message-detail{overflow-y:auto;min-width:0;min-height:0;overscroll-behavior:contain}.message-list{border-right:1px solid var(--el-border-color)}.message-row{width:100%;border:0;border-radius:0;border-bottom:1px solid var(--el-border-color);padding:14px 16px;text-align:left;display:grid;gap:8px;line-height:1.45;overflow-wrap:anywhere}.message-row.unread{box-shadow:inset 3px 0 var(--el-color-primary)}.message-row.selected{background:var(--el-color-primary-light-9)}.message-row small,.message-meta,.privacy-note{font-size:12px;color:var(--el-text-color-secondary)}.row-top{display:flex;gap:10px;justify-content:space-between;align-items:start}.row-top time{font-size:11px;flex-shrink:0;font-weight:normal}.row-top strong{font-weight:inherit}.unread .row-top strong{font-weight:700}.message-detail{padding:16px 22px}.message-detail h2{font-size:22px;overflow-wrap:anywhere}.sender{overflow-wrap:anywhere}.detail-actions{display:flex;gap:8px;flex-wrap:wrap}.plain-body{white-space:pre-wrap;font:inherit;overflow-wrap:anywhere;line-height:1.6}.attachments{display:grid;gap:12px;margin-top:28px}.attachments a{color:var(--el-color-primary);overflow-wrap:anywhere}.empty{padding:20px;color:var(--el-text-color-secondary)}button{background:var(--el-bg-color);color:inherit;border:1px solid var(--el-border-color);border-radius:5px;padding:7px 10px;cursor:pointer}button:disabled{opacity:.5;cursor:default}.status-banner{margin:0;padding:10px 16px;background:var(--el-fill-color-light);font-size:13px;line-height:1.5}.status-banner button{margin-left:8px}.load-more{margin:15px}.message-row:hover{background:var(--el-fill-color-light)}[role=alert]{color:var(--el-color-danger)}
.attention-banner{background:var(--el-color-warning-light-9);color:var(--el-text-color-primary);border-bottom:1px solid var(--el-color-warning-light-7)}
.attention-banner button{background:transparent;border-color:var(--el-color-warning-light-5)}
.unified-toolbar button:last-child,.unified-search button[type=submit]{background:var(--el-color-primary);color:white;border-color:var(--el-color-primary)}
.message-detail h2{margin:24px 0 12px;line-height:1.4}
.message-meta{margin:8px 0 18px;overflow-wrap:anywhere}
.message-row{gap:5px;scroll-margin-block:8px}
.message-row .subject{font-size:14px}
.message-row.unread .subject{font-weight:600}
.message-row .row-top strong{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.message-row small{color:var(--el-text-color-regular)}
.message-row:focus-visible{outline:2px solid var(--el-color-primary);outline-offset:-2px}
@media(min-width:768px){
  .unified-toolbar h1:has(+ .result-count){margin-right:4px}
  .result-count{margin-right:auto;font-size:12px;color:var(--el-text-color-regular);font-variant-numeric:tabular-nums}
  .message-row{grid-template-columns:minmax(0,1fr) auto;gap:6px 8px;padding:13px 16px}
  .row-top,.subject{grid-column:1/-1}
  .row-top time{font-variant-numeric:tabular-nums;font-size:12px;color:var(--el-text-color-regular)}
  .row-origin{min-width:0;align-self:center}
  .row-state{align-self:start;justify-self:end;white-space:nowrap;font-size:11px;border-radius:4px;padding:1px 5px;background:var(--el-fill-color-light)}
  .message-row.selected{background:var(--el-color-primary-light-9)}
  .message-row.unread .row-top strong{color:var(--el-color-primary-dark-2)}
  .message-detail{padding:20px clamp(18px,2.1vw,42px)}
  .message-detail .plain-body{line-height:1.8}
  .message-meta{padding-bottom:16px;border-bottom:1px solid var(--el-border-color-lighter);color:var(--el-text-color-regular)}
}
@media(min-width:768px) and (max-width:1060px){
  .unified-columns{display:block}
  .message-list,.message-detail{height:100%;box-sizing:border-box}
  .message-detail,.show-detail .message-list{display:none}
  .show-detail .message-detail{display:block}
  .message-row .row-top{flex-wrap:nowrap}
  .message-row .row-top strong{flex:1}
}
@media(max-width:1000px){.unified-columns{grid-template-columns:minmax(220px,43%) minmax(0,1fr)}.row-top{flex-wrap:wrap}}
@media(max-width:767px){.unified-toolbar{padding:10px}.unified-toolbar h1{font-size:16px;width:100%}.unified-columns{display:block;position:relative}.message-list,.message-detail{height:100%;width:100%}.message-detail{display:none;padding:12px}.show-detail .message-detail{display:block}.show-detail .message-list{display:none}.message-detail h2{font-size:18px}}
</style>
