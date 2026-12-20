<template>
  <aside class="mailbox-sidebar" :class="{'is-expanded':expanded}" aria-label="邮箱侧栏">
    <nav class="mailbox-rail" aria-label="邮箱导航">
      <button aria-label="展开邮箱列表" :aria-expanded="expanded" @click="expanded=!expanded">☰</button>
      <button title="全部邮箱" aria-label="全部邮箱" @click="expandOrSelect('all')">▦</button>
      <button title="本地邮箱" aria-label="本地邮箱" @click="expandOrLocal">✉</button>
      <button aria-label="绑定外部邮箱" title="绑定外部邮箱" @click="manage">＋</button>
      <button aria-label="原有功能菜单" title="原有功能菜单" @click="ui.asideShow=!ui.asideShow">⋯</button>
      <button v-if="route.name==='unified' || hasPerm('email:send')" aria-label="写信" title="写信" @click="compose">✎</button>
    </nav>
    <section data-mailbox-panel class="mailbox-panel">
      <div class="mailbox-heading"><strong>邮箱</strong><button aria-label="收起邮箱列表" @click="expanded=false">‹</button></div>
      <button data-select-all class="all-mailboxes" :class="{selected:route.name==='unified' && store.selection.source==='all'}" @click="choose('all')">▦ 全部邮箱 <small>正常邮件 · 含归档</small></button>
      <div class="local-heading"><span>Cloud Mail 本地邮箱</span><button @click="localInbox">原收件箱</button></div>
      <Account v-if="hasPerm('account:query')" class="local-accounts" @select="localChosen" @accounts="store.localAccounts=$event" />
      <button v-else class="primary-account" @click="localInbox">{{user.user.email}}</button>
      <section class="external-accounts" aria-label="外部邮箱列表">
        <div class="local-heading"><strong>外部邮箱 · {{store.accounts.length}}</strong><button @click="manage">＋ 绑定 / 管理</button></div>
        <div class="filter">
          <input v-model="query" type="search" :placeholder="store.features.preferences?'查找邮箱或备注':'查找邮箱或服务商'" aria-label="查找外部邮箱" />
          <button :aria-pressed="issuesOnly" :class="{selected:issuesOnly}" :disabled="!!store.accountsError" @click="issuesOnly=!issuesOnly">需处理 {{store.accountsError?'—':issues}}</button>
          <select v-if="groups.length" v-model="group" aria-label="按分组筛选外部邮箱">
            <option :value="null">全部分组</option>
            <option v-for="name in groups" :key="name" :value="name">{{name}}</option>
            <option value="">未分组</option>
          </select>
        </div>
        <p v-if="store.accountsLoading && !store.accounts.length" role="status">正在读取状态…</p>
        <p v-if="store.accountsError" role="alert">{{accountRefreshNotice(store.accountsError)}}<button :disabled="store.accountsLoading" @click="store.loadAccounts()">重试</button></p>
        <p v-if="!store.accounts.length && !store.accountsError && !store.accountsLoading" class="muted">尚未绑定外部邮箱</p>
        <p v-if="!filtered.length && store.accounts.length">没有符合条件的账号 <button @click="reset()">清除筛选</button></p>
        <button v-for="account in filtered" :style="{'--identity':accountColor(account.id)}" :key="account.id" class="external-account" :class="{selected:route.name==='unified' && store.selection.source==='external' && store.selection.accountId===account.id}" @click="choose('external',account.id)">
          <strong v-if="account.preferences?.alias || account.preferences?.pinned || account.preferences?.group" class="identity">
            <span v-if="account.preferences.pinned" class="pin">置顶</span>
            {{account.preferences.alias}}
            <span v-if="account.preferences.group" class="group">{{account.preferences.group}}</span>
          </strong>
          <span class="address">{{account.address}}</span>
          <small :class="{warning:!store.accountsError && needsAttention(account,store.accountsObservedAt)}">{{account.provider}} · {{store.accountsError?'状态待刷新':(needsAttention(account,store.accountsObservedAt)?'⚠ ':'')+accountStatus(account,store.accountsObservedAt)}}</small>
        </button>
      </section>
    </section>
    <button v-if="expanded" class="phone-backdrop" aria-label="关闭邮箱展开层" @click="expanded=false"></button>
    <section v-if="ui.asideShow" class="feature-drawer" aria-label="原有功能菜单"><button class="close-features" @click="ui.asideShow=false">关闭菜单 ×</button><Aside /></section>
  </aside>
</template>
<script setup>
import {ref,watch,onMounted,onBeforeUnmount} from 'vue'
import {useMailboxFilters} from '@/components/unified-mail/mailboxFilters.js'
import {useRoute,useRouter} from 'vue-router'
import Account from '@/layout/account/index.vue'
import Aside from '@/layout/aside/index.vue'
import {useUnifiedStore} from '@/store/unified.js'
import {useUserStore} from '@/store/user.js'
import {useUiStore} from '@/store/ui.js'
import {hasPerm} from '@/perm/perm.js'
import {accountStatus,needsAttention,accountColor,accountRefreshNotice} from '@/components/unified-mail/status.js'
const store=useUnifiedStore(),user=useUserStore(),ui=useUiStore(),router=useRouter(),route=useRoute()
const expanded=ref(false)
const {query,group,groups,onlyIssues:issuesOnly,issues,rows:filtered,reset}=useMailboxFilters(store)
watch(()=>user.user.email,()=>{reset();expanded.value=false})
function choose(source,id=null){
  if(store.selection.source!==source || store.selection.accountId!==id)store.select(source,id)
  else if(route.name==='unified' && !store.loading)store.load({refresh:true})
  expanded.value=false
  router.push('/unified')
}
function expandOrSelect(source,id=null){if(window.innerWidth<768&&!expanded.value){expanded.value=true;return}choose(source,id)}
function expandOrLocal(){if(window.innerWidth<768&&!expanded.value){expanded.value=true;return}localInbox()}
function localInbox(){store.select('cloud-mail');expanded.value=false;router.push('/inbox')}
function localChosen(){localInbox()}
function manage(){expanded.value=false;router.push('/settings#external-mailboxes')}
function compose(){ui.startCompose(route.name)}
let timer
function offline(){store.invalidateAccounts()}
function restored(event){if(event.persisted)poll()}
function poll(){
  if(document.hidden)return
  if(navigator.onLine===false){offline();return}
  if(store.accountsLoading)return
  // Only expire the local snapshot here. Remote sync age uses server time.
  if(!store.accountsError && store.accountsReceivedAt && Date.now()-store.accountsReceivedAt>=30000)
    store.invalidateAccounts('STATUS_STALE')
  store.loadAccounts()
}
onMounted(()=>{
  ui.asideShow=false
  poll()
  timer=setInterval(poll,10000)
  document.addEventListener('visibilitychange',poll)
  window.addEventListener('offline',offline)
  window.addEventListener('online',poll)
  window.addEventListener('pageshow',restored)
})
onBeforeUnmount(()=>{
  clearInterval(timer)
  document.removeEventListener('visibilitychange',poll)
  window.removeEventListener('offline',offline)
  window.removeEventListener('online',poll)
  window.removeEventListener('pageshow',restored)
})
</script>
<style scoped>
.mailbox-sidebar{position:relative;flex:0 0 336px;width:336px;display:flex;height:100%;min-height:0;background:var(--el-bg-color);border-right:1px solid var(--el-border-color);z-index:20}.mailbox-rail{width:56px;flex-shrink:0;display:flex;flex-direction:column;gap:5px;overflow-y:auto;align-items:center;padding:10px 0;background:var(--aside-backgound,#25344d)}.mailbox-rail button{width:40px;min-height:40px;padding:0;border:0;background:transparent;color:#fff;font-size:21px;cursor:pointer;border-radius:8px}.mailbox-rail button:hover{background:#ffffff20}.mailbox-panel{width:280px;min-height:0;display:flex;flex-direction:column;overflow:hidden}.mailbox-heading,.local-heading{display:flex;align-items:center;justify-content:space-between;gap:5px;padding:10px;font-size:13px}.mailbox-heading{font-size:17px}.mailbox-heading>button{display:none}.all-mailboxes{margin:0 10px 8px;text-align:left;padding:12px;display:grid;gap:6px}.all-mailboxes small,.muted{color:var(--el-text-color-secondary);font-size:12px}.local-accounts{flex:1;min-height:140px;height:auto!important}.external-accounts{max-height:38%;overflow-y:auto;flex-shrink:0;border-top:1px solid var(--el-border-color);padding-bottom:5px}.external-accounts p{font-size:12px;margin:10px}.external-account{display:grid;width:calc(100% - 20px);margin:5px 10px;padding:9px;text-align:left;gap:6px}.address{overflow-wrap:anywhere}.external-account small{font-size:11px;line-height:1.5;color:var(--el-text-color-secondary)}button{cursor:pointer;color:var(--el-text-color-primary);border:1px solid var(--el-border-color);border-radius:6px;background:var(--el-bg-color)}.selected{border-color:var(--el-color-primary);background:var(--el-color-primary-light-9)}.phone-backdrop{display:none}.feature-drawer{position:absolute;left:56px;top:0;bottom:0;width:280px;background:var(--aside-backgound,#25344d);z-index:30;display:flex;flex-direction:column;box-shadow:var(--el-box-shadow)}.feature-drawer :deep(.scroll){min-height:0;flex:1}.close-features{margin:10px;padding:8px}.primary-account{padding:12px;margin:10px}
@media(max-width:767px){.mailbox-sidebar{width:56px;flex-basis:56px}.mailbox-panel{position:absolute;left:56px;top:0;bottom:0;background:var(--el-bg-color);width:min(300px,calc(100vw - 76px));visibility:hidden;pointer-events:none;z-index:22;box-shadow:var(--el-box-shadow)}.is-expanded .mailbox-panel{visibility:visible;pointer-events:auto}.mailbox-heading>button{display:block}.phone-backdrop{display:block;position:fixed;top:0;bottom:0;left:56px;right:0;background:#0006;border:0;border-radius:0;z-index:21}.feature-drawer{position:fixed;left:56px;width:min(280px,calc(100vw - 56px))}.local-accounts{min-height:120px}}
.filter{display:flex;gap:6px;padding:0 10px 8px}.filter input{min-width:0;flex:1;border-radius:6px;border:1px solid var(--el-border-color);background:var(--el-fill-color-light);color:inherit;padding:7px}.filter button{font-size:12px;padding:6px;white-space:nowrap}
.external-account small{color:var(--el-text-color-regular)}
.filter{flex-wrap:wrap}
.filter select{flex-basis:100%;min-width:0;max-width:100%;background:var(--el-bg-color);color:inherit;padding:5px;border-radius:6px;border:1px solid var(--el-border-color)}
.external-account{grid-template-columns:minmax(0,1fr)}
.identity{display:flex;align-items:center;gap:5px;overflow-wrap:anywhere;font-size:13px}
.identity span{font-weight:500;font-size:11px;border-radius:4px;padding:2px 5px}
.identity .group{margin-left:auto;background:var(--el-fill-color);color:var(--el-text-color-regular);max-width:50%}
.identity .pin{white-space:nowrap;background:var(--el-color-primary-light-9);color:var(--el-color-primary)}
.external-account small.warning{color:var(--el-color-warning-dark-2);font-weight:600}
@media(min-width:768px){
  .mailbox-sidebar{width:clamp(298px,23vw,336px);flex-basis:clamp(298px,23vw,336px)}
  .mailbox-panel{width:auto;flex:1;min-width:0}
  .mailbox-rail button:first-child{display:none}
  .local-accounts{flex:0 1 27%;min-height:116px}
  .external-accounts{flex:1;min-height:0;max-height:none}
  .external-accounts .local-heading,.filter{position:sticky;background:var(--el-bg-color);top:0;z-index:1}
  .external-accounts .local-heading{height:42px;box-sizing:border-box}
  .filter{top:42px}
  .external-account{border:0;border-left:4px solid var(--identity);gap:2px;font-size:13px;margin:3px 10px}
  .external-account:hover{background:var(--el-fill-color)}
  .external-account.selected{background:var(--el-color-primary-light-9)}
  button:focus-visible{outline:2px solid var(--el-color-primary)}
}
</style>
