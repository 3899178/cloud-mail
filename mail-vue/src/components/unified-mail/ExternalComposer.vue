<template>
  <div v-if="opened" class="composer-shade"><section class="external-composer" role="dialog" aria-label="外部邮箱写信" aria-modal="true">
    <header><h2>{{kind==='reply'?'回复':kind==='forward'?'转发':'写信'}} · 外部邮箱</h2><button @click="close">关闭 ×</button></header>
    <p class="hint">外部草稿仅保留在本次打开的页面内存中。发送状态不确定时请检查源邮箱，不会自动重发。</p>
    <form @submit.prevent="send">
      <label>发件邮箱<select v-model="form.accountId" required :disabled="locked || !!sourceMessage || uploads.length>0" @change="error=''"><option disabled value="">请选择发件邮箱</option><option v-for="account in senderOptions" :key="account.id" :value="account.id">{{account.address}} · {{account.preferences?.alias ? account.preferences.alias+' · ' : ''}}{{store.accountsError?'状态待刷新':accountStatus(account,store.accountsObservedAt)}}</option></select></label>
      <p v-if="fromPicker && !sender" role="alert">发件邮箱状态已变化，请刷新账号状态或重新选择发件邮箱。</p>
      <p class="hint" v-if="uploads.length">附件已绑定当前发件邮箱。如需切换，请先移除附件。</p>
      <p class="hint" v-if="kind==='reply'">{{replyHint}}</p>
      <label>收件人<input ref="recipient" v-model="form.to" required placeholder="多个地址以逗号分隔" :disabled="locked" /></label>
      <label>抄送<input v-model="form.cc" :disabled="locked" /></label><label>密送<input v-model="form.bcc" :disabled="locked" /></label>
      <label>主题<input v-model="form.subject" :disabled="locked" /></label>
      <label>正文<textarea v-model="form.text" rows="10" :disabled="locked"></textarea></label>
      <fieldset v-if="sourceMessage?.attachments?.length"><legend>源邮件原附件</legend><label v-for="att in sourceMessage.attachments" :key="att.id"><input v-model="form.attachmentIds" :value="att.id" type="checkbox" :disabled="locked" />{{att.filename}} · {{att.size}} bytes</label></fieldset>
      <label>添加文件（每个 ≤25 MiB，合计最多 10 个）<input type="file" multiple :disabled="locked || !sender" @change="chooseFiles" /></label>
      <div v-for="upload in uploads" :key="upload.key" class="upload-row"><span>{{upload.filename}} · {{phaseLabel(upload.phase)}} {{upload.percent}}% {{upload.error}}</span><button type="button" :disabled="locked" @click="cancelUpload(upload)">{{upload.phase==='ready'?'移除':'取消'}}</button></div>
      <div class="review" v-if="!operation">
        <strong>{{sender?.address || '尚未选择发件邮箱'}}</strong>
        <span>收件人　{{body.message.to.join('，') || '未填写'}}</span>
        <span v-if="body.message.cc.length">抄送　{{body.message.cc.join('，')}}</span>
        <span v-if="body.message.bcc.length">密送　{{body.message.bcc.join('，')}}</span>
        <span v-if="remaining<0" role="alert">发送请求超出限制 {{-remaining}} 字节，请缩短正文或改用附件。</span>
        <span v-else-if="remaining<8192">发送请求还可使用 {{remaining}} 字节</span>
      </div>
      <p v-if="error" role="alert">{{error}}</p>
      <p v-if="operation" role="status">{{operationStatus(operation)}} {{operation.errorCode}}</p>
      <div class="actions"><button type="submit" :disabled="locked || uploading || !sender || remaining<0">发送</button><button v-if="operation && (operation.id || lookupByRequest) && !['succeeded','failed'].includes(operation.state)" type="button" @click="checkOperation">查询原发送结果</button><button v-if="operation?.state==='failed'" type="button" @click="newAttempt">开始新的发送尝试</button></div>
    </form>
    <div v-if="confirmClose" class="discard-confirm">{{sending || ['queued','running','uncertain'].includes(operation?.state)?'关闭不能撤回已提交的邮件。请在操作记录中核对结果，切勿重复发送。':'关闭将丢弃当前外部草稿并取消未使用的附件。'}}<button @click="discard">确认关闭</button><button @click="confirmClose=false">继续编辑</button></div>
  </section></div>
</template>
<script setup>
import { pinnedFirst, canChooseSender } from './mailboxFilters.js'
import {gatewayJsonLimit} from '../../../../shared/unified-mail/index.mjs'
import {whenVisibleAfter} from '@/components/unified-mail/visible-delay.js'
import {computed,nextTick,onBeforeUnmount,reactive,ref,markRaw,watch} from 'vue'
import {useUnifiedStore} from '@/store/unified.js'
import {useUserStore} from '@/store/user.js'
import {session} from '@/auth/session.js'
import {request} from '@/request/unified.js'
import {stageFile} from '@/utils/external-upload.js'
import {accountStatus,operationStatus,safeCode,stale} from './status.js'
import {plainBody,replyAddress} from './safe-content.js'
const store=useUnifiedStore(),opened=ref(false),kind=ref('send'),sourceMessage=ref(null),operation=ref(null),error=ref(''),sending=ref(false),confirmClose=ref(false)
const owner=useUserStore()
const form=reactive({accountId:'',to:'',cc:'',bcc:'',subject:'',text:'',attachmentIds:[]}),uploads=ref([])
let generation=0,sendController,cancelPoll,polls=0
const locked=computed(()=>sending.value || !!operation.value)
const uploading=computed(()=>uploads.value.some(u=>u.phase!=='ready'))
const phaseLabel=phase=>({hashing:'计算完整性哈希',uploading:'上传中',ready:'附件就绪',cancelled:'已取消',error:'失败'}[phase]||phase)
const recipients=value=>value.split(/[,;，；\n]/).map(s=>s.trim()).filter(Boolean)
const requestId=ref('')
const lookupAtSend=ref(false)
const lookupByRequest=computed(()=>lookupAtSend.value && store.features.sendLookup)
const fromPicker=ref(false)
const recipient=ref(null)
const senderOptions=computed(()=>pinnedFirst(fromPicker.value?store.accounts.filter(canChooseSender):store.accounts))
const sender=computed(()=>fromPicker.value && store.accountsError ? null : senderOptions.value.find(a=>a.id===form.accountId))
const replyHint=computed(()=>{
  const original=sourceMessage.value
  if(original?.replyTo==='')return 'Reply-To 不明确，请核对原邮件后手动填写收件人。'
  if(original?.replyTo)return '按 Reply-To 回复至 '+original.replyTo+'，原发件人是 '+original.from+'。请核对地址。'
  return '没有可用的 Reply-To 记录，请核对原发件人 '+(original?.from || '未知')+'。'
})
const body=computed(()=>({
  source:'external',accountId:form.accountId,kind:kind.value,requestId:requestId.value,
  ...(sourceMessage.value?{ref:sourceMessage.value.ref}:{}),
  message:{
    to:recipients(form.to),cc:recipients(form.cc),bcc:recipients(form.bcc),
    subject:form.subject,text:form.text,
    ...(sourceMessage.value?{attachmentIds:[...form.attachmentIds]}:{}),
    uploadIds:uploads.value.map(u=>u.id)
  }
}))
const remaining=computed(()=>gatewayJsonLimit-new TextEncoder().encode(JSON.stringify(body.value)).length)
function openFrom(id){
  if(opened.value || store.accountsError || !store.accounts.some(a=>a.id===id && canChooseSender(a)))return false
  open(null,'send',id)
  const revision=generation
  nextTick(()=>{if(opened.value && revision===generation)recipient.value?.focus()})
  return true
}
function open(message=null,action='send',chosenId=null){
  if(opened.value){error.value='请先关闭或发送当前外部草稿';return}
  fromPicker.value=chosenId!==null
  requestId.value=crypto.randomUUID()
  const selected=chosenId ?? (store.selection.source==='external'?store.selection.accountId:null)
  const accountId=message ? message.accountId : selected || (store.accounts.length===1?store.accounts[0].id:'')
  generation++;kind.value=action;sourceMessage.value=message;operation.value=null;error.value='';confirmClose.value=false
  Object.assign(form,{accountId,to:action==='reply'?replyAddress(message.replyTo??message.from):'',cc:'',bcc:'',subject:message?(action==='reply'?'Re: ':'Fwd: ')+message.subject:'',text:action==='forward'?message.text||plainBody(message.html):'',attachmentIds:action==='forward'?(message.attachments||[]).map(a=>a.id):[]})
  opened.value=true
}
function close(){if(operation.value?.state==='succeeded'){discard();return}if(sending.value||locked.value){confirmClose.value=true;return}if(form.text||form.subject||form.to||form.cc||form.bcc||form.attachmentIds.length||uploads.value.length){confirmClose.value=true;return}discard()}
function discard(){generation++;cancelPoll?.();polls=0;sendController?.abort();for(const u of uploads.value){u.controller.abort();cleanup(u)}uploads.value=[];opened.value=false;sourceMessage.value=null;Object.assign(form,{accountId:'',to:'',cc:'',bcc:'',subject:'',text:'',attachmentIds:[]});operation.value=null;error.value='';confirmClose.value=false;sending.value=false}
async function cleanup(upload){if(upload.id&&upload.lease.current()){try{await request(`/external/uploads/${encodeURIComponent(upload.id)}`,{method:'DELETE',signal:upload.lease.signal});return null}catch(e){return safeCode(e)}}return null}
async function cancelUpload(upload){upload.controller.abort();const failure=await cleanup(upload);if(upload.lease.current()&&uploads.value.includes(upload)){if(failure){upload.phase='error';upload.error=`取消待清理：${failure}；可再次取消，过期后服务器会回收。`}else uploads.value=uploads.value.filter(u=>u!==upload)}}
async function chooseFiles(event){
  const files=[...event.target.files];event.target.value=''
  if(!sender.value||locked.value)return
  if(uploads.value.length+form.attachmentIds.length+files.length>10){error.value='附件最多 10 个';return}
  for(const file of files){
    const lease=session.lease(),run=generation,controller=new AbortController()
    const upload=reactive({key:crypto.randomUUID(),filename:file.name,phase:'hashing',percent:0,id:null,error:'',controller:markRaw(controller),lease:markRaw(lease)})
    uploads.value.push(upload)
    const check=()=>{lease.assertCurrent();if(run!==generation||!opened.value)throw Object.assign(new Error(),{code:'STALE_SESSION'})}
    try{await stageFile(file,form.accountId,{signal:AbortSignal.any([controller.signal,lease.signal]),check,onProgress:state=>{check();Object.assign(upload,state)},onHandle:id=>{check();upload.id=id}})}
    catch(e){if(lease.current()&&run===generation){upload.phase=controller.signal.aborted?'cancelled':'error';upload.error=stale(e)?'':safeCode(e);await cleanup(upload)}}
    if(!lease.current()||run!==generation)return
  }
}
async function send(){
  if(locked.value||uploading.value||operation.value?.state==='succeeded')return
  const lease=session.lease(),run=generation
  if(!sender.value || (sourceMessage.value && sourceMessage.value.accountId!==form.accountId)){
    error.value='请核对并选择仍然可用的发件邮箱';return
  }
  if(remaining.value<0)return
  if(!body.value.message.to.length){error.value='请填写收件人';return}
  sendController=new AbortController();sending.value=true;error.value=''
  lookupAtSend.value=store.features.sendLookup
  try{
    const data=await request('/unified/messages/send',{method:'POST',body:body.value,signal:AbortSignal.any([lease.signal,sendController.signal])})
    lease.assertCurrent();if(run!==generation)return
    if(!['queued','running','succeeded','failed','uncertain'].includes(data?.operation?.state))throw Error('INVALID_RESPONSE')
    operation.value=data.operation;uploads.value=[]
  }catch(e){if(lease.current()&&run===generation&&!stale(e)){
    const definite=!!e.response && [400,401,403,404,410,413,429].includes(e.response.status)
    operation.value={state:definite?'failed':'uncertain',errorCode:definite?safeCode(e):'SEND_UNCERTAIN'}
    error.value=definite?safeCode(e):'连接中断，服务器可能已经提交邮件；请检查源邮箱或操作记录。'
    // A handle may have been consumed even after a lost response. Never reuse it.
    for(const upload of uploads.value)cleanup(upload);uploads.value=[]
  }}finally{if(lease.current()&&run===generation)sending.value=false}
}
async function checkOperation(){
  const id=operation.value?.id,run=generation
  const pending=()=>run===generation && operation.value?.id===id && !['failed','succeeded'].includes(operation.value?.state)
  if(!operation.value || !pending() || (!id && !lookupByRequest.value))return
  const lease=session.lease()
  try{
    const path=id?'/external/operations/'+encodeURIComponent(id):
      '/external/accounts/'+encodeURIComponent(form.accountId)+'/requests/'+encodeURIComponent(requestId.value)
    const data=await request(path,{signal:lease.signal})
    lease.assertCurrent()
    if(!pending())return
    if(!data.operation?.id || (id ? data.operation.id!==id : data.operation.accountId!==form.accountId || data.operation.kind!==kind.value))throw Object.assign(new Error(),{code:'INVALID_RESPONSE'})
    error.value=''
    operation.value=data.operation
  }catch(e){if(lease.current()&&pending()&&!stale(e))error.value='未能确认原发送结果，请核对源邮箱，暂勿重发。'}
}
function newAttempt(){if(operation.value?.state==='failed'){requestId.value=crypto.randomUUID();operation.value=null;error.value='附件已失效，请重新选择需要的文件。'}}
watch(operation,op=>{
  cancelPoll?.()
  if(!op?.id || !['queued','running'].includes(op.state)){polls=0;return}
  if(polls++>=30)return
  const lease=session.lease(),run=generation
  cancelPoll=whenVisibleAfter(2000,()=>{
    if(lease.current()&&run===generation&&opened.value&&operation.value===op)checkOperation()
  })
})
watch(()=>owner.user.email,discard,{flush:'sync'})
onBeforeUnmount(discard)
defineExpose({open,openFrom})
</script>
<style scoped>
.composer-shade{position:fixed;inset:0;background:#0006;z-index:200;display:flex;align-items:center;justify-content:center}.external-composer{background:var(--el-bg-color);color:var(--el-text-color-primary);width:min(820px,calc(100vw - 40px));max-height:calc(100dvh - 40px);overflow:auto;padding:20px;border-radius:10px;box-shadow:var(--el-box-shadow)}header,.actions{display:flex;justify-content:space-between;gap:8px;align-items:center}h2{font-size:18px}form{display:grid;gap:12px}label{display:flex;gap:10px;align-items:center;flex-wrap:wrap}input:not([type=checkbox]),textarea,select{flex:1;min-width:100px;max-width:100%;padding:8px;border:1px solid var(--el-border-color);border-radius:5px;color:inherit;background:var(--el-bg-color)}textarea{width:100%}button{padding:8px 12px;background:var(--el-fill-color-light);color:inherit;border:1px solid var(--el-border-color);border-radius:5px;cursor:pointer}button:disabled{opacity:.5;cursor:default}.hint{font-size:12px;color:var(--el-text-color-secondary)}.upload-row{display:flex;gap:8px;justify-content:space-between;font-size:12px;overflow-wrap:anywhere}[role=alert]{color:var(--el-color-danger)}.discard-confirm{padding:14px;border:1px solid var(--el-color-warning);margin-top:10px}@media(max-width:767px){.external-composer{width:100%;max-height:100dvh;height:100dvh;border-radius:0;padding:15px}}
.review{display:grid;gap:5px;padding:12px 14px;overflow-wrap:anywhere;background:var(--el-fill-color-light);border-left:3px solid var(--el-color-primary);font-size:13px;line-height:1.6}
.hint{overflow-wrap:anywhere;color:var(--el-text-color-regular);line-height:1.6}
.external-composer header,.external-composer .actions,.discard-confirm{position:sticky;background:var(--el-bg-color);z-index:2}
.external-composer header{top:-20px;padding:12px 0}
.external-composer .actions{bottom:-20px;padding:10px 0;border-top:1px solid var(--el-border-color)}
.discard-confirm{bottom:0;z-index:3;line-height:1.8}
.discard-confirm button{margin-left:6px}
.actions button[type=submit]{background:var(--el-color-primary);color:white}
</style>
