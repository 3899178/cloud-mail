<template>
  <dialog ref="dialog" class="sender-picker" aria-labelledby="choose-sender" @cancel.prevent="close" @keydown.esc.stop.prevent="close">
    <section v-if="visible">
      <header>
        <h2 id="choose-sender">选择发件邮箱</h2>
        <button type="button" data-cancel-sender @click="close">取消</button>
      </header>
      <input ref="search" v-model="query" type="search" data-sender-search aria-label="查找发件邮箱"
        placeholder="搜索地址、备注、分组或服务商" autocomplete="off" />
      <p v-if="error" role="alert">{{error}}</p>
      <p v-if="store.accountsError" role="alert">外部邮箱状态未更新。<button @click="store.loadAccounts()">重试</button></p>
      <p v-if="localFailed" role="alert">本地地址未全部加载。<button @click="loadLocal">重试</button></p>
      <div class="choices">
        <button v-for="row in rows" :key="row.key" :data-sender="row.key" type="button"
          :style="{'--identity':accountColor(row.external?row.account.id:row.account.accountId)}" :disabled="row.disabled" @click="choose(row)">
          <span><strong>{{row.address}}</strong><small>{{row.label}}</small></span>
          <small>{{row.note}}</small>
        </button>
        <p v-if="loading || store.accountsLoading" role="status">正在读取发件邮箱…</p>
        <p v-else-if="!rows.length" role="status">{{query.trim()?'没有匹配的发件邮箱':'暂无可选发件邮箱'}}</p>
      </div>
    </section>
  </dialog>
</template>

<script setup>
import {computed, nextTick, onBeforeUnmount, ref, watch} from 'vue'
import {useUiStore} from '@/store/ui.js'
import {useUnifiedStore} from '@/store/unified.js'
import {useUserStore} from '@/store/user.js'
import {hasPerm} from '@/perm/perm.js'
import {request} from '@/request/unified.js'
import {session} from '@/auth/session.js'
import {accountColor, accountStatus} from './status.js'
import {canChooseSender, pinnedFirst} from './mailboxFilters.js'

const props=defineProps({busy:Boolean})
const store=useUnifiedStore(), owner=useUserStore(), ui=useUiStore()
const dialog=ref(null), search=ref(null), visible=ref(false), query=ref(''), error=ref('')
const local=ref([]), loading=ref(false), localFailed=ref(false)
let lease, controller
const rows=computed(()=>{
  if(!visible.value)return []
  const external=pinnedFirst(store.accounts).map(a=>({
    key:'external:'+a.id, address:a.address, account:a, external:true,
    label:[a.provider,a.preferences?.alias,a.preferences?.group].filter(Boolean).join(' · '),
    note:store.accountsError?'状态待刷新':'收信 · '+accountStatus(a,store.accountsObservedAt),
    disabled:!!store.accountsError || !canChooseSender(a)
  }))
  const locals=hasPerm('email:send')?local.value.map(a=>({
    key:'local:'+a.accountId, address:a.email, account:a,
    label:a.name || 'Cloud Mail', note:'本地邮箱'
  })):[]
  const needle=query.value.trim().normalize('NFC').toLowerCase()
  const selected=store.selection.source==='external'?'external:'+store.selection.accountId:null
  return [...locals,...external].sort((a,b)=>Number(b.key===selected)-Number(a.key===selected)).filter(row=>[row.address,row.label,row.note]
    .some(text=>text?.normalize('NFC').toLowerCase().includes(needle)))
})

async function loadLocal(){
  if(!hasPerm('email:send') || !lease?.current() || loading.value)return
  const user=owner.user
  if(!hasPerm('account:query')){
    local.value=user.account?.accountId && user.email?[{accountId:user.account.accountId,email:user.email,name:user.name}]:[]
    return
  }
  const signal=controller.signal
  loading.value=true
  localFailed.value=false
  local.value=[]
  const accounts=new Map()
  let accountId=0,lastSort
  try {
    for(let page=0; page<100; page++){
      const result=await request('/account/list',{query:{accountId,size:30,lastSort},signal})
      if(signal.aborted)return
      if(!Array.isArray(result))throw new Error()
      for(const row of result){
        if(!row?.accountId || !row.email)throw new Error()
        accounts.set(row.accountId,row)
      }
      local.value=[...accounts.values()]
      if(result.length<30)return
      const last=result.at(-1)
      if(last.accountId===accountId && last.sort===lastSort)break
      accountId=last.accountId
      lastSort=last.sort
    }
    localFailed.value=true
  }catch{
    if(!signal.aborted)localFailed.value=true
  }finally{
    if(!signal.aborted)loading.value=false
  }
}
function open(){
  if(visible.value || props.busy || !session.authenticated)return
  lease=session.lease()
  lease.signal.addEventListener('abort',close,{once:true})
  controller=new AbortController()
  visible.value=true
  ui.asideShow=false
  loadLocal()
  const current=lease
  nextTick(()=>{
    if(!visible.value || current!==lease || !dialog.value)return
    dialog.value.showModal()
    search.value.focus()
  })
}
function close(){
  lease?.signal.removeEventListener('abort',close)
  lease=null
  controller?.abort()
  if(dialog.value?.open)dialog.value.close()
  visible.value=false
  query.value=error.value=''
  loading.value=localFailed.value=false
  local.value=[]
}
function choose(row){
  if(!lease?.current() || props.busy)return close()
  const current=rows.value.find(item=>item.key===row.key && item.address===row.address)
  if(!current || current.disabled){error.value='邮箱状态已变化，请重新选择。';return}
  const opened=current.external ? ui.externalComposerRef?.openFrom(current.account.id)
    : ui.writerRef?.openFrom(current.account)
  if(opened)close()
  else error.value='编辑器正在加载或已有邮件在编辑、发送中，请稍后重试。'
}
watch(()=>owner.user.email,close,{flush:'sync'})
onBeforeUnmount(close)
defineExpose({open})
</script>

<style scoped>
.sender-picker{padding:0;width:min(520px,90vw);border:1px solid var(--el-border-color);border-radius:14px;background:var(--el-bg-color);color:var(--el-text-color-primary);box-shadow:var(--el-box-shadow);margin:auto}
.sender-picker::backdrop{background:#172b4555}
section{display:grid;grid-template-rows:auto auto;gap:12px;padding:20px;max-height:80vh;overflow:auto}
header,button{display:flex;align-items:center;justify-content:space-between;gap:12px}
h2{font-size:19px;margin:0}
input,button{font:inherit;font-size:14px;color:inherit;background:var(--el-bg-color);border:1px solid var(--el-border-color);border-radius:7px;padding:10px;min-width:0}
button{cursor:pointer;text-align:left}
button:disabled{cursor:not-allowed;color:var(--el-text-color-secondary)}
button:enabled:hover{background:var(--el-color-primary-light-9)}
:is(input,button):focus-visible{outline:2px solid var(--el-color-primary);outline-offset:-2px}
.choices{display:flex;flex-direction:column;overflow-y:auto;min-height:0;max-height:48vh;gap:6px}
.choices button{border-left:4px solid var(--identity);flex-shrink:0}
span{display:grid;gap:5px;overflow-wrap:anywhere;min-width:0}
small,p{font-size:13px;color:var(--el-text-color-regular);margin:0}
button>small{flex-shrink:0}
</style>
