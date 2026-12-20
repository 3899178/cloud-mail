import { defineStore } from 'pinia'
import { session } from '@/auth/session.js'
import { request } from '@/request/unified.js'
import { parseMailSearch } from '../../../shared/unified-mail/search.mjs'
const codeOf = e => e?.response?.data?.error?.code || e?.error?.code || e?.code || 'REQUEST_FAILED'
const quiet = e => ['STALE_SESSION','ERR_CANCELED','AbortError'].includes(codeOf(e))
// Keep request handles outside Pinia state, separate from send and download leases.
const accountPolls = new WeakMap()
const accountPollTimeout = 15000
const inboxReads = new WeakMap()
const detailReads = new WeakMap()
const pageTimeout = 20000

// Each page gets its own deadline. A deep refresh can legitimately take
// longer than one page, but a single stuck request must not stop polling.
async function readInbox(path, query, signal) {
  const controller=new AbortController()
  const combined=AbortSignal.any([signal,controller.signal])
  combined.throwIfAborted()
  const deadline=Date.now()+pageTimeout
  const timeout=Object.assign(new Error('LIST_TIMEOUT'),{code:'LIST_TIMEOUT'})
  const timer=setTimeout(()=>controller.abort(timeout),pageTimeout)
  let cancel
  const cancelled=new Promise((_,reject)=>{
    cancel=()=>reject(combined.reason)
    combined.addEventListener('abort',cancel,{once:true})
  })
  try {
    const data=await Promise.race([cancelled,request(path,{query,signal:combined})])
    combined.throwIfAborted()
    if(Date.now()>=deadline)throw timeout
    return data
  } finally {
    clearTimeout(timer)
    combined.removeEventListener('abort',cancel)
  }
}
const terminal = operation => ['succeeded','failed'].includes(operation?.state)
const desktopFeatures = features => ({
  unreadFilter: features?.unreadFilter === true,
  attachmentFilter: features?.attachmentFilter === true,
  sendLookup: features?.sendLookup === true,
  verifyReplacement: features?.verifyReplacement === true,
  preferences: features?.preferences === true
})
const newer = (a,b) => a.receivedAt>b.receivedAt || (a.receivedAt===b.receivedAt && a.ref>b.ref)
export const useUnifiedStore = defineStore('unified', {
  // Never persisted: source refs, bodies, upload capabilities and credentials.
  state: () => ({ selection:{source:'all',accountId:null}, search:{text:'',field:'all'}, unreadOnly:false, attachmentsOnly:false,
    items:[], detail:null, accounts:[], localAccounts:[], accountsError:'', accountsLoading:false, accountsObservedAt:null, accountsReceivedAt:null,
    features:desktopFeatures(), readingPosition:null, openingAccountId:null, rangeEnd:null, nextCursor:null, incomplete:false, resetRequired:false, sources:{}, listChanges:[], loading:false, error:'', detailError:'',
    operation:null, operationError:'', listGeneration:0, detailGeneration:0, operationGeneration:0, accountGeneration:0 }),
  actions: {
    setSearch(text,field='all',unreadOnly=this.unreadOnly,attachmentsOnly=this.attachmentsOnly) {
      const next=parseMailSearch(text,field)
      this.clearMessages()
      this.search=next
      this.unreadOnly=unreadOnly
      this.attachmentsOnly=attachmentsOnly
    },
    select(source,accountId=null) {
      this.clearMessages()
      this.selection={source,accountId}
    },
    stopDetailRead() {
      this.detailGeneration++
      this.openingAccountId=null
      detailReads.get(this)?.abort()
      detailReads.delete(this)
    },
    stopInboxRead() {
      this.listGeneration++
      inboxReads.get(this)?.abort()
      inboxReads.delete(this)
      this.loading=false
      this.listChanges=[]
    },
    clearMessages() {
      this.readingPosition=null
      this.openingAccountId=null
      this.stopInboxRead(); this.stopDetailRead(); this.operationGeneration++
      this.items=[]; this.rangeEnd=null; this.listChanges=[]; this.detail=null; this.nextCursor=null
      this.error=''; this.detailError=''; this.operation=null; this.operationError=''; this.loading=false
      this.incomplete=false; this.resetRequired=false; this.sources={}
    },
    forgetAccount(id) {
      // A confirmed unlink must take effect even if the next request fails.
      // Never evict local mail or a different account with a similar address.
      this.accounts=this.accounts.filter(account=>account.id!==id)
      if(this.selection.source==='external' && this.selection.accountId===id){
        this.select('all')
        return
      }
      if(this.selection.source!=='all')return
      const belongs=row=>row?.source==='external' && row.accountId===id
      this.stopInboxRead()
      this.items=this.items.filter(row=>!belongs(row))
      if(this.readingPosition?.targetId===id)this.readingPosition.targetId=null
      if(belongs(this.detail)){
        this.detailGeneration++; this.operationGeneration++
        this.detail=null; this.operation=null
        this.detailError=''; this.operationError=''
        this.readingPosition=null
      }
      if(this.openingAccountId===id)this.stopDetailRead()
    },
    invalidateAccounts(reason='OFFLINE') {
      this.accountGeneration++
      this.accountsError=reason
      this.accountsLoading=false
      accountPolls.get(this)?.abort()
      accountPolls.delete(this)
    },
    async loadAccounts() {
      const lease=session.lease(), generation=++this.accountGeneration
      accountPolls.get(this)?.abort()
      const controller=new AbortController()
      accountPolls.set(this,controller)
      const signal=AbortSignal.any([lease.signal,controller.signal])
      const expiresAt=Date.now()+accountPollTimeout
      const timer=setTimeout(()=>{
        if(lease.current() && generation===this.accountGeneration)this.invalidateAccounts('STATUS_TIMEOUT')
      },accountPollTimeout)
      signal.addEventListener('abort',()=>clearTimeout(timer),{once:true})
      this.accountsLoading=true
      try {
        const data=await request('/external/accounts',{signal})
        lease.assertCurrent(); if(generation!==this.accountGeneration)return
        // A sleeping tab can dispatch a buffered response before its overdue timer.
        if(Date.now()>=expiresAt){this.invalidateAccounts('STATUS_TIMEOUT');return}
        if(!Array.isArray(data.accounts))throw Object.assign(new Error(),{code:'INVALID_RESPONSE'})
        this.accountsReceivedAt=Date.now()
        this.features=desktopFeatures(data.features)
        this.accountsObservedAt=Number.isSafeInteger(data.observedAt) && data.observedAt>0 ? data.observedAt : null
        // A poll started before a save can finish after it. Keep the newer
        // preference revision while accepting current sync status and removals.
        const previous=new Map(this.accounts.map(a=>[a.id,a.preferences]))
        const current=new Set(data.accounts.map(a=>a.id))
        for(const id of previous.keys())if(!current.has(id))this.forgetAccount(id)
        this.accounts=data.accounts.map(a=>{
          const saved=previous.get(a.id)
          return saved && a.preferences && saved.revision>a.preferences.revision ? {...a,preferences:saved} : a
        })
        this.accountsError=''
      } catch(e) { if(lease.current() && generation===this.accountGeneration && !quiet(e)) this.accountsError=codeOf(e) }
      finally {
        clearTimeout(timer)
        if(accountPolls.get(this)===controller)accountPolls.delete(this)
        if(lease.current() && generation===this.accountGeneration)this.accountsLoading=false
      }
    },
    async savePreferences(id,body) {
      const lease=session.lease()
      const result=await request('/external/accounts/'+encodeURIComponent(id)+'/preferences',{
        method:'PUT',body,signal:lease.signal
      })
      lease.assertCurrent()
      const account=this.accounts.find(a=>a.id===id)
      if(!account?.preferences || result?.preferences?.revision!==body.revision+1)
        throw Object.assign(new Error(),{code:'INVALID_RESPONSE'})
      if(account.preferences.revision>result.preferences.revision)
        throw Object.assign(new Error(),{code:'CONFLICT'})
      account.preferences=result.preferences
    },
    async load({append=false,refresh=false}={}) {
      if(append && (this.loading || !this.nextCursor || this.resetRequired))return
      if(refresh && this.loading)return
      const lease=session.lease(), generation=++this.listGeneration
      inboxReads.get(this)?.abort()
      const controller=new AbortController()
      inboxReads.set(this,controller)
      const signal=AbortSignal.any([lease.signal,controller.signal])
      const boundary=refresh && !append && !this.incomplete && !this.resetRequired ? this.rangeEnd : null
      const query={source:this.selection.source,limit:50}
      if(this.unreadOnly)query.readState='unread'
      if(this.attachmentsOnly)query.attachments='with'
      if(this.search.text){query.search=this.search.text;query.searchField=this.search.field}
      if(this.selection.accountId!==null)query.accountId=this.selection.accountId
      this.listChanges=[]; this.loading=true; this.error=''
      try {
        const getPage=async params=>{
          const result=await readInbox('/unified/messages',params,signal)
          if(params.attachments==='with' && (result?.attachments!=='with' || !Array.isArray(result.items) || result.items.some(row=>row?.hasAttachments!==true))) {
            throw Object.assign(new Error(),{code:'ATTACHMENT_FILTER_UNAVAILABLE'})
          }
          if(params.readState==='unread' && (result.readState!=='unread'||result.items.some(row=>row.unread!==true))) {
            throw Object.assign(new Error(),{code:'FILTER_UNAVAILABLE'})
          }
          return result
        }
        let data=await getPage(append?{...query,cursor:this.nextCursor}:query)
        lease.assertCurrent(); if(generation!==this.listGeneration)return
        const keepPreviousPages=append&&!data.incomplete&&!data.resetRequired
        if(append&&!keepPreviousPages) {
          // An old mixed-source cursor can skip newer local matches during an outage.
          data=await getPage(query)
          lease.assertCurrent();if(generation!==this.listGeneration)return
        }
        let fresh=[...data.items]
        const cursors=new Set()
        // Refresh the whole visible range from a new head. Keeping complete
        // pages also keeps the server's opaque continuation cursor gap-free.
        while(boundary && !data.incomplete && !data.resetRequired && data.nextCursor && fresh.length && newer(fresh.at(-1),boundary)) {
          if(cursors.has(data.nextCursor))throw Object.assign(new Error(),{code:'INVALID_RESPONSE'})
          cursors.add(data.nextCursor)
          const previous=fresh.at(-1)
          data=await getPage({...query,cursor:data.nextCursor})
          lease.assertCurrent();if(generation!==this.listGeneration)return
          if(data.incomplete || data.resetRequired) {
            // Source recovery/outage invalidates the old multi-source cursor.
            data=await getPage(query)
            lease.assertCurrent();if(generation!==this.listGeneration)return
            fresh=[...data.items];break
          }
          if(data.items.length && !newer(previous,data.items.at(-1)))throw Object.assign(new Error(),{code:'INVALID_RESPONSE'})
          if(!data.items.length && data.nextCursor)throw Object.assign(new Error(),{code:'INVALID_RESPONSE'})
          fresh.push(...data.items)
        }
        const rows=keepPreviousPages?[...this.items,...fresh]:fresh
        const byRef=new Map(rows.map(m=>[m.ref,m]))
        // Preserve confirmed changes only across the request that raced them.
        // Later snapshots remain authoritative for source-side restores and flags.
        for(const change of this.listChanges) {
          if(change.kind==='trash' || (this.unreadOnly && change.kind==='read' && !change.unread))byRef.delete(change.ref)
          else if(change.kind==='read' && byRef.has(change.ref)) {
            byRef.set(change.ref,{...byRef.get(change.ref),unread:change.unread})
          }
        }
        this.items=[...byRef.values()]
        // Only initial load and explicit pagination extend the requested range.
        // The last refresh page may include older rows beyond that range.
        if(!boundary || data.incomplete || data.resetRequired || !this.items.length) {
          const last=this.items.at(-1)
          this.rangeEnd=last ? {ref:last.ref,receivedAt:last.receivedAt} : null
        }
        this.incomplete=!!data.incomplete; this.resetRequired=!!data.resetRequired
        this.sources=data.sources; this.nextCursor=data.resetRequired?null:data.nextCursor
        if(this.detail && !keepPreviousPages) {
          const row=this.items.find(m=>m.ref===this.detail.ref)
          if(row)this.detail={...this.detail,...row}
          // A confirmed read can remove the selected row while this older page is in flight.
          // Don't immediately replace it with another stale detail snapshot.
          const confirmedRead=this.unreadOnly && this.listChanges.some(change=>change.kind==='read' && change.ref===this.detail.ref)
          if(!confirmedRead && (!row || this.detailError))await this.revalidateDetail(lease,generation,signal)
        }
      } catch(e) { if(lease.current() && generation===this.listGeneration && !quiet(e))this.error=codeOf(e) }
      finally {
        if(inboxReads.get(this)===controller)inboxReads.delete(this)
        if(lease.current() && generation===this.listGeneration){this.loading=false;this.listChanges=[]}
      }
    },
    async revalidateDetail(lease,listGeneration,signal) {
      const ref=this.detail?.ref, generation=this.detailGeneration, operationGeneration=this.operationGeneration
      if(!ref || ['queued','running'].includes(this.operation?.state))return
      const current=()=>lease.current() && listGeneration===this.listGeneration && generation===this.detailGeneration && operationGeneration===this.operationGeneration && this.detail?.ref===ref
      try {
        // A missing first-page row may be older than that page. Confirm against
        // the owned detail endpoint before discarding a retained selection.
        const data=await readInbox(`/unified/messages/${encodeURIComponent(ref)}`,undefined,signal)
        lease.assertCurrent();if(!current())return
        if(data.message?.ref!==ref)throw Object.assign(new Error(),{code:'INVALID_RESPONSE'})
        this.detail=data.message;this.detailError=''
      } catch(e) {
        if(!current() || quiet(e))return
        this.detailError=codeOf(e)
        if(codeOf(e)==='NOT_FOUND') {
          this.detail=null;this.detailGeneration++;this.operationGeneration++
          this.operation=null;this.operationError=''
        }
      }
    },
    async open(ref) {
      const row=this.items.find(item=>item.ref===ref)
      if(row && this.rangeEnd && newer(this.rangeEnd,row)) {
        this.rangeEnd={ref:row.ref,receivedAt:row.receivedAt}
      }
      this.stopDetailRead()
      const lease=session.lease(), generation=this.detailGeneration
      const controller=new AbortController()
      detailReads.set(this,controller)
      const signal=AbortSignal.any([lease.signal,controller.signal])
      this.openingAccountId=row?.source==='external'?row.accountId:null
      this.operationGeneration++; this.operation=null; this.operationError=''; this.detail=null; this.detailError=''
      try {
        const data=await readInbox(`/unified/messages/${encodeURIComponent(ref)}`,undefined,signal)
        lease.assertCurrent(); if(generation!==this.detailGeneration)return
        if(data.message?.ref!==ref)throw Object.assign(new Error(),{code:'INVALID_RESPONSE'})
        this.detail=data.message
      } catch(e) { if(lease.current() && generation===this.detailGeneration && !quiet(e))this.detailError=codeOf(e) }
      finally {
        if(detailReads.get(this)===controller)detailReads.delete(this)
        if(lease.current() && generation===this.detailGeneration)this.openingAccountId=null
      }
    },
    applyOperation(operation, context) {
      this.operationError=''
      this.operation={...operation,context}
      if(terminal(operation))this.operationGeneration++
      if(operation.state!=='succeeded')return
      if(this.loading)this.listChanges.push(context)
      if(context.kind==='trash') {
        this.items=this.items.filter(m=>m.ref!==context.ref)
        if(this.detail?.ref===context.ref)this.detail=null
      } else if(context.kind==='read') {
        const row=this.items.find(m=>m.ref===context.ref); if(row)row.unread=context.unread
        if(this.unreadOnly && !context.unread)this.items=this.items.filter(m=>m.ref!==context.ref)
        if(this.detail?.ref===context.ref)this.detail.unread=context.unread
      }
    },
    async mutate(kind,ref,body) {
      const lease=session.lease(), generation=++this.operationGeneration
      this.operationError=''; this.operation={state:'running'}
      const context={kind,ref,unread:body?.unread}
      try {
        const data=await request(`/unified/messages/${encodeURIComponent(ref)}/${kind}`,{method:'POST',body,signal:lease.signal})
        lease.assertCurrent(); if(generation!==this.operationGeneration)return
        this.applyOperation(data.operation,context)
      } catch(e) { if(lease.current() && generation===this.operationGeneration && !quiet(e)) {this.operation=null;this.operationError=codeOf(e)} }
    },
    async checkOperation() {
      if(!this.operation?.id || terminal(this.operation))return
      const lease=session.lease(), generation=this.operationGeneration, previous=this.operation
      try {
        const data=await request(`/external/operations/${encodeURIComponent(previous.id)}`,{signal:lease.signal})
        lease.assertCurrent(); if(generation!==this.operationGeneration)return
        this.applyOperation(data.operation,previous.context)
      } catch(e) { if(lease.current() && generation===this.operationGeneration && !quiet(e))this.operationError=codeOf(e) }
    }
  }
})
