import { computed, ref, watch } from 'vue'
import { issueCategory } from './status.js'

export function canChooseSender(account) {
  return !!account?.id && !!account.address && ['active','connecting','error'].includes(account.status)
}

export function pinnedFirst(accounts) {
  return [...accounts].sort((a,b)=>Number(!!b.preferences?.pinned)-Number(!!a.preferences?.pinned))
}

export function useMailboxFilters(store, attention=false, selected=ref(null)) {
  const query=ref(''), group=ref(null), onlyIssues=ref(attention)
  const category=ref(null)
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
  const categories=computed(()=>new Map(matches.value.map(a=>[a.id,issueCategory(a,store.accountsObservedAt)])))
  const counts=computed(()=>{
    const totals={auth:0,retry:0,paused:0,sync:0}
    for(const key of categories.value.values())if(key)totals[key]++
    return totals
  })
  const issues=computed(()=>Object.values(counts.value).reduce((sum,n)=>sum+n,0))
  const rows=computed(()=>pinnedFirst(matches.value.filter(a=>
    !onlyIssues.value || store.accountsError || selected.value===a.id ||
    (category.value ? categories.value.get(a.id)===category.value : categories.value.get(a.id)))))
  function reset(attention=false) {
    query.value=''
    group.value=null
    onlyIssues.value=attention
    category.value=null
  }
  return {query,group,groups,onlyIssues,issues,rows,reset,category,counts}
}
