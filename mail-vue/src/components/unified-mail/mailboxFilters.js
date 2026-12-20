import { computed, ref, watch } from 'vue'
import { needsAttention } from './status.js'

export function canChooseSender(account) {
  return !!account?.id && !!account.address && ['active','connecting','error'].includes(account.status)
}

export function pinnedFirst(accounts) {
  return [...accounts].sort((a,b)=>Number(!!b.preferences?.pinned)-Number(!!a.preferences?.pinned))
}

export function useMailboxFilters(store, attention=false, selected=ref(null)) {
  const query=ref(''), group=ref(null), onlyIssues=ref(attention)
  const groups=computed(()=>[...new Set(store.accounts.map(a=>a.preferences?.group).filter(Boolean))]
    .sort((a,b)=>a.localeCompare(b,'zh-CN')))
  watch(groups, names=>{
    if(!names.length || (group.value && !names.includes(group.value)))group.value=null
  })
  const matches=computed(()=>{
    const search=query.value.trim().normalize('NFC').toLowerCase()
    return store.accounts.filter(a=>{
      const p=a.preferences
      if(group.value!==null && (p?.group || '')!==group.value)return false
      return [a.address,a.provider,p?.alias,p?.group].some(field=>field?.toLowerCase().includes(search))
    })
  })
  const issues=computed(()=>matches.value.filter(a=>needsAttention(a,store.accountsObservedAt)).length)
  const rows=computed(()=>pinnedFirst(matches.value.filter(a=>
    !onlyIssues.value || store.accountsError || selected.value===a.id || needsAttention(a,store.accountsObservedAt))))
  function reset(attention=false) {
    query.value=''
    group.value=null
    onlyIssues.value=attention
  }
  return {query,group,groups,onlyIssues,issues,rows,reset}
}
