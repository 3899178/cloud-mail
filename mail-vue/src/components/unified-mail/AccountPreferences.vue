<template>
  <form class="preferences" @submit.prevent="save" @keydown.esc.stop.prevent="cancel">
    <label>私人备注
      <input ref="aliasInput" v-model="draft.alias" placeholder="如 教务通知" autocomplete="off" :disabled="busy" />
    </label>
    <label>分组
      <input v-model="draft.group" list="existing-mailbox-groups" placeholder="选择或新建分组" autocomplete="off" :disabled="busy" />
      <datalist id="existing-mailbox-groups"><option v-for="g in groups" :key="g" :value="g" /></datalist>
    </label>
    <label class="pin"><input type="checkbox" v-model="draft.pinned" :disabled="busy" />置顶此邮箱</label>
    <small>备注最多 40 字，分组最多 24 字。留空可清除。只有你能在邮箱列表看到这些设置，发件地址和发件名保持不变。</small>
    <small v-if="offline" role="status">当前无法保存。已保留输入，请刷新账号状态后再试。</small>
    <p v-if="message" role="alert">{{message}}</p>
    <div>
      <button v-if="conflict" type="button" :disabled="busy || offline" @click="reload">载入最新设置</button>
      <button v-else type="submit" :disabled="busy || offline">{{busy?'正在保存…':'保存设置'}}</button>
      <button type="button" :disabled="busy" @click="cancel">取消</button>
    </div>
  </form>
</template>
<script setup>
import { ref, onMounted, onBeforeUnmount } from 'vue'
import { useUnifiedStore } from '@/store/unified.js'
import { session } from '@/auth/session.js'
import { safeCode, bindingError } from './status.js'
const props=defineProps({account:Object,groups:Array,offline:Boolean})
const emit=defineEmits(['done'])
const store=useUnifiedStore(), aliasInput=ref(null)
const draft=ref({...props.account.preferences})
const busy=ref(false), message=ref(''), conflict=ref(false)
let disposed=false
onMounted(()=>aliasInput.value?.focus())
onBeforeUnmount(()=>{disposed=true})
function cancel(){if(!busy.value)emit('done',false)}
async function reload(){
  if(busy.value)return
  const lease=session.lease()
  busy.value=true
  await store.loadAccounts()
  if(!lease.current() || disposed)return
  busy.value=false
  const current=store.accounts.find(a=>a.id===props.account.id)
  if(!current?.preferences || store.accountsError){message.value='暂时无法读取最新设置，请稍后重试。';return}
  draft.value={...current.preferences}
  conflict.value=false
  message.value=''
  aliasInput.value?.focus()
}
async function save(){
  if(busy.value || props.offline || conflict.value)return
  const {alias,group,pinned,revision}=draft.value
  if([...alias.trim().normalize('NFC')].length>40 || [...group.trim().normalize('NFC')].length>24){
    message.value='备注最多 40 字，分组最多 24 字。';return
  }
  busy.value=true
  message.value=''
  const lease=session.lease()
  try{
    await store.savePreferences(props.account.id,{alias,group,pinned,revision})
    if(lease.current() && !disposed)emit('done',true)
  }catch(error){
    if(!lease.current() || disposed)return
    const code=safeCode(error)
    conflict.value=code==='CONFLICT'
    message.value=conflict.value?'其他窗口已修改设置。载入最新设置将替换本次输入。':
      code==='INVALID_INPUT'?'请检查备注和分组长度，避免使用控制字符。':bindingError(code)
  }finally{if(lease.current() && !disposed)busy.value=false}
}
</script>
<style scoped>
.preferences{display:flex;flex-wrap:wrap;align-items:end;gap:12px;margin-top:12px;padding:14px;border:1px solid var(--el-border-color);border-radius:8px;background:var(--el-bg-color)}
.preferences label{display:grid;gap:6px;flex:1 1 155px;min-width:0}
.preferences .pin{display:flex;align-items:center;flex:0 0 auto;padding:7px 0}
input:not([type=checkbox]),button{min-width:0;padding:8px;color:inherit;border:1px solid var(--el-border-color);border-radius:6px;background:var(--el-bg-color)}
small,p{flex-basis:100%;font-size:12px;line-height:1.6;color:var(--el-text-color-regular);margin:0}
p{color:var(--el-color-danger)}
button{cursor:pointer;margin-right:8px}
button:first-child{background:var(--el-color-primary);border-color:var(--el-color-primary);color:white}
button:disabled{opacity:.55;cursor:default}
</style>
