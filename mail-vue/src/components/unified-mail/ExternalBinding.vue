<template>
  <section class="external-binding">
    <div class="section-heading"><h2>外部邮箱</h2><button v-if="route.query.health==='attention'" @click="router.push('/unified')">← 返回邮件</button><button :disabled="busy || !!store.accountsError" @click="begin()">＋ 绑定邮箱</button><button :disabled="store.accountsLoading" @click="store.loadAccounts()">刷新状态</button></div>
    <p class="hint">绑定后仅同步新到达的正常邮件（含归档及规则分流）。服务商实际授权、连接和同步成功后才显示“已同步”。</p>
    <p v-if="store.accountsError" role="alert">{{accountRefreshNotice(store.accountsError)}}{{store.accountsReceivedAt?'上次读取于 '+absolute(store.accountsReceivedAt):'暂无历史记录'}}。</p>
    <p v-if="!store.accounts.length && !store.accountsError && !store.accountsLoading">尚未绑定外部邮箱。</p>

    <p v-if="error" role="alert">{{error}}</p><p v-if="notice" role="status">{{notice}}</p>
    <form ref="bindingForm" v-if="opened" class="binding-form" @submit.prevent="submit" autocomplete="off">
      <h3>{{editing?'更新授权':'绑定外部邮箱'}}</h3>
      <p v-if="editing && form.provider!=='proton' && form.authType!=='oauth' && !store.features.verifyReplacement" class="hint">当前服务会先保存新配置，再检查收信。填写错误可能中断收信，请核对后提交。</p>
      <label>服务商<select v-model="form.provider" :disabled="busy || !!editing" @change="changeProvider"><option v-for="p in providers" :key="p[0]" :value="p[0]">{{p[1]}}</option></select></label>
      <label>邮箱地址<input v-model.trim="form.address" :disabled="busy || !!editing" type="email" required maxlength="320" /></label>
      <p v-if="form.provider==='school'" class="hint">学校邮箱请使用学校公布的 IMAP/SMTP 主机和授权方式，不猜测服务器地址。</p>
      <label v-if="['gmail','outlook'].includes(form.provider)">授权方式<select v-model="form.authType" :disabled="busy" @change="resetConnection"><option value="oauth">官方 OAuth</option><option v-if="form.provider==='gmail'" value="password">应用专用密码</option></select></label>
      <p v-if="form.provider==='gmail' && form.authType==='oauth'" class="hint">官方授权需要本站配置 Google 应用。若授权无法启动，可切换到“应用专用密码”。</p>
      <p v-if="form.provider==='gmail' && form.authType==='password'" class="hint">请填写 Google 账号生成的应用专用密码，勿填写日常登录密码。</p>
      <template v-if="form.provider!=='proton' && form.authType!=='oauth'">
        <label>登录用户名（可选）<input :disabled="busy" v-model.trim="form.user" autocomplete="off" /></label>
        <label>授权码 / 应用专用密码<input :disabled="busy" v-model="form.password" type="password" autocomplete="new-password" required /></label>
        <label><input type="checkbox" v-model="form.manual" :disabled="busy || ['imap','school'].includes(form.provider)" />手动配置 IMAP / SMTP</label>
        <fieldset v-if="form.manual" :disabled="busy"><legend>TLS 加密连接</legend>
          <label>IMAP 主机<input v-model.trim="form.imapHost" required /></label><label>IMAP TLS 端口<input v-model.number="form.imapPort" type="number" min="1" max="65535" required /></label>
          <label>SMTP 主机<input v-model.trim="form.smtpHost" required /></label><label>SMTP 端口<input v-model.number="form.smtpPort" type="number" min="1" max="65535" required /></label>
          <label>SMTP 加密<select v-model="form.smtpTLS"><option value="implicit">TLS</option><option value="starttls">强制 STARTTLS</option></select></label>
        </fieldset>
      </template>
      <template v-if="form.provider==='proton'">
        <p class="hint">Proton 免费和付费账号均待实测。本站使用非官方开源客户端，登录信息会经本站服务器提交给 Proton。为持续收信，AWS 服务器会加密保存授权信息和邮箱解密密码。单密码模式下，解密密码与登录密码相同。</p>
        <label v-if="!challenge">Proton 登录密码<input :disabled="busy" v-model="form.password" type="password" autocomplete="new-password" required /></label>
        <label v-if="!challenge">独立邮箱密码（双密码账号可填）<input :disabled="busy" v-model="form.mailboxPassword" type="password" autocomplete="new-password" /></label>
        <label v-if="challenge?.step==='totp'">两步验证码<input :disabled="busy" v-model="form.code" inputmode="numeric" autocomplete="one-time-code" required /></label>
        <label v-if="challenge?.step==='mailbox-password'">邮箱解密密码<input :disabled="busy" v-model="form.mailboxPassword" type="password" autocomplete="new-password" required /></label>
      </template>
      <div class="actions"><button type="submit" :disabled="busy">{{busy?'处理中…':challenge?'继续验证':form.authType==='oauth'?'保存并前往官方授权':'保存并验证连接'}}</button><button type="button" @click="close">关闭并清除输入</button></div>
    </form>
    <div v-if="store.accounts.length" class="health-tools">
      <input type="search" aria-label="筛选账号" v-model="query" :placeholder="store.features.preferences?'搜索邮箱、服务商、备注或分组':'搜索邮箱或服务商'" />
      <select v-if="groups.length" v-model="group" aria-label="按分组筛选账号">
        <option :value="null">全部分组</option>
        <option v-for="name in groups" :key="name" :value="name">{{name}}</option>
        <option value="">未分组</option>
      </select>
      <button :aria-pressed="!onlyIssues && !query && group===null" @click="reset()">全部 {{store.accounts.length}}</button>
      <button :aria-pressed="onlyIssues && !category" :disabled="!!store.accountsError" @click="onlyIssues=true;category=null">需要处理 {{store.accountsError?'—':issues}}</button>
    </div>
    <div v-if="onlyIssues && !store.accountsError && store.accounts.length" class="issue-types" role="group" aria-label="按问题类型筛选账号">
      <button v-for="(label,key) in issueLabels" :key="key" :data-issue="key" :aria-pressed="category===key"
        @click="category=category===key?null:key">{{label}} {{counts[key]}}</button>
    </div>
    <p v-if="store.accounts.length && !rows.length">没有符合条件的账号</p>
    <div class="health-list">
      <article v-for="account in rows" :key="account.id" class="bound-account" :style="{'--identity':accountColor(account.id)}">
        <button :ref="el=>{if(el && account.id===selected)selectedSummary=el}" class="summary" :aria-expanded="selected===account.id" @click="selected=selected===account.id?null:account.id;removing=null">
          <strong class="account-title">
            <span v-if="account.preferences?.pinned" class="pin">置顶</span>
            <span v-if="account.preferences?.alias">{{account.preferences.alias}} · </span>
            {{account.address}} <small>{{account.provider}}</small>
            <span class="group" v-if="account.preferences?.group">{{account.preferences.group}}</span>
          </strong>
          <span :class="{attention:!store.accountsError && needsAttention(account,store.accountsObservedAt)}">{{store.accountsError?'状态待刷新':(needsAttention(account,store.accountsObservedAt)?'⚠ ':'')+accountStatus(account,store.accountsObservedAt)}}</span>
          <span v-if="store.accountsError">上次记录 · {{absolute(account.health?.lastSuccessAt)}}</span>
          <span v-else-if="account.health" :title="absolute(account.health.lastSuccessAt)">完整同步 · {{lastSuccess(account,store.accountsObservedAt)}}</span>
          <span v-else>同步时间未知</span>
          <span>{{selected===account.id?'收起 ↑':'诊断 ↓'}}</span>
        </button>
        <div v-show="selected===account.id" :aria-hidden="selected!==account.id" class="diagnosis">
          <p v-if="!store.accountsError && onlyIssues && selected===account.id && (category ? issueCategory(account,store.accountsObservedAt)!==category : !needsAttention(account,store.accountsObservedAt))" role="status">状态已变化，收起后将从当前筛选中移除。</p>
          <p>{{store.accountsError?'当前仅显示上次快照，请刷新状态后再操作。':diagnosis(account,store.accountsObservedAt)}}</p>
          <p v-if="account.health?.pendingMessageCount">有 {{account.health.pendingMessageCount}} 封邮件超出收录限制，仍保留在源邮箱。</p>
          <p v-if="account.health">上次完整同步 {{absolute(account.health.lastSuccessAt)}} · 上次尝试 {{absolute(account.health.lastAttemptAt)}}</p>
          <p v-if="!store.accountsError && retryState(account,store.accountsObservedAt)==='waiting'" class="retry-note">系统将自动重试，无需手动操作。最早自动重试时间 {{absolute(account.health.nextRetryAt)}}</p>
          <p v-else-if="!store.accountsError && retryState(account,store.accountsObservedAt)==='due'" class="retry-note">已到最早重试时间，尚未确认新结果。请刷新状态。</p>
          <p v-if="account.health?.lastFailureAt">上次失败 {{absolute(account.health.lastFailureAt)}} · 连续失败 {{account.health.failureCount}} 次</p>
          <div class="actions">
            <button v-if="account.preferences && store.features.preferences" :data-organize="account.id" :disabled="locked(account)" @click="organize(account,$event)">备注与分组</button>
            <button :disabled="locked(account) || account.status==='paused'" :data-reauth="account.id" @click="begin(account)">重新授权 / 更新凭据</button>
            <button :disabled="locked(account) || account.status==='needs-auth'" @click="act(account,account.status==='paused'?'resume':'connect')">{{account.status==='paused'?'恢复并验证':account.health?.pendingMessageCount?'重试收录超限邮件':'连接 / 重试同步'}}</button>
            <button :disabled="locked(account) || account.status==='paused'" @click="act(account,'pause')">暂停</button>
            <button :disabled="locked(account)" @click="removing=account.id">解绑</button>
            <span v-if="removing===account.id">保留源邮箱邮件，删除本站副本及凭据。<button :disabled="locked(account)" @click="act(account,'delete')">确认解绑</button><button @click="removing=null">取消</button></span>
          </div>
          <AccountPreferences v-if="account.preferences && organizing===account.id" :account="account" :groups="groups"
            :offline="!!store.accountsError || !store.features.preferences" @done="finishOrganizing(account,$event)" />
          <p v-if="!store.accountsError && results.get(account.id)" role="status">最近操作 · {{results.get(account.id)}}</p>
        </div>
      </article>
    </div>
  </section>
</template>
<script setup>
import { nextTick, reactive, ref, watch, onMounted, onBeforeUnmount } from 'vue'
import AccountPreferences from './AccountPreferences.vue'
import { useMailboxFilters } from './mailboxFilters.js'
import { useRoute, useRouter } from 'vue-router'
import { useUnifiedStore } from '@/store/unified.js'
import { useUserStore } from '@/store/user.js'
import { session } from '@/auth/session.js'
import { request } from '@/request/unified.js'
import { bindingError, accountColor, needsAttention, diagnosis, lastSuccess, accountStatus, safeCode, stale, issueCategory, retryState, accountRefreshNotice } from './status.js'
const store=useUnifiedStore()
const owner=useUserStore()
const opened=ref(false), editing=ref(null), challenge=ref(null), busy=ref(false), error=ref(''), notice=ref(''), removing=ref(null)
const route=useRoute(), router=useRouter()
const selected=ref(null), selectedSummary=ref(null), bindingForm=ref(null), organizing=ref(null)
const issueLabels={auth:'授权与验证',retry:'等待重试',paused:'已暂停',sync:'同步问题'}
const {query,group,groups,onlyIssues,issues,rows,reset,category,counts}=useMailboxFilters(store,route.query.health==='attention',selected)
const working=reactive(new Set()), results=reactive(new Map())
const locked=a=>!!store.accountsError || working.has(a.id) || editing.value?.id===a.id || organizing.value===a.id
const absolute=at=>at?new Date(at).toLocaleString('zh-CN',{timeZoneName:'short'}):'暂无记录'
let organizeTrigger
function organize(account,event){
  if(locked(account))return
  organizeTrigger=event.currentTarget
  removing.value=null
  organizing.value=account.id
  results.delete(account.id)
}
function finishOrganizing(account,saved){
  organizing.value=null
  if(saved){
    if(!rows.value.some(a=>a.id===account.id)){query.value='';group.value=null}
    results.set(account.id,'已保存个人设置')
  }
  const trigger=organizeTrigger
  organizeTrigger=null
  nextTick(()=>trigger?.focus())
}
watch(selected,()=>{organizing.value=null;organizeTrigger=null})
watch(rows,list=>{
  if(selected.value && !list.some(a=>a.id===selected.value)){selected.value=null;removing.value=null}
})
watch(()=>route.query.health,value=>reset(value==='attention'))
watch([onlyIssues,category],()=>{selected.value=null;removing.value=null})
const providers=[['gmail','Gmail'],['qq','QQ'],['outlook','Outlook'],['proton','Proton'],['icloud','iCloud'],['163','163'],['126','126'],['yeah','yeah'],['school','学校邮箱'],['imap','其他 IMAP']]
const defaults=()=>({provider:'gmail',address:'',authType:'oauth',password:'',mailboxPassword:'',code:'',user:'',manual:false,imapHost:'',imapPort:993,smtpHost:'',smtpPort:465,smtpTLS:'implicit'})
const form=reactive(defaults()); let generation=0, disposed=false
function clearSecrets(){
  form.password='';form.mailboxPassword='';form.code='';challenge.value=null
}
function resetConnection(){
  const {provider,address,authType}=form
  Object.assign(form,defaults(),{provider,address,authType,manual:['imap','school'].includes(provider)})
  challenge.value=null;error.value='';notice.value=''
}
function changeProvider(){
  form.authType=['gmail','outlook'].includes(form.provider)?'oauth':'password'
  resetConnection()
}
function close(){generation++;opened.value=false;editing.value=null;challenge.value=null;Object.assign(form,defaults());busy.value=false}
function begin(account){
  if(busy.value || (account && (locked(account) || account.status==='paused')))return
  nextTick(()=>bindingForm.value?.scrollIntoView?.({block:'nearest'}))
  close();error.value='';notice.value='';opened.value=true;if(account){editing.value=account;form.provider=account.provider;form.address=account.address;changeProvider()}}
watch(()=>owner.user.email,()=>{
  reset();selected.value=null;organizing.value=null;working.clear();results.clear()
  close();error.value='';notice.value='';removing.value=null},{flush:'sync'})
function credentials(){
  if(form.authType==='oauth')return {authType:'oauth'}
  const result={authType:'password',password:form.password}
  if(form.user)result.user=form.user
  if(form.manual)result.config={
    imap:{host:form.imapHost,port:form.imapPort,secure:true},
    smtp:{host:form.smtpHost,port:form.smtpPort,...(form.smtpTLS==='starttls'?{requireTLS:true}:{secure:true})}
  }
  return result
}
function actionResult(account){
  return accountStatus(account)+(account.errorCode?' · '+diagnosis(account):'')
}
async function submit(){
  if(busy.value)return
  if(challenge.value?.step==='totp' && !/^[0-9]{6,8}$/.test(form.code)){
    error.value='请输入 6 至 8 位数字验证码'
    return
  }
  const {provider,authType}=form
  const lease=session.lease(), run=generation
  const current=()=>lease.current()&&run===generation&&!disposed
  const check=()=>{lease.assertCurrent();if(!current())throw Object.assign(new Error(),{code:'STALE_SESSION'})}
  busy.value=true;error.value='';notice.value=''
  const verifyReplacement=store.features.verifyReplacement
  let replacing=false, saved=false
  try{
    let account=editing.value
    if(!account){const data=await request('/external/accounts',{method:'POST',body:{provider,address:form.address,...(provider==='proton'?{}:{credentials:credentials()})},signal:lease.signal});check();account=data.account;editing.value=account}
    else if(provider!=='proton' && authType!=='oauth'){
      replacing=true
      await request(`/external/accounts/${encodeURIComponent(account.id)}/credentials`,{method:'PUT',body:credentials(),signal:lease.signal})
      check()
      saved=true
    }
    if(provider==='proton'){
      const body=challenge.value?{state:challenge.value.state,...(challenge.value.step==='totp'?{code:form.code}:{mailboxPassword:form.mailboxPassword})}:{password:form.password,...(form.mailboxPassword?{mailboxPassword:form.mailboxPassword}:{})}
      const result=await request(`/external/accounts/${encodeURIComponent(account.id)}/proton/${challenge.value?'complete':'start'}`,{method:'POST',body,signal:lease.signal});check();form.password='';form.mailboxPassword='';form.code=''
      if(['totp','mailbox-password'].includes(result.step)){challenge.value=result;notice.value='请完成下一步验证（五分钟内有效）';await store.loadAccounts();return}
      challenge.value=null
      if(result.step!=='ready'){notice.value=result.step==='manual-verification'?'需要在 Proton 官方完成手动验证，再重新开始授权。':'服务商要求的验证方式尚不支持，授权未完成。';close();await store.loadAccounts();return}
    }
    if(authType==='oauth' && provider!=='proton'){
      const result=await request(`/external/accounts/${encodeURIComponent(account.id)}/oauth/start`,{method:'POST',signal:lease.signal});check()
      const url=new URL(result.authorizationUrl)
      const origin=provider==='gmail'?'https://accounts.google.com':'https://login.microsoftonline.com'
      if(url.origin!==origin||url.username||url.password)throw Object.assign(new Error(),{code:'INVALID_AUTHORIZATION_URL'})
      close();window.location.assign(url.href);return
    }
    form.password='';form.mailboxPassword='';form.code=''
    const data=await request(`/external/accounts/${encodeURIComponent(account.id)}/connect`,{method:'POST',signal:lease.signal});check()
    notice.value=actionResult(data.account)
    close();await store.loadAccounts()
  }catch(e){
    if(current()&&!stale(e)){
      const code=safeCode(e)
      clearSecrets()
      if(saved){
        close()
        error.value='新配置已保存，同步结果待确认。请刷新账号状态。'
        await store.loadAccounts()
      }else if(replacing && (!verifyReplacement || !store.features.verifyReplacement)){
        error.value=bindingError(code)+' 新配置是否已保存尚未确认，请核对收信状态。'
      }else if(replacing && code==='AUTH_REQUIRED'){
        error.value='收信或发信登录未通过，本次未替换原配置。请核对授权码和登录用户名。'
      }else if(replacing && code==='SYNC_FAILED'){
        error.value='未能验证收发连接，本次未替换原配置。请核对服务器设置或稍后再试。'
      }else error.value=bindingError(code)
    }
  }
  finally{if(current())busy.value=false}
}
async function act(account,action){
  if(locked(account))return
  const lease=session.lease(), id=account.id, ownerEmail=owner.user.email
  const current=()=>lease.current()&&!disposed&&owner.user.email===ownerEmail
  working.add(id)
  results.set(id,'处理中…')
  try {
    const data=await request('/external/accounts/'+encodeURIComponent(id)+(action==='delete'?'':'/'+action),{
      method:action==='delete'?'DELETE':'POST',signal:lease.signal,
      ...(action==='connect' && account.health?.pendingMessageCount ? {body:{retryOversized:true}} : {})
    })
    if(!current())return
    if(action==='delete'){
      results.delete(id)
      notice.value=account.address+' 已解绑'
      store.forgetAccount(id)
    }else results.set(id,actionResult(data.account))
    if(removing.value===id)removing.value=null
    await store.loadAccounts()
  }catch(e){
    if(current()&&!stale(e))results.set(id,bindingError(safeCode(e)))
  }finally{if(current())working.delete(id)}
}
onMounted(()=>{
  const target=store.readingPosition?.targetId
  if(route.query.health==='attention' && target && !store.accountsError && rows.value.some(a=>a.id===target)){
    selected.value=target
    nextTick(()=>{
      if(disposed || selected.value!==target)return
      selectedSummary.value?.focus({preventScroll:true})
      selectedSummary.value?.scrollIntoView?.({block:'nearest'})
    })
  }
  if(!store.accountsLoading)store.loadAccounts()
  const {externalOAuth,...query}=route.query
  if(!externalOAuth)return
  // URL parameters are hints only. The account list is authoritative.
  if(externalOAuth==='cancelled')notice.value='官方授权未完成。如需继续，请重新发起授权。'
  if(externalOAuth==='refused')error.value='官方授权或收发登录未通过。请核对登录账号和邮箱权限后重新授权。'
  if(externalOAuth==='attention')notice.value='请核对下方邮箱的同步状态。请勿刷新或重复打开授权回调链接。'
  router.replace({query,hash:route.hash})
})
onBeforeUnmount(()=>{disposed=true;close()})
defineExpose({begin})
</script>
<style scoped>
.external-binding{min-width:0}.section-heading,.actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.section-heading h2{font-size:18px;margin-right:4px}.bound-account{border:1px solid var(--el-border-color);padding:12px;border-radius:8px;display:grid;gap:8px;margin:10px 0;overflow-wrap:anywhere}.hint{font-size:13px;color:var(--el-text-color-secondary);line-height:1.6}.binding-form{display:grid;gap:14px;border:1px solid var(--el-border-color);border-radius:8px;padding:16px}.binding-form label{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.binding-form input:not([type=checkbox]),select{flex:1;min-width:100px;max-width:100%;padding:8px;background:var(--el-bg-color);color:var(--el-text-color-primary);border:1px solid var(--el-border-color);border-radius:5px}fieldset{display:grid;gap:10px;min-width:0}button{padding:7px 10px;cursor:pointer;background:var(--el-fill-color-light);color:var(--el-text-color-primary);border:1px solid var(--el-border-color);border-radius:5px}button:disabled{opacity:.5;cursor:wait}[role=alert]{color:var(--el-color-danger)}
.health-tools{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0}
.health-tools select{flex:0 1 auto;max-width:15em;color:inherit}
.account-title{min-width:0;overflow-wrap:anywhere;line-height:1.65}
.account-title .group,.account-title .pin{display:inline-block;font-weight:500;font-size:12px;border-radius:4px;padding:0 5px;background:var(--el-fill-color);color:var(--el-text-color-regular)}
.account-title .pin{background:var(--el-color-primary-light-9);color:var(--el-color-primary);margin-right:5px}
.health-tools input{min-width:140px;flex:1;padding:8px 12px;border:1px solid var(--el-border-color);border-radius:6px;color:inherit;background:var(--el-bg-color)}
.issue-types{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 12px}
.issue-types button{font-size:13px;font-variant-numeric:tabular-nums;background:var(--el-bg-color)}
.issue-types button[aria-pressed=true],.health-tools button[aria-pressed=true]{color:var(--el-color-primary);background:var(--el-color-primary-light-9);border-color:currentColor}
.health-list{max-height:58vh;overflow:auto}
.bound-account{margin:0;padding:0;border:0;border-bottom:1px solid var(--el-border-color-lighter);border-radius:0;display:block}
.summary{border:0;border-left:4px solid var(--identity);border-radius:0;display:grid;align-items:center;gap:10px;grid-template-columns:minmax(0,1fr) 9em 15em 5em;text-align:left;width:100%;background:transparent;padding:14px;font-size:13px}
.summary small{color:var(--el-text-color-secondary)}
.summary:hover,.summary[aria-expanded=true]{background:var(--el-fill-color-light)}
.attention{color:var(--el-color-warning-dark-2);font-weight:600}
.diagnosis{padding:12px 18px 16px;font-size:13px;line-height:1.65;background:var(--el-fill-color-lighter)}
.diagnosis .actions{margin-top:10px}
.retry-note{margin-top:6px;padding:6px 10px;border-inline-start:3px solid var(--el-color-primary);background:var(--el-color-primary-light-9)}
@media(max-width:1200px){.summary{grid-template-columns:minmax(0,1fr) 9em}}
</style>
