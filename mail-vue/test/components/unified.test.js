import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import SafeBody from '@/components/unified-mail/SafeBody.vue'
import Sidebar from '@/layout/mail-sidebar/index.vue'
import Unified from '@/views/unified/index.vue'
import Binding from '@/components/unified-mail/ExternalBinding.vue'
import Composer from '@/components/unified-mail/ExternalComposer.vue'
import History from '@/components/unified-mail/OperationHistory.vue'
import {useUiStore} from '@/store/ui.js'
import { session } from '@/auth/session.js'
import { useUnifiedStore } from '@/store/unified.js'

const api = vi.hoisted(() => ({ request: vi.fn(), attachmentUrl: (ref,id) => `/api/unified/messages/${encodeURIComponent(ref)}/attachments/${encodeURIComponent(id)}` }))
const owner=vi.hoisted(()=>({store:null}))
vi.mock('@/request/unified.js', () => api)
vi.mock('@/layout/account/index.vue', () => ({ default: { template: '<div>Local operations</div>' } }))
vi.mock('@/layout/aside/index.vue', () => ({ default: { template: '<div>Legacy navigation</div>' } }))
const routing=vi.hoisted(()=>({query:{},push:vi.fn(),replace:vi.fn()}))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: routing.push, replace: routing.replace }), useRoute: () => ({ query: routing.query, meta: {} }) }))
vi.mock('@/perm/perm.js', () => ({ hasPerm: key => !owner.denied?.includes(key) }))
vi.mock('@/store/user.js', async () => {const {reactive}=await import('vue');owner.store=reactive({user:{email:'owner@test',account:{accountId:1,email:'owner@test'}}});return {useUserStore:()=>owner.store}})
vi.mock('@/store/setting.js', () => ({ useSettingStore: () => ({lang:'zh',settings:{}}) }))

const wrappers = []
beforeEach(()=>{api.request.mockReset();owner.store.user.email='owner@test';routing.query={};routing.replace.mockClear()})
function render(component, options = {}) {
  const pinia = createPinia(); setActivePinia(pinia)
  session.advance(); session.authenticated = true
  const w = mount(component, {global:{plugins:[pinia]}, ...options}); wrappers.push(w); return w
}
afterEach(() => { wrappers.splice(0).forEach(w => w.unmount()); vi.useRealTimers() })
const message = (ref, source='external') => ({ref,source,accountId:'1',receivedAt:10,subject:'Test mail',from:'sender@test',unread:true,folder:'Archive'})
const page = items => ({items,nextCursor:null,incomplete:false,resetRequired:false,sources:{local:'ready',external:'ready'}})
const account = {id:'1',provider:'qq',address:'qq@test',status:'needs-auth',errorCode:'AUTH_REQUIRED'}
const desktopFeatures={unreadFilter:true,sendLookup:true,verifyReplacement:true,preferences:true}

describe('desktop sender choice',()=>{
  afterEach(()=>{owner.denied=null})
  beforeEach(()=>{
    const proto=HTMLDialogElement.prototype
    if(!proto.showModal)proto.showModal=function(){this.open=true}
    if(!proto.close)proto.close=function(){this.open=false}
  })
  const mailbox={...account,status:'active',errorCode:null}
  async function picker(){
    api.request.mockImplementation(async path=>path==='/account/list'?[{accountId:1,email:'owner@test',name:'Local'}]:page([]))
    const w=render(Unified),store=useUnifiedStore(),ui=useUiStore()
    store.accounts=[mailbox,{...mailbox,id:'2',address:'two@test',preferences:{alias:'财务'}}]
    ui.writerRef={open:vi.fn(),openFrom:vi.fn(()=>true)}
    ui.externalComposerRef={openFrom:vi.fn(()=>true)}
    await flushPromises()
    await w.get('[data-new-mail]').trigger('click');await flushPromises()
    return {w,store,ui}
  }
  it('requires an explicit choice and keeps equal local and external IDs distinct',async()=>{
    const {w,ui}=await picker()
    expect(ui.writerRef.open).not.toHaveBeenCalled()
    expect(ui.externalComposerRef.openFrom).not.toHaveBeenCalled()
    expect(w.get('[data-sender="local:1"]').text()).toContain('owner@test')
    await w.get('[data-sender="external:1"]').trigger('click')
    expect(ui.externalComposerRef.openFrom).toHaveBeenCalledWith('1')
    expect(ui.writerRef.openFrom).not.toHaveBeenCalled()
    expect(w.find('[data-sender-search]').exists()).toBe(false)
    ui.startCompose('unified');await flushPromises()
    await w.get('[data-sender="local:1"]').trigger('click')
    expect(ui.writerRef.openFrom).toHaveBeenCalledWith(expect.objectContaining({email:'owner@test',accountId:1}))
  })
  it('matches aliases, removes unavailable identities and cancels without changing the mailbox',async()=>{
    const {w,store,ui}=await picker()
    await w.get('[data-sender-search]').setValue('财务')
    expect(w.find('[data-sender="local:1"]').exists()).toBe(false)
    expect(w.get('[data-sender="external:2"]').text()).toContain('two@test')
    store.accounts[1].status='paused';await flushPromises()
    expect(w.get('[data-sender="external:2"]').element.disabled).toBe(true)
    store.accounts.splice(1,1);await flushPromises()
    expect(w.find('[data-sender="external:2"]').exists()).toBe(false)
    await w.get('[data-cancel-sender]').trigger('click')
    expect(store.selection).toEqual({source:'all',accountId:null})
    expect(ui.externalComposerRef.openFrom).not.toHaveBeenCalled()
    ui.startCompose('email')
    expect(ui.writerRef.open).toHaveBeenCalledOnce()
  })
  it('discards choices across session changes and will not substitute a stale sender',async()=>{
    const {w,ui}=await picker()
    session.advance();await flushPromises()
    expect(w.find('[data-sender-search]').exists()).toBe(false)
    expect(ui.writerRef.openFrom).not.toHaveBeenCalled()
    expect(ui.externalComposerRef.openFrom).not.toHaveBeenCalled()
  })
  it('hides local addresses without send permission and does not query aliases',async()=>{
    owner.denied=['email:send']
    const {w}=await picker()
    expect(api.request.mock.calls.some(([path])=>path==='/account/list')).toBe(false)
    expect(w.find('[data-sender="local:1"]').exists()).toBe(false)
    expect(w.find('[data-sender="external:2"]').exists()).toBe(true)
  })
  it('offers only the signed-in local address when alias enumeration is forbidden',async()=>{
    owner.denied=['account:query']
    const {w}=await picker()
    expect(api.request.mock.calls.some(([path])=>path==='/account/list')).toBe(false)
    expect(w.get('[data-sender="local:1"]').text()).toContain('owner@test')
  })
  it('opens the explicitly selected external address without replacing the current draft',async()=>{
    const w=render(Composer,{attachTo:document.body}),s=useUnifiedStore()
    s.accounts=[mailbox,{...mailbox,id:'2',address:'two@test'}]
    s.selection={source:'external',accountId:'1'}
    expect(w.vm.openFrom('unknown')).toBe(false)
    expect(w.vm.openFrom('2')).toBe(true);await flushPromises()
    expect(document.activeElement).toBe(w.get('input[placeholder]').element)
    expect(w.get('select').element.value).toBe('2')
    await w.get('textarea').setValue('保留我')
    expect(w.vm.openFrom('1')).toBe(false)
    expect(w.get('textarea').element.value).toBe('保留我')
    expect(w.get('select').element.value).toBe('2')
    s.accounts[1].status='paused';await flushPromises()
    expect(w.get('button[type="submit"]').element.disabled).toBe(true)
    expect(w.get('select').element.value).not.toBe('1')
    expect(w.get('textarea').element.value).toBe('保留我')
  })
  it('pages local aliases independently and keeps external choices usable if the next page fails',async()=>{
    const {w,ui}=await picker()
    await w.get('[data-cancel-sender]').trigger('click')
    const batch=Array.from({length:30},(_,i)=>({email:'alias'+i+'@test',accountId:i+1,sort:7}))
    api.request.mockResolvedValueOnce(batch).mockRejectedValueOnce(new Error('private'))
    ui.startCompose('unified');await flushPromises()
    expect(api.request.mock.calls.at(-1)[1].query).toMatchObject({accountId:30,lastSort:7,size:30})
    expect(w.get('[data-sender="local:30"]').text()).toContain('alias29@test')
    expect(w.text()).toContain('本地地址未全部加载')
    expect(w.text()).not.toContain('private')
    await w.get('[data-sender="external:2"]').trigger('click')
    expect(ui.externalComposerRef.openFrom).toHaveBeenCalledWith('2')
  })
  it('does not resurrect local aliases after closing and reopening the picker',async()=>{
    const {w,ui}=await picker()
    await w.get('[data-cancel-sender]').trigger('click')
    let resolve
    api.request.mockReturnValueOnce(new Promise(done=>{resolve=done})).mockResolvedValueOnce([])
    ui.startCompose('unified');await flushPromises()
    await w.get('[data-cancel-sender]').trigger('click')
    ui.startCompose('unified');await flushPromises()
    resolve([{accountId:7,email:'obsolete@test'}]);await flushPromises()
    expect(w.find('[data-sender="local:7"]').exists()).toBe(false)
    expect(w.find('[data-sender="external:1"]').exists()).toBe(true)
  })
})

describe('desktop release skew',()=>{
  const active={...account,status:'active',errorCode:null}
  it('keeps search working without offering unread filtering on a legacy gateway',async()=>{
    api.request.mockImplementation(async path=>path==='/external/accounts'?
      {accounts:[active],syncFeatures:desktopFeatures,features:{unreadFilter:'true'}}:page([message('legacy')]))
    const w=render(Unified), s=useUnifiedStore()
    await s.loadAccounts();await flushPromises()
    expect(w.find('[data-unread-only]').exists()).toBe(false)
    await w.get('[data-search-text]').setValue('收据')
    await w.get('form').trigger('submit');await flushPromises()
    expect(api.request.mock.calls.at(-1)[1].query).toEqual({source:'all',limit:50,search:'收据',searchField:'all'})
    expect(w.text()).toContain('Test mail')
  })
  it('combines attachments with unread and search, resets old pages, and clears both filters',async()=>{
    api.request.mockImplementation(async(path,{query})=>({
      ...page([{...message('sample'),hasAttachments:true}]),attachments:query.attachments,readState:query.readState,
    }))
    const w=render(Unified),s=useUnifiedStore()
    await flushPromises()
    expect(w.find('[data-attachments-only]').exists()).toBe(false)
    s.features={...desktopFeatures,attachmentFilter:true}
    await w.get('[data-search-text]').setValue('收据')
    await w.get('[data-unread-only]').trigger('click');await flushPromises()
    s.nextCursor='stale';s.detail=message('old')
    await w.get('[data-attachments-only]').trigger('click');await flushPromises()
    expect(api.request.mock.calls.at(-1)[1].query).toEqual({source:'all',limit:50,search:'收据',searchField:'all',readState:'unread',attachments:'with'})
    expect(s.detail).toBeNull()
    expect(w.get('[data-attachments-only]').attributes('aria-pressed')).toBe('true')
    expect(w.get('[data-message-ref="sample"] [aria-label="含附件"]').exists()).toBe(true)
    s.select('external','1');await flushPromises()
    expect(api.request.mock.calls.at(-1)[1].query).toMatchObject({accountId:'1',attachments:'with',readState:'unread'})
    await w.get('[data-clear-search]').trigger('click');await flushPromises()
    expect(api.request.mock.calls.at(-1)[1].query).toEqual({source:'external',accountId:'1',limit:50})
  })
  it('rejects an unconfirmed attachment page and permits exiting the filter on downgrade',async()=>{
    api.request.mockResolvedValue(page([message('legacy')]))
    const w=render(Unified),s=useUnifiedStore();await flushPromises()
    s.setSearch('','all',false,true);await s.load();await flushPromises()
    expect(s.error).toBe('ATTACHMENT_FILTER_UNAVAILABLE')
    expect(s.items).toEqual([])
    expect(w.text()).toContain('取消附件筛选')
    await w.get('[data-attachments-only]').trigger('click');await flushPromises()
    expect(w.find('[data-attachments-only]').exists()).toBe(false)
    expect(w.text()).toContain('Test mail')
  })
  it('keeps a way out of unread mode on downgrade without silently changing search scope',async()=>{
    api.request.mockImplementation(async path=>path==='/external/accounts'?{accounts:[active]}:page([message('legacy')]))
    const w=render(Unified),s=useUnifiedStore()
    s.features={...desktopFeatures}
    s.setSearch('课程','subject',true)
    await s.loadAccounts();await flushPromises()
    expect(s.features.unreadFilter).toBe(false)
    expect(s.unreadOnly).toBe(true)
    await w.get('[data-unread-only]').trigger('click');await flushPromises()
    expect(w.find('[data-unread-only]').exists()).toBe(false)
    expect(api.request.mock.calls.at(-1)[1].query).toEqual({source:'all',limit:50,search:'课程',searchField:'subject'})
  })
  it('never claims a sync timestamp, preference support or safe credential swap from a raw upstream response',async()=>{
    api.request.mockResolvedValue({accounts:[{...active,preferences:{revision:0}}],syncFeatures:desktopFeatures})
    const w=render(Binding);await flushPromises()
    expect(w.get('.summary').text()).toContain('已连接')
    expect(w.get('.summary').text()).not.toContain('已同步')
    expect(w.find('[data-organize]').exists()).toBe(false)
    await w.get('[data-reauth="1"]').trigger('click')
    expect(w.get('form').text()).toContain('先保存')
    api.request.mockRejectedValueOnce({response:{data:{error:{code:'AUTH_REQUIRED'}}}})
    await w.get('input[type=password]').setValue('test')
    await w.get('form').trigger('submit');await flushPromises()
    expect(w.get('[role=alert]').text()).not.toContain('未替换')
    expect(w.get('input[type=password]').element.value).toBe('')
  })
  it('locks an uncertain legacy send without a misleading lookup action',async()=>{
    api.request.mockRejectedValueOnce(new Error('lost'))
    const w=render(Composer)
    useUnifiedStore().accounts=[active];w.vm.open();await flushPromises()
    await w.get('input[placeholder]').setValue('target@test')
    await w.get('form').trigger('submit');await flushPromises()
    expect(w.text()).not.toContain('查询原发送结果')
    expect(w.text()).toContain('操作记录')
    await w.get('form').trigger('submit')
    expect(api.request).toHaveBeenCalledTimes(1)
  })
})

describe('private mailbox organization',()=>{
  const empty={alias:'',group:'',pinned:false,revision:0}
  const campus={alias:'教务通知',group:'校园',pinned:true,revision:1}
  const original={...account,preferences:empty}
  const active={...original,status:'active',errorCode:null}
  async function edit(){
    api.request.mockResolvedValue({accounts:[original],features:desktopFeatures})
    const w=render(Binding);await flushPromises()
    await w.get('.summary').trigger('click')
    await w.get('[data-organize="1"]').trigger('click')
    return w
  }
  it('pins within the filtered list, searches remarks and groups, and preserves the actual mailbox',async()=>{
    const accounts=Array.from({length:50},(_,i)=>({...active,id:String(i),address:'long-address-'+i+'@example.test'}))
    accounts[49]={...accounts[49],status:'needs-auth',preferences:campus}
    accounts[48]={...accounts[48],preferences:{...campus,alias:'借书',pinned:false}}
    api.request.mockResolvedValue({accounts})
    const w=render(Sidebar);await flushPromises()
    const rows=()=>w.findAll('.external-account')
    expect(rows()).toHaveLength(50)
    expect(rows()[0].text()).toContain('置顶')
    expect(rows()[0].text()).toContain(accounts[49].address)
    await w.get('.filter select').setValue('校园')
    expect(rows()).toHaveLength(2)
    await w.get('.filter input').setValue('借书')
    expect(rows()[0].text()).toContain(accounts[48].address)
    expect(w.get('.filter button').text()).toContain('需处理 0')
    await w.get('.filter input').setValue('')
    expect(w.get('.filter button').text()).toContain('需处理 1')
    await w.get('.filter button').trigger('click')
    expect(rows()).toHaveLength(1)
    await rows()[0].trigger('click')
    expect(useUnifiedStore().selection).toEqual({source:'external',accountId:'49'})
    await w.get('.filter button').trigger('click')
    await w.get('.filter select').setValue('')
    expect(rows()).toHaveLength(48)
    await w.get('.filter select').findAll('option')[0].setSelected()
    expect(rows()).toHaveLength(50)
  })
  it('never changes the selected sender when pinning or renaming other mailboxes',async()=>{
    const w=render(Composer), store=useUnifiedStore()
    store.accounts=[active,{...active,id:'2',address:'second@example.test',preferences:empty}]
    store.select('external',active.id)
    w.vm.open();await flushPromises()
    store.accounts[1].preferences=campus
    await flushPromises()
    expect(w.findAll('select option')[1].text()).toContain('second@example.test · 教务通知')
    expect(w.get('select').element.value).toBe(active.id)
    expect(w.get('.review').text()).toContain(active.address)
    expect(w.get('.review').text()).not.toContain(campus.alias)
  })
  it('saves only display fields once and does not let a stale poll undo the result',async()=>{
    const w=await edit(), s=useUnifiedStore()
    const [alias,group,pin]=w.findAll('.preferences input')
    await alias.setValue(campus.alias);await group.setValue(campus.group);await pin.setValue(true)
    let complete
    api.request.mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve}))
    await w.get('.preferences').trigger('submit')
    await w.get('.preferences').trigger('submit')
    expect(api.request.mock.calls.filter(([path])=>path.endsWith('/preferences'))).toHaveLength(1)
    expect(api.request).toHaveBeenCalledWith('/external/accounts/1/preferences',
      expect.objectContaining({method:'PUT',body:{...campus,revision:0}}))
    complete({preferences:campus});await flushPromises()
    expect(w.get('.summary').text()).toContain('教务通知')
    expect(w.get('.summary').text()).toContain(account.address)
    api.request.mockResolvedValue({accounts:[{...active,preferences:empty}]})
    await s.loadAccounts()
    expect(s.accounts[0].preferences).toEqual(campus)
    expect(s.accounts[0].status).toBe('active')
    expect(w.find('.preferences').exists()).toBe(false)
    expect(w.text()).toContain('已保存个人设置')
    expect(s.selection.source).toBe('all')
  })
  it('keeps the typed note while polling, reports a conflict and explicitly reloads newer values',async()=>{
    const w=await edit()
    await w.get('.preferences input').setValue('待处理')
    api.request.mockResolvedValue({accounts:[{...original,preferences:campus}],features:desktopFeatures})
    await useUnifiedStore().loadAccounts()
    expect(w.get('.preferences input').element.value).toBe('待处理')
    api.request.mockRejectedValueOnce({code:'CONFLICT'})
    await w.get('.preferences').trigger('submit');await flushPromises()
    expect(w.get('.preferences [role=alert]').text()).toContain('其他窗口')
    await w.get('.preferences button').trigger('click');await flushPromises()
    expect(w.get('.preferences input').element.value).toBe(campus.alias)
    await w.get('.preferences input').setValue('长'.repeat(41))
    await w.get('.preferences').trigger('submit')
    expect(w.get('.preferences [role=alert]').text()).toContain('40 字')
    await w.get('.preferences').trigger('keydown.esc')
    expect(w.find('.preferences').exists()).toBe(false)
  })
  it('cannot publish an old save into a new session with the same account ID',async()=>{
    const w=await edit(), s=useUnifiedStore()
    let finish
    api.request.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    await w.get('.preferences').trigger('submit')
    session.advance();s.$reset();owner.store.user.email='different@example.test'
    s.accounts=[{...active,address:'another@example.test',preferences:{...empty}}]
    finish({preferences:campus});await flushPromises()
    expect(w.find('.preferences').exists()).toBe(false)
    expect(w.text()).not.toContain('教务通知')
    expect(s.accounts[0].preferences).toEqual(empty)
  })
  it('hides writes on older servers and preserves source identity when aliases are displayed',async()=>{
    api.request.mockResolvedValue({accounts:[account]})
    const w=render(Binding);await flushPromises()
    expect(w.find('[data-organize]').exists()).toBe(false)
    api.request.mockResolvedValue(page([message('example')]))
    const inbox=render(Unified);await flushPromises()
    useUnifiedStore().accounts=[{...original,preferences:campus}]
    await flushPromises()
    expect(inbox.get('.row-origin').text()).toContain(campus.alias)
    expect(inbox.get('.row-origin').text()).toContain(original.address)
  })
})

describe('server-backed unified search',()=>{
  function storeOnly(){setActivePinia(createPinia());session.advance();session.authenticated=true;return useUnifiedStore()}
  it('does not open a late letter after a disconnect and allows a new explicit read',async()=>{
    const stale=Promise.withResolvers()
    api.request.mockResolvedValueOnce(page([message('letter')])).mockReturnValueOnce(stale.promise)
    const w=render(Unified);await flushPromises()
    const s=useUnifiedStore()
    const work=s.open('letter')
    window.dispatchEvent(new Event('offline'))
    stale.resolve({message:{...message('letter'),text:'outdated'}})
    await work
    expect(s.detail).toBeNull()
    expect(w.text()).not.toContain('outdated')
    api.request.mockResolvedValueOnce(page([message('letter')]))
      .mockResolvedValueOnce({message:{...message('letter'),text:'current content'}})
    window.dispatchEvent(new Event('online'));await flushPromises()
    await s.open('letter');await flushPromises()
    expect(w.text()).toContain('current content')
  })
  it('releases a stalled detail check and still removes the stale body on a later confirmed deletion',async()=>{
    vi.useFakeTimers()
    api.request.mockResolvedValueOnce(page([message('letter')]))
    const w=render(Unified);await flushPromises()
    const s=useUnifiedStore()
    s.detail={...message('letter'),text:'last body'}
    const pending=Promise.withResolvers()
    api.request.mockResolvedValueOnce(page([])).mockReturnValueOnce(pending.promise)
    const refresh=s.load({refresh:true})
    await flushPromises()
    await vi.advanceTimersByTimeAsync(20001)
    await refresh
    expect(w.text()).toContain('正文更新超时')
    expect(w.text()).toContain('last body')
    expect(s.loading).toBe(false)
    api.request.mockResolvedValueOnce(page([])).mockRejectedValueOnce({code:'NOT_FOUND'})
    await s.load({refresh:true})
    pending.resolve({message:message('letter')});await flushPromises()
    expect(s.detail).toBeNull()
    expect(w.text()).not.toContain('last body')
  })
  it('combines unread with search and never shows old-server results as filtered',async()=>{
    api.request.mockImplementation(async(_, {query})=>({...page([message('one')]),readState:query.readState}))
    const w=render(Unified);await flushPromises()
    const s=useUnifiedStore()
    s.features={...desktopFeatures}
    await w.get('[data-search-text]').setValue('收据')
    await w.get('[data-mail-search]').trigger('submit');await flushPromises()
    s.nextCursor='old'
    await w.get('[data-unread-only]').trigger('click');await flushPromises()
    expect(api.request.mock.calls.at(-1)[1].query).toEqual({source:'all',limit:50,search:'收据',searchField:'all',readState:'unread'})
    s.detail=message('one')
    api.request.mockResolvedValue({message:message('one')})
    let complete
    api.request.mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve}))
    const pending=s.load({refresh:true})
    s.applyOperation({state:'succeeded'},{kind:'read',ref:'one',unread:false})
    expect(s.items).toEqual([])
    expect(s.detail.unread).toBe(false)
    complete({...page([message('one')]),readState:'unread'});await pending
    expect(s.items).toEqual([])
    expect(s.detail.unread).toBe(false)
    api.request.mockResolvedValue(page([message('legacy')]))
    await s.load()
    expect(s.error).toBe('FILTER_UNAVAILABLE')
    expect(s.items).toEqual([])
    await w.get('[data-clear-search]').trigger('click');await flushPromises()
    expect(api.request.mock.calls.at(-1)[1].query).toEqual({source:'all',limit:50})
  })
  it('explains low storage without showing an empty result or repeating a failed search',async()=>{
    vi.useFakeTimers()
    api.request.mockRejectedValue({code:'STORAGE_FULL'})
    const w=render(Unified);await flushPromises()
    expect(w.text()).toContain('可用空间不足')
    expect(w.text()).not.toContain('暂无邮件')
    await vi.advanceTimersByTimeAsync(3000)
    expect(api.request).toHaveBeenCalledTimes(1)
  })
  it('keeps a pending reader search distinct from no results and retries the same field',async()=>{
    vi.useFakeTimers()
    api.request.mockResolvedValueOnce(page([])).mockRejectedValueOnce({code:'BODY_INDEX_PENDING'}).mockResolvedValue(page([message('real-hit')]))
    const w=render(Unified);await flushPromises()
    await w.get('[data-search-text]').setValue('学费')
    await w.get('[data-search-field]').setValue('body')
    await w.get('[data-mail-search]').trigger('submit');await flushPromises()
    expect(w.text()).toContain('正在整理邮件正文')
    expect(w.text()).not.toContain('未找到匹配邮件')
    await vi.advanceTimersByTimeAsync(1200);await flushPromises()
    expect(w.find('[data-message-ref="real-hit"]').exists()).toBe(true)
    expect(api.request.mock.calls.at(-1)[1].query).toMatchObject({search:'学费',searchField:'body'})
  })
  it('submits field and text to the server and clears back to the unfiltered collection',async()=>{
    api.request.mockImplementation(async(path,{query})=>page([message(query.search?'older-match':'head-mail')]))
    const w=render(Unified);await flushPromises()
    expect(w.find('[data-mail-search]').exists()).toBe(true)
    await w.get('[data-search-text]').setValue(' 收据 ');await w.get('[data-search-field]').setValue('subject')
    await w.get('[data-mail-search]').trigger('submit');await flushPromises()
    expect(api.request).toHaveBeenLastCalledWith('/unified/messages',expect.objectContaining({query:expect.objectContaining({search:'收据',searchField:'subject',source:'all'})}))
    expect(w.find('[data-message-ref="older-match"]').exists()).toBe(true)
    await w.get('[data-clear-search]').trigger('click');await flushPromises()
    expect(api.request.mock.calls.at(-1)[1].query.search).toBeUndefined()
    expect(w.find('[data-message-ref="head-mail"]').exists()).toBe(true)
  })
  it('keeps the applied search when selecting another account and refreshing',async()=>{
    api.request.mockResolvedValue(page([]));const w=render(Unified);await flushPromises()
    expect(w.find('[data-mail-search]').exists()).toBe(true)
    await w.get('[data-search-text]').setValue('invoice');await w.get('[data-search-field]').setValue('body')
    await w.get('[data-mail-search]').trigger('submit');await flushPromises()
    useUnifiedStore().select('external','1');await flushPromises()
    await w.get('[data-refresh]').trigger('click');await flushPromises()
    expect(api.request.mock.calls.at(-1)[1].query).toMatchObject({source:'external',accountId:'1',search:'invoice',searchField:'body'})
  })
  it('an older in-flight search cannot replace a newer search or reuse its selected body/cursor',async()=>{
    const s=storeOnly();expect(typeof s.setSearch).toBe('function')
    let oldResolve;api.request.mockImplementationOnce(()=>new Promise(resolve=>{oldResolve=resolve})).mockResolvedValueOnce(page([message('new-match')]))
    s.setSearch('old','subject');const pending=s.load()
    s.detail=message('old-detail');s.nextCursor='old-cursor'
    s.setSearch('new','sender');expect(s.detail).toBeNull();expect(s.nextCursor).toBeNull()
    await s.load();oldResolve(page([message('old-match')]));await pending
    expect(s.items.map(m=>m.ref)).toEqual(['new-match']);expect(s.search).toEqual({text:'new',field:'sender'})
  })
  it('append and refresh retain the search over the entire loaded range',async()=>{
    const s=storeOnly();expect(typeof s.setSearch).toBe('function')
    const items=Array.from({length:120},(_,i)=>({...message('match-'+i),receivedAt:1000-i}))
    api.request.mockImplementation(async(path,{query})=>{const start=query.cursor?Number(query.cursor):0;return {...page(items.slice(start,start+50)),nextCursor:start+50<items.length?String(start+50):null}})
    s.setSearch('needle','all');await s.load();await s.load({append:true});await s.load({refresh:true})
    expect(s.items).toHaveLength(100);expect(s.nextCursor).toBe('100')
    expect(api.request.mock.calls.every(([,options])=>options.query.search==='needle'&&options.query.searchField==='all')).toBe(true)
  })
  it('restarts a search from the newest matching local mail if the external source drops during append',async()=>{
    const s=storeOnly()
    const localHead={...message('local-head','cloud-mail'),receivedAt:30}
    const external={...message('external-head'),receivedAt:20}
    const localTail=message('local-tail','cloud-mail')
    s.setSearch('收据','body')
    api.request.mockResolvedValueOnce({...page([localHead,external]),nextCursor:'mixed-page'})
    await s.load()
    api.request.mockImplementation(async(path,{query})=>({
      ...page(query.cursor?[localTail]:[localHead,localTail]),
      incomplete:true,resetRequired:true,sources:{local:'ready',external:'unavailable'}
    }))

    await s.load({append:true})

    expect(s.items.map(row=>row.ref)).toEqual(['local-head','local-tail'])
    expect(s.nextCursor).toBeNull()
    expect(s.incomplete).toBe(true)
    expect(api.request.mock.calls.slice(1).map(([,options])=>options.query)).toEqual([
      {source:'all',limit:50,search:'收据',searchField:'body',cursor:'mixed-page'},
      {source:'all',limit:50,search:'收据',searchField:'body'}
    ])
  })
  it('clears visible draft search text as well as applied state when the owner session resets stores',async()=>{
    api.request.mockResolvedValue(page([]));const w=render(Unified);await flushPromises()
    await w.get('[data-search-text]').setValue('private query');await w.get('[data-search-field]').setValue('body')
    await w.get('[data-mail-search]').trigger('submit');await flushPromises()
    session.advance();useUnifiedStore().$reset();await flushPromises()
    expect(w.get('[data-search-text]').element.value).toBe('');expect(w.get('[data-search-field]').element.value).toBe('all')
  })
})

describe('background refresh of a paginated inbox',()=>{
  const rows=()=>Array.from({length:200},(_,i)=>({...message('mail-'+(i+1)),receivedAt:1000-i}))
  const result=(items,prefix,query={})=>{
    const offset=query.cursor?Number(query.cursor.split(':')[1]):0
    return {...page(items.slice(offset,offset+50)),nextCursor:offset+50<items.length?`${prefix}:${offset+50}`:null}
  }
  function storeOnly(){setActivePinia(createPinia());session.advance();session.authenticated=true;return useUnifiedStore()}
  it('times out a stalled second page without replacing the snapshot or hiding the open letter',async()=>{
    vi.useFakeTimers()
    const s=storeOnly(), items=rows(), stalled=Promise.withResolvers()
    api.request.mockImplementation(async (_,o)=>result(items,'old',o.query))
    await s.load();await s.load({append:true})
    s.detail={...items[74],text:'preserved'}
    const fresh=[{...message('new'),receivedAt:1100},...items]
    api.request.mockResolvedValueOnce(result(fresh,'new')).mockReturnValueOnce(stalled.promise)
    const work=s.load({refresh:true})
    await flushPromises()
    const signal=api.request.mock.calls.at(-1)[1].signal
    await vi.advanceTimersByTimeAsync(20001)
    expect(signal.aborted).toBe(true)
    await work
    expect(s.loading).toBe(false)
    expect(s.error).toBe('LIST_TIMEOUT')
    expect(s.nextCursor).toBe('old:100')
    expect(s.items[0].ref).toBe('mail-1')
    expect(s.detail.text).toBe('preserved')
    api.request.mockImplementation(async (_,o)=>result(fresh,'new',o.query))
    await s.load({refresh:true})
    stalled.resolve(page([]));await flushPromises()
    expect(s.items[0].ref).toBe('new')
    expect(s.nextCursor).toBe('new:150')
    expect(s.detail.text).toBe('preserved')
    expect(s.error).toBe('')
  })
  it('reconnects the inbox once without replaying a write or accepting a pre-disconnect result',async()=>{
    vi.useFakeTimers()
    const pending=Promise.withResolvers(), write=Promise.withResolvers(), recovery=Promise.withResolvers()
    api.request.mockResolvedValueOnce(page([message('seen')])).mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(write.promise).mockReturnValueOnce(recovery.promise)
    const w=render(Unified);await flushPromises()
    const s=useUnifiedStore()
    await vi.advanceTimersByTimeAsync(10000)
    const change=s.mutate('read','seen',{unread:false})
    window.dispatchEvent(new Event('offline'));await flushPromises()
    expect(w.text()).toContain('浏览器已离线')
    expect(api.request.mock.calls[1][1].signal.aborted).toBe(true)
    expect(api.request.mock.calls[2][1].signal.aborted).toBe(false)
    window.dispatchEvent(new Event('online'))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(api.request).toHaveBeenCalledTimes(4)
    write.resolve({operation:{state:'succeeded'}});await change
    recovery.resolve(page([message('new'),message('seen')]));await flushPromises()
    pending.resolve(page([]));await flushPromises()
    expect(s.items.map(m=>m.ref)).toEqual(['new','seen'])
    expect(s.items[1].unread).toBe(false)
    expect(s.error).toBe('')
    expect(api.request.mock.calls.filter(([,o])=>o.method==='POST')).toHaveLength(1)
  })
  async function visitDiagnosis(){
    const pinia=createPinia()
    session.advance()
    session.authenticated=true
    const visit=async component=>{
      const view=mount(component,{attachTo:document.body,global:{plugins:[pinia]}})
      wrappers.push(view)
      await flushPromises()
      return view
    }
    const leave=view=>{wrappers.splice(wrappers.indexOf(view),1);view.unmount()}
    const accounts=[{...account,id:'2',address:'other@test'},account]
    let items=rows()
    let unavailable=false
    api.request.mockImplementation(async(path,options)=>{
      if(path==='/external/accounts')return {accounts}
      if(path==='/external/accounts/1' && options.method==='DELETE'){
        accounts.pop()
        unavailable=true
        return {}
      }
      if(unavailable)throw Object.assign(new Error(),{code:'SYNC_UNAVAILABLE'})
      if(path==='/unified/messages')return result(items,'page',options.query)
      if(path==='/unified/messages/mail-75'){
        const row=items.find(i=>i.ref==='mail-75')
        if(!row)throw Object.assign(new Error(),{code:'NOT_FOUND'})
        return {message:{...row,text:'reading here',attachments:[{id:'att',filename:'report.txt'}]}}
      }
      throw Error('Unexpected request')
    })
    const s=useUnifiedStore(pinia)
    s.accounts=accounts
    s.setSearch('Test','subject')
    const inbox=await visit(Unified)
    await s.load({append:true});await flushPromises()
    inbox.get('.message-list').element.scrollTop=4200
    await inbox.get('[data-message-ref="mail-75"]').trigger('click');await flushPromises()
    inbox.get('.message-detail').element.scrollTop=320
    await inbox.get('.attention-banner button').trigger('click')
    expect(routing.push).toHaveBeenCalledWith('/settings?health=attention#external-mailboxes')
    leave(inbox)
    routing.query={health:'attention'}
    const settings=await visit(Binding)
    return {s,settings,remove:()=>{items=items.filter(i=>i.ref!=='mail-75')},back:async()=>{
      await settings.findAll('button').find(b=>b.text().includes('返回邮件')).trigger('click')
      leave(settings)
      routing.query={}
      return visit(Unified)
    }}
  }
  it('takes the reader directly to the affected mailbox, with no address or ref in the URL',async()=>{
    const {settings}=await visitDiagnosis()
    expect(settings.findAll('.summary').map(b=>b.attributes('aria-expanded'))).toEqual(['false','true'])
    expect(document.activeElement).toBe(settings.findAll('.summary')[1].element)
  })
  it('returns to the second page, scroll positions and keyboard target after diagnosis',async()=>{
    const {back,s}=await visitDiagnosis()
    const w=await back()
    expect(s.items).toHaveLength(100)
    expect(s.nextCursor).toBe('page:100')
    expect(w.get('[data-search-text]').element.value).toBe('Test')
    expect(w.get('.message-list').element.scrollTop).toBe(4200)
    expect(w.get('.message-detail').element.scrollTop).toBe(320)
    expect(w.get('.message-detail').text()).toContain('reading here')
    expect(document.activeElement).toBe(w.get('.message-detail').element)
    await w.get('.detail-actions button').trigger('click')
    expect(document.activeElement).toBe(w.get('[data-message-ref="mail-75"]').element)
  })
  it('drops the old reading position, body and download after a confirmed source deletion',async()=>{
    const {back,remove}=await visitDiagnosis()
    remove()
    const w=await back()
    expect(w.find('a[download]').exists()).toBe(false)
    expect(w.text()).not.toContain('reading here')
    expect(w.get('.message-detail').element.scrollTop).toBe(0)
    expect(w.find('[data-message-ref="mail-75"]').exists()).toBe(false)
    expect(w.find('[data-message-ref="mail-76"]').exists()).toBe(true)
  })
  it.each(['select','reset'])('forgets reading position on %s even with identical message refs',async action=>{
    const {back,s}=await visitDiagnosis()
    if(action==='reset'){session.advance();s.$reset()}else s.select('external','2')
    const w=await back()
    expect(s.items).toHaveLength(50)
    expect(w.get('.message-list').element.scrollTop).toBe(0)
    expect(w.text()).not.toContain('reading here')
  })
  it('rejects a mismatched detail response before offering any action on another message',async()=>{
    const s=storeOnly()
    api.request.mockResolvedValue({message:message('wrong')})
    await s.open('expected')
    expect(s.detail).toBeNull()
    expect(s.detailError).toBe('INVALID_RESPONSE')
  })
  it('does not show a disconnected mailbox on return to all mail even if the next refresh fails',async()=>{
    const {settings,back,s}=await visitDiagnosis()
    const click=async label=>{
      await settings.findAll('.diagnosis[aria-hidden=false] button').find(b=>b.text()===label).trigger('click')
      await flushPromises()
    }
    await click('解绑');await click('确认解绑')
    expect(s.accounts.map(a=>a.id)).toEqual(['2'])
    const w=await back()
    expect(w.text()).not.toContain('reading here')
    expect(w.find('a[download]').exists()).toBe(false)
    expect(s.items).toHaveLength(0)
    expect(s.error).toBe('SYNC_UNAVAILABLE')
  })
  it('discards late detail and refresh responses on confirmed account removal but keeps unrelated mail',async()=>{
    const s=storeOnly()
    const other={...account,id:'2'}
    const mixed=[message('gone'),message('local','cloud-mail'),{...message('keep'),accountId:'2'}]
    s.accounts=[account,other];s.items=mixed
    let finishOpen,finishList
    api.request.mockImplementation(async path=>{
      if(path==='/external/accounts')return {accounts:[other]}
      if(path==='/unified/messages')return new Promise(resolve=>{finishList=resolve})
      return new Promise(resolve=>{finishOpen=resolve})
    })
    const opening=s.open('gone'),list=s.load({refresh:true})
    await s.loadAccounts()
    finishOpen({message:mixed[0]});finishList(page(mixed))
    await Promise.all([opening,list])
    expect(s.detail).toBeNull()
    expect(s.items.map(i=>i.ref)).toEqual(['local','keep'])
    expect(s.loading).toBe(false)
  })
  it('retains current mail and account on a failed status update',async()=>{
    const s=storeOnly()
    s.accounts=[account];s.items=[message('still-here')];s.detail=s.items[0]
    api.request.mockRejectedValue(new Error('offline'))
    await s.loadAccounts()
    expect(s.accountsError).toBeTruthy()
    expect(s.detail.ref).toBe('still-here')
    expect(s.accounts).toHaveLength(1)
  })
  it('the actual ten-second timer retains loaded older pages',async()=>{
    vi.useFakeTimers();let phase='initial';const items=rows()
    api.request.mockImplementation(async(path,options)=>result(items,phase,options.query))
    const w=render(Unified);await flushPromises();const store=useUnifiedStore();await store.load({append:true})
    expect(store.items).toHaveLength(100);phase='refresh'
    await vi.advanceTimersByTimeAsync(10000);await flushPromises()
    expect(store.items).toHaveLength(100);expect(w.find('[data-message-ref="mail-75"]').exists()).toBe(true)
    expect(store.nextCursor).toBe('refresh:100')
  })
  it('the refresh button retains the loaded range as well',async()=>{
    const items=rows();api.request.mockImplementation(async(path,options)=>result(items,'page',options.query))
    const w=render(Unified);await flushPromises();const store=useUnifiedStore();await store.load({append:true})
    await w.get('[data-refresh]').trigger('click');await flushPromises()
    expect(store.items).toHaveLength(100);expect(w.find('[data-message-ref="mail-75"]').exists()).toBe(true)
  })
  it('new head mail retains the prior oldest row and a continuous append cursor',async()=>{
    let items=rows(),phase='initial';api.request.mockImplementation(async(path,options)=>result(items,phase,options.query))
    const store=storeOnly();await store.load();await store.load({append:true})
    items=[...Array.from({length:5},(_,i)=>({...message('new-'+i),receivedAt:1100-i})),...items];phase='refresh'
    await store.load({refresh:true})
    expect(store.items.some(row=>row.ref==='mail-100')).toBe(true);expect(store.nextCursor).toBe('refresh:150')
    expect(store.items.map(row=>row.ref)).toEqual(items.slice(0,150).map(row=>row.ref))
    await store.load({append:true});expect(store.items.map(row=>row.ref)).toEqual(items.slice(0,200).map(row=>row.ref))
  })
  it('does not turn refresh padding into an extra requested page per arrival',async()=>{
    let items=rows()
    api.request.mockImplementation(async(path,options)=>result(items,'page',options.query))
    const store=storeOnly();await store.load()
    for(let i=1;i<=5;i++){
      items=[{...message('arrival-'+i),receivedAt:1100+i},...items]
      const before=api.request.mock.calls.length
      await store.load({refresh:true})
      expect(api.request.mock.calls.length-before).toBe(2)
      expect(store.items.map(row=>row.ref)).toEqual(items.slice(0,100).map(row=>row.ref))
      expect(store.nextCursor).toBe('page:100')
    }
    await store.load({append:true})
    const oldest=store.items.at(-1).ref
    items=[{...message('after-append'),receivedAt:1200},...items]
    await store.load({refresh:true})
    expect(store.items.some(row=>row.ref===oldest)).toBe(true)
    expect(store.nextCursor).toBe('page:200')
    store.setSearch('new scope')
    await store.load({refresh:true})
    expect(store.items).toHaveLength(50)
  })
  it('retains a selected row from the refresh tail across another arrival',async()=>{
    let items=rows()
    api.request.mockImplementation(async(path,options)=>path==='/unified/messages'
      ?result(items,'page',options.query):{message:{...items[99],text:'Reading'}})
    const store=storeOnly();await store.load()
    items.unshift({...message('first'),receivedAt:1100})
    await store.load({refresh:true})
    await store.open('mail-99')
    items.unshift({...message('second'),receivedAt:1101})
    await store.load({refresh:true})
    expect(store.items[100].ref).toBe('mail-99')
    expect(store.detail.text).toBe('Reading')
  })
  it('removes deleted older rows and revalidates their selected body',async()=>{
    let items=rows(),removed=false
    api.request.mockImplementation(async(path,options)=>{
      if(path==='/unified/messages')return result(items,'page',options.query)
      if(removed)throw Object.assign(new Error(),{code:'NOT_FOUND'})
      return {message:{...items[74],text:'older body',attachments:[]}}
    })
    const store=storeOnly();await store.load();await store.load({append:true});await store.open('mail-75')
    items=items.filter(row=>row.ref!=='mail-75');removed=true;await store.load({refresh:true})
    expect(store.items.some(row=>row.ref==='mail-75')).toBe(false);expect(store.detail).toBeNull()
  })
  it('keeps the old visible range with an error if a later refresh page fails',async()=>{
    let phase='initial';const items=rows()
    api.request.mockImplementation(async(path,options)=>{if(phase==='refresh'&&options.query.cursor)throw Object.assign(new Error(),{code:'SYNC_UNAVAILABLE'});return result(items,phase,options.query)})
    const store=storeOnly();await store.load();await store.load({append:true});const before=store.items.map(row=>row.ref)
    phase='refresh';await store.load({refresh:true})
    expect(store.items.map(row=>row.ref)).toEqual(before);expect(store.error).toBe('SYNC_UNAVAILABLE');expect(store.loading).toBe(false)
  })
  it('does not let a later refresh page overwrite a newly selected mailbox',async()=>{
    let phase='initial',resolvePage;const items=rows()
    api.request.mockImplementation(async(path,options)=>{
      if(options.query.accountId==='other')return page([message('other-mailbox')])
      if(phase==='refresh'&&options.query.cursor)return new Promise(resolve=>{resolvePage=resolve})
      return result(items,phase,options.query)
    })
    const store=storeOnly();await store.load();await store.load({append:true});phase='refresh'
    const pending=store.load({refresh:true});await flushPromises();expect(typeof resolvePage).toBe('function')
    store.select('external','other');await store.load();resolvePage(result(items,'refresh',{cursor:'refresh:50'}));await pending
    expect(store.items.map(row=>row.ref)).toEqual(['other-mailbox']);expect(store.selection.accountId).toBe('other')
  })
  it('resets a partial source and starts at a fresh head when it recovers',async()=>{
    let phase='initial';const items=rows()
    api.request.mockImplementation(async(path,options)=>phase==='outage'?{...page([message('local-only','cloud-mail')]),incomplete:true,resetRequired:true,sources:{local:'ready',external:'unavailable'}}:result(items,phase,options.query))
    const store=storeOnly();await store.load();await store.load({append:true});phase='outage';await store.load({refresh:true})
    expect(store.items.map(row=>row.ref)).toEqual(['local-only']);expect(store.resetRequired).toBe(true);expect(store.nextCursor).toBeNull()
    phase='recovered';const before=api.request.mock.calls.length;await store.load({refresh:true})
    expect(api.request.mock.calls.length-before).toBe(1);expect(store.items).toHaveLength(50);expect(store.nextCursor).toBe('recovered:50');expect(store.incomplete).toBe(false)
  })
})

describe('selected detail revalidation', () => {
  it('removes cached body and attachment links after source deletion is confirmed', async () => {
    let removed=false
    api.request.mockImplementation(async path=>{
      if(path==='/unified/messages')return page(removed?[]:[message('deleted')])
      if(removed)throw Object.assign(new Error(),{code:'NOT_FOUND'})
      return {message:{...message('deleted'),text:'Cached deleted body',attachments:[{id:'a',filename:'old.txt',size:1}]}}
    })
    const w=render(Unified);await flushPromises();await useUnifiedStore().open('deleted');await flushPromises()
    expect(w.text()).toContain('Cached deleted body');expect(w.find('a[download]').exists()).toBe(true)
    removed=true;await useUnifiedStore().load();await flushPromises()
    expect(useUnifiedStore().detail).toBeNull();expect(w.text()).not.toContain('Cached deleted body');expect(w.find('a[download]').exists()).toBe(false)
  })
  it('keeps and updates an existing selected message outside the newest list page',async()=>{
    let newerPage=false
    api.request.mockImplementation(async path=>path==='/unified/messages'?{...page(newerPage?[]:[message('older')]),nextCursor:newerPage?'newer-page-cursor':null}:{message:{...message('older'),text:newerPage?'Still retained body':'Initial body',attachments:[]}})
    render(Unified);await flushPromises();const store=useUnifiedStore();await store.open('older')
    newerPage=true;await store.load()
    expect(store.detail.ref).toBe('older');expect(store.detail.text).toBe('Still retained body');expect(store.nextCursor).toBe('newer-page-cursor')
  })
  it('does not erase a newly selected message when an older detail check returns404 late',async()=>{
    let refreshing=false,rejectOld
    api.request.mockImplementation(async path=>{
      if(path==='/unified/messages')return page(refreshing?[]:[message('old'),message('new')])
      if(path.endsWith('/old')&&refreshing)return new Promise((_,reject)=>{rejectOld=reject})
      const ref=path.endsWith('/new')?'new':'old';return {message:{...message(ref),text:ref+' body',attachments:[]}}
    })
    render(Unified);await flushPromises();const store=useUnifiedStore();await store.open('old')
    refreshing=true;const refresh=store.load();await flushPromises();await store.open('new')
    if(rejectOld)rejectOld(Object.assign(new Error(),{code:'NOT_FOUND'}))
    await refresh;expect(store.detail.ref).toBe('new');expect(store.detail.text).toBe('new body')
  })
  it('preserves cached body with an honest error during temporary source outage',async()=>{
    let outage=false
    api.request.mockImplementation(async path=>{
      if(path==='/unified/messages')return outage?{...page([]),incomplete:true,sources:{local:'ready',external:'unavailable'}}:page([message('retained')])
      if(outage)throw Object.assign(new Error(),{code:'SYNC_UNAVAILABLE'})
      return {message:{...message('retained'),text:'Retained during outage',attachments:[]}}
    })
    render(Unified);await flushPromises();const store=useUnifiedStore();await store.open('retained')
    outage=true;await store.load();expect(store.detail.text).toBe('Retained during outage');expect(store.detailError).toBe('SYNC_UNAVAILABLE')
  })
  it('revalidates the body error after the source recovers into the first page',async()=>{
    let phase='initial'
    api.request.mockImplementation(async path=>{
      if(path==='/unified/messages')return page(phase==='outage'?[]:[message('recovered')])
      if(phase==='outage')throw Object.assign(new Error(),{code:'SYNC_UNAVAILABLE'})
      return {message:{...message('recovered'),text:phase==='ready'?'Recovered body':'Initial body',attachments:[]}}
    })
    render(Unified);await flushPromises();const store=useUnifiedStore();await store.open('recovered')
    phase='outage';await store.load();expect(store.detailError).toBe('SYNC_UNAVAILABLE')
    phase='ready';await store.load();expect(store.detailError).toBe('');expect(store.detail.text).toBe('Recovered body')
  })
  it('does not let a detail check begun during a read overwrite its confirmed result',async()=>{
    let refreshing=false,resolveRead,resolveDetail
    api.request.mockImplementation(async path=>{
      if(path==='/unified/messages')return page(refreshing?[]:[message('reading')])
      if(path.endsWith('/read'))return new Promise(resolve=>{resolveRead=resolve})
      if(refreshing)return new Promise(resolve=>{resolveDetail=resolve})
      return {message:{...message('reading'),text:'Body',attachments:[]}}
    })
    render(Unified);await flushPromises();const store=useUnifiedStore();await store.open('reading')
    const read=store.mutate('read','reading',{unread:false});await flushPromises()
    refreshing=true;const refresh=store.load();await flushPromises()
    resolveRead({operation:{state:'succeeded'}});await read
    if(resolveDetail)resolveDetail({message:{...message('reading'),text:'Body',attachments:[]}})
    await refresh;expect(store.detail.unread).toBe(false)
  })
})

describe('mailbox sidebar', () => {
  it('keeps a phone rail present while full mailbox names can expand', async () => {
    api.request.mockResolvedValue({accounts:[account]})
    const w=render(Sidebar)
    expect(w.find('[aria-label="邮箱导航"]').exists()).toBe(true)
    expect(w.find('[data-mailbox-panel]').exists()).toBe(true)
    await w.get('[aria-label="展开邮箱列表"]').trigger('click')
    expect(w.get('[aria-label="展开邮箱列表"]').attributes('aria-expanded')).toBe('true')
    await flushPromises()
    expect(w.text()).toContain('qq@test')
    api.request.mockResolvedValue(page([message('same')]))
    useUnifiedStore().items=[message('same')]
    await w.get('[data-select-all]').trigger('click')
    expect(useUnifiedStore().items[0]?.ref).toBe('same')
    expect(useUnifiedStore().selection).toEqual({source:'all',accountId:null})
  })
})
describe('unified mailbox', () => {
  it('routes read/delete/download using the exact opaque source ref and waits for confirmation', async () => {
    const ref='external-opaque-1'
    api.request.mockImplementation(async (path,options) => {
      if(path==='/unified/messages') return page([message(ref),message('local-opaque-1','cloud-mail')])
      if(path.endsWith('/read')) return {operation:{id:'op',state:'queued',kind:'mark-read'}}
      if(path==='/external/operations/op') return {operation:{id:'op',state:'succeeded'}}
      if(path.endsWith('/trash')) return {operation:{state:'failed',errorCode:'PROVIDER_UNAVAILABLE'}}
      return {message:{...message(ref),text:'Body',attachments:[{id:'1',filename:'original.bin',size:9}]}}
    })
    const w=render(Unified); await flushPromises()
    await w.get('[data-message-ref="external-opaque-1"]').trigger('click'); await flushPromises()
    expect(w.get('a[download]').attributes('href')).toBe('/api/unified/messages/external-opaque-1/attachments/1')
    await w.get('[data-mark-read]').trigger('click'); await flushPromises()
    expect(useUnifiedStore().detail.unread).toBe(true)
    await w.get('[data-check-operation]').trigger('click'); await flushPromises()
    expect(useUnifiedStore().detail.unread).toBe(false)
    await w.get('[data-trash]').trigger('click'); await w.get('[data-confirm-trash]').trigger('click'); await flushPromises()
    expect(w.text()).toContain('PROVIDER_UNAVAILABLE')
    expect(useUnifiedStore().items).toHaveLength(2)
    expect(api.request).toHaveBeenCalledWith('/unified/messages/external-opaque-1/trash',expect.anything())
  })
  it('shows incomplete source recovery and discards the unusable cursor', async () => {
    api.request.mockResolvedValueOnce({...page([message('partial')]),incomplete:true,resetRequired:true,nextCursor:null,sources:{local:'ready',external:'unavailable'}}).mockResolvedValue(page([message('recovered')]))
    const w=render(Unified); await flushPromises()
    expect(w.text()).toContain('不完整')
    await w.get('[data-refresh]').trigger('click'); await flushPromises()
    expect(w.text()).toContain('Test mail')
    expect(w.find('[data-message-ref="partial"]').exists()).toBe(false)
    expect(api.request.mock.calls[1][1].query.cursor).toBeUndefined()
  })
  it('shows local index initialization instead of an empty success and retries with a bound', async () => {
    vi.useFakeTimers()
    api.request.mockRejectedValue(Object.assign(new Error(),{code:'LOCAL_INDEX_NOT_READY'}))
    const w=render(Unified); await flushPromises()
    expect(w.text()).toContain('初始化')
    await vi.advanceTimersByTimeAsync(31000); await flushPromises()
    expect(api.request.mock.calls.length).toBeLessThanOrEqual(5)
    expect(w.text()).not.toContain('暂无邮件')
  })
  it('does not restore old owner mail after a session change', async () => {
    let resolve; api.request.mockReturnValue(new Promise(r=>resolve=r))
    const w=render(Unified); session.advance()
    resolve(page([message('old-owner')])); await flushPromises()
    expect(w.find('[data-message-ref="old-owner"]').exists()).toBe(false)
  })
  it('keeps same numeric IDs in different sources separate and uses the selected source sender', async()=>{
    const local=message('local-1','cloud-mail'),external=message('external-1')
    api.request.mockImplementation(async path=>path==='/unified/messages'?page([local,external]):path.endsWith('/read')?{operation:{state:'succeeded'}}:{message:{...external,text:'External body',attachments:[]}})
    const w=render(Unified);await flushPromises()
    useUnifiedStore().localAccounts=[{accountId:1,address:'local-alias@test'}];useUnifiedStore().accounts=[{...account,address:'external-alias@test'}];await flushPromises()
    expect(w.findAll('[data-message-ref]')).toHaveLength(2)
    expect(w.get('[data-message-ref="local-1"]').text()).toContain('local-alias@test')
    expect(w.get('[data-message-ref="external-1"]').text()).toContain('external-alias@test')
    expect(w.get('[data-message-ref="local-1"]').text()).not.toContain('本地邮箱 1')
    await w.get('[data-message-ref="external-1"]').trigger('click');await flushPromises()
    useUiStore().externalComposerRef={open:vi.fn()}
    const reply=w.findAll('button').find(b=>b.text()==='回复')
    await reply.trigger('click')
    expect(useUiStore().externalComposerRef.open).toHaveBeenCalledWith(expect.objectContaining({ref:'external-1',source:'external',accountId:'1'}),'reply')
    await w.get('[data-mark-read]').trigger('click');await flushPromises()
    expect(api.request).toHaveBeenCalledWith('/unified/messages/external-1/read',expect.objectContaining({body:{unread:false}}))
    expect(storeRow('local-1').unread).toBe(true);expect(storeRow('external-1').unread).toBe(false)
  })
  it('discards a late body after source selection changes even when the owner did not change',async()=>{
    let resolve
    api.request.mockImplementation(path=>path==='/unified/messages'?Promise.resolve(page([message('external-old')])):new Promise(r=>resolve=r))
    const w=render(Unified);await flushPromises();await w.get('[data-message-ref="external-old"]').trigger('click')
    useUnifiedStore().select('external','other-account');await flushPromises()
    resolve({message:{...message('external-old'),text:'Private old body',attachments:[]}});await flushPromises()
    expect(w.text()).not.toContain('Private old body')
    expect(useUnifiedStore().detail).toBeNull()
  })
  it('rejects old owner account and operation results before they write real state',async()=>{
    let resolveAccounts,resolveOperation
    api.request.mockImplementation(path=>path==='/unified/messages'?Promise.resolve(page([message('owned')])):path==='/external/accounts'?new Promise(r=>resolveAccounts=r):path.endsWith('/read')?new Promise(r=>resolveOperation=r):Promise.resolve({message:{...message('owned'),text:'body'}}))
    const w=render(Unified);await flushPromises();const store=useUnifiedStore();store.loadAccounts()
    await w.get('[data-message-ref="owned"]').trigger('click');await flushPromises()
    await w.get('[data-mark-read]').trigger('click')
    session.advance();store.$reset()
    resolveAccounts({accounts:[account]});resolveOperation({operation:{id:'old-op',state:'succeeded'}});await flushPromises()
    expect(store.accounts).toEqual([]);expect(store.operation).toBeNull();expect(store.detail).toBeNull()
  })
})
describe('external binding', () => {
  it('binds a manual school mailbox with explicit encrypted IMAP and mandatory STARTTLS SMTP settings',async()=>{
    const school={id:'school-1',provider:'school',address:'student@school.test',status:'pending',errorCode:null}
    api.request.mockImplementation(async path=>path==='/external/accounts'?{accounts:[]}:{account:school})
    const w=render(Binding);await flushPromises();await w.findAll('button').find(b=>b.text().includes('绑定邮箱')).trigger('click')
    await w.findAll('select')[0].setValue('school');await w.get('input[type="email"]').setValue('student@school.test');await w.get('input[type="password"]').setValue('app-pass')
    const fields=w.get('fieldset').findAll('input');await fields[0].setValue('imap.school.test');await fields[2].setValue('smtp.school.test');await fields[3].setValue('587');await w.get('fieldset select').setValue('starttls')
    api.request.mockImplementation(async(path,options)=>path==='/external/accounts'&&options?.method!=='POST'?{accounts:[school]}:{account:school})
    await w.get('form').trigger('submit');await flushPromises()
    expect(api.request).toHaveBeenCalledWith('/external/accounts',expect.objectContaining({method:'POST',body:{provider:'school',address:'student@school.test',credentials:{authType:'password',password:'app-pass',config:{imap:{host:'imap.school.test',port:993,secure:true},smtp:{host:'smtp.school.test',port:587,requireTLS:true}}}}}))
    expect(w.get('.bound-account').text()).toContain('等待验证')
  })
  it('refuses an off-provider OAuth consent URL and keeps the account unverified',async()=>{
    const gmail={...account,provider:'gmail',status:'pending',errorCode:null}
    api.request.mockResolvedValue({accounts:[gmail]});const w=render(Binding);await flushPromises();await w.get('[data-reauth="1"]').trigger('click')
    api.request.mockImplementation(async path=>path.endsWith('/oauth/start')?{authorizationUrl:'https://evil.test/steal'}:{account:gmail})
    await w.get('form').trigger('submit');await flushPromises()
    expect(api.request.mock.calls.some(([path])=>path.endsWith('/credentials'))).toBe(false)
    expect(w.get('[role="alert"]').text()).toBe('授权地址未通过校验，已阻止跳转。（INVALID_AUTHORIZATION_URL）')
    expect(api.request.mock.calls.some(([path])=>path.endsWith('/connect'))).toBe(false)
    expect(w.get('.bound-account').text()).toContain('等待验证')
  })
  it('clears credentials and closes the active form when the owner changes without remounting',async()=>{
    api.request.mockResolvedValue({accounts:[account]});const w=render(Binding);await flushPromises()
    await w.get('[data-reauth="1"]').trigger('click');await w.get('input[type="password"]').setValue('old-owner-secret')
    owner.store.user.email='next-owner@test';await flushPromises()
    expect(w.find('input[type="password"]').exists()).toBe(false)
  })
  it('discards OAuth hints after display and never trusts them as a successful sync',async()=>{
    api.request.mockResolvedValue({accounts:[account]})
    for(const hint of ['refused','cancelled','attention','active','private-reason']){
      routing.query={externalOAuth:hint,health:'attention'}
      const w=render(Binding);await flushPromises()
      if(hint==='refused')expect(w.get('[role="alert"]').text()).toContain('收发登录未通过')
      if(hint==='cancelled')expect(w.text()).toContain('官方授权未完成')
      if(hint==='attention')expect(w.text()).toContain('请核对下方邮箱')
      expect(w.text()).not.toContain('private-reason')
      expect(w.get('.summary').text()).not.toContain('已同步')
      expect(routing.replace).toHaveBeenCalledWith(expect.objectContaining({query:{health:'attention'}}))
    }
  })
  it('distinguishes a rejected replacement from a later sync failure and never retries the password',async()=>{
    api.request.mockResolvedValue({accounts:[account],features:desktopFeatures})
    const w=render(Binding);await flushPromises()
    await w.get('[data-reauth="1"]').trigger('click')
    const refused={response:{data:{error:{code:'AUTH_REQUIRED'}}}}
    api.request.mockRejectedValueOnce(refused)
    await w.get('input[type="password"]').setValue('private')
    await w.get('form').trigger('submit');await flushPromises()
    expect(w.get('[role="alert"]').text()).toContain('本次未替换原配置')
    expect(w.get('input[type="password"]').element.value).toBe('')
    expect(api.request.mock.calls.some(([path])=>path.endsWith('/connect'))).toBe(false)
    api.request.mockResolvedValueOnce({account:{...account,status:'pending'}}).mockRejectedValueOnce(refused)
    await w.get('input[type="password"]').setValue('correct')
    await w.get('form').trigger('submit');await flushPromises()
    expect(w.get('[role="alert"]').text()).toContain('已保存')
    expect(w.get('[role="alert"]').text()).not.toContain('未替换')
    expect(api.request.mock.calls.filter(([path])=>path.endsWith('/credentials'))).toHaveLength(2)
  })
  it('requires explicit resume before reauthorizing a paused mailbox',async()=>{
    api.request.mockResolvedValue({accounts:[{...account,status:'paused'}]})
    const w=render(Binding);await flushPromises()
    expect(w.get('[data-reauth="1"]').element.disabled).toBe(true)
    expect(w.text()).toContain('恢复并验证')
  })
  it('offers password re-auth without persisting credentials or declaring pending connected', async () => {
    api.request.mockResolvedValue({accounts:[account]})
    const storage=vi.spyOn(Storage.prototype,'setItem')
    const w=render(Binding); await flushPromises()
    await w.get('[data-reauth="1"]').trigger('click')
    await w.get('input[type="password"]').setValue('private-app-password')
    api.request.mockImplementation(async path=>path==='/external/accounts'?{accounts:[{...account,status:'pending',errorCode:null}]}:{account:{...account,status:'pending',errorCode:null}})
    await w.get('form').trigger('submit'); await flushPromises()
    expect(w.text()).toContain('等待验证')
    expect(w.find('input[type="password"]').exists()).toBe(false)
    expect(storage.mock.calls.flat().join()).not.toContain('private-app-password')
    expect(api.request).toHaveBeenCalledWith('/external/accounts/1/credentials',expect.objectContaining({method:'PUT',body:expect.objectContaining({password:'private-app-password'})}))
    storage.mockRestore()
  })
  it('keeps Proton ready pending until actual connection and supports successive MFA challenges',async()=>{
    const proton={...account,provider:'proton',status:'pending'}
    api.request.mockResolvedValue({accounts:[proton]})
    const w=render(Binding);await flushPromises();await w.get('[data-reauth="1"]').trigger('click')
    await w.findAll('input[type="password"]')[0].setValue('proton-private')
    api.request.mockImplementation(async path=>path==='/external/accounts'?{accounts:[proton]}:path.endsWith('/start')?{step:'totp',state:'one-use-state',expiresIn:300}:path.endsWith('/complete')?{step:'ready'}:{account:proton})
    await w.get('form').trigger('submit');await flushPromises()
    expect(w.find('input[type="password"]').exists()).toBe(false)
    await w.get('input[autocomplete="one-time-code"]').setValue('123456')
    await w.get('form').trigger('submit');await flushPromises()
    expect(w.get('.bound-account').text()).toContain('等待验证');expect(w.get('.bound-account').text()).not.toContain('已同步')
    expect(api.request).toHaveBeenCalledWith('/external/accounts/1/proton/complete',expect.objectContaining({body:{state:'one-use-state',code:'123456'}}))
    expect(w.html()).not.toContain('one-use-state')
  })
  it('does not restore old owner form notices or provider status after reauthentication finishes late',async()=>{
    let resolve
    api.request.mockResolvedValue({accounts:[account]})
    const w=render(Binding);await flushPromises();await w.get('[data-reauth="1"]').trigger('click');await w.get('input[type="password"]').setValue('private')
    api.request.mockImplementation(()=>new Promise(r=>resolve=r))
    await w.get('form').trigger('submit');session.advance();useUnifiedStore().$reset();w.unmount();wrappers.splice(wrappers.indexOf(w),1)
    resolve({account:{...account,status:'active'}});await flushPromises()
    expect(useUnifiedStore().accounts).toEqual([])
    expect(api.request.mock.calls.filter(([p])=>p.endsWith('/connect'))).toHaveLength(0)
  })
})
describe('external composer',()=>{
  it('replies to the actual mailbox address when From contains a display name and quotes',async()=>{
    api.request.mockResolvedValue({operation:{state:'succeeded'}})
    const w=render(Composer);useUnifiedStore().accounts=[account];w.vm.open({...message('reply-source'),from:'"Smith, Alice" <alice@example.test>',text:'original'},'reply');await flushPromises()
    expect(w.get('input[placeholder]').element.value).toBe('alice@example.test')
    await w.get('textarea').setValue('Reply body');await w.get('form').trigger('submit');await flushPromises()
    expect(api.request.mock.calls.find(([path])=>path==='/unified/messages/send')[1].body).toMatchObject({source:'external',accountId:'1',kind:'reply',ref:'reply-source',message:{to:['alice@example.test']}})
  })
  it('preserves visible HTML-only source text when forwarding',async()=>{
    const w=render(Composer);useUnifiedStore().accounts=[account];w.vm.open({...message('html-source'),text:'',html:'<p>Original HTML body</p><script>evil()</script>'},'forward');await flushPromises()
    expect(w.get('textarea').element.value).toContain('Original HTML body')
    expect(w.get('textarea').element.value).not.toContain('evil()')
  })
  it('polls queued sends to a real terminal result without resubmitting the message',async()=>{
    vi.useFakeTimers();api.request.mockImplementation(async path=>path==='/unified/messages/send'?{operation:{id:'queued-send',state:'queued'}}:{operation:{id:'queued-send',state:'succeeded'}})
    const w=render(Composer);useUnifiedStore().accounts=[account];w.vm.open();await flushPromises();await w.get('input[placeholder]').setValue('recipient@test');await w.get('form').trigger('submit');await flushPromises()
    expect(w.text()).toContain('尚未完成');await vi.advanceTimersByTimeAsync(2100);await flushPromises();expect(w.text()).toContain('操作成功')
    expect(api.request.mock.calls.filter(([path])=>path==='/unified/messages/send')).toHaveLength(1)
  })
  it('clears an old owner active external draft on owner switch without a remount',async()=>{
    const w=render(Composer);useUnifiedStore().accounts=[account];w.vm.open();await flushPromises()
    await w.get('textarea').setValue('Old owner draft')
    owner.store.user.email='next-owner@test';await flushPromises()
    expect(w.find('[role="dialog"]').exists()).toBe(false)
  })
  it('sends from the selected external account/ref with source attachment IDs and never retries uncertainty',async()=>{
    api.request.mockResolvedValue({operation:{id:'send-op',state:'uncertain',errorCode:'SEND_UNCERTAIN'}})
    const w=render(Composer),store=useUnifiedStore();store.accounts=[{...account,status:'active'}]
    w.vm.open({...message('actual-ref'),text:'Original text',attachments:[{id:'original-att',filename:'original.bin',size:7}]},'forward');await flushPromises()
    await w.get('input[placeholder]').setValue('recipient@example.test')
    await w.get('form').trigger('submit');await flushPromises()
    expect(w.text()).toContain('发送状态不确定')
    await w.get('form').trigger('submit');await flushPromises()
    const sends=api.request.mock.calls.filter(([path])=>path==='/unified/messages/send')
    expect(sends).toHaveLength(1)
    expect(sends[0][1].body).toMatchObject({source:'external',accountId:'1',kind:'forward',ref:'actual-ref',message:{attachmentIds:['original-att'],uploadIds:[],to:['recipient@example.test']}})
  })
  it('ignores delayed send completion after owner changes',async()=>{
    let resolve;api.request.mockImplementation(()=>new Promise(r=>resolve=r))
    const w=render(Composer);useUnifiedStore().accounts=[account];w.vm.open();await flushPromises()
    await w.get('input[placeholder]').setValue('recipient@example.test');await w.get('form').trigger('submit')
    session.advance();w.unmount();wrappers.splice(wrappers.indexOf(w),1)
    resolve({operation:{state:'succeeded'}});await flushPromises()
    expect(useUnifiedStore().operation).toBeNull()
  })
})
describe('external operation recovery',()=>{
  const record={id:'op',accountId:'1',kind:'reply',state:'succeeded',createdAt:1}
  it('keeps the last result explicitly historical until a read-only recovery succeeds',async()=>{
    api.request.mockResolvedValueOnce({operations:[record]}).mockRejectedValueOnce({code:'SYNC_UNAVAILABLE'}).mockResolvedValueOnce({operations:[]})
    const w=render(History);useUnifiedStore().accounts=[account];await flushPromises()
    expect(w.text()).toContain('qq@test')
    expect(w.text()).toContain('回复')
    expect(w.text()).toContain('服务商已接受')
    await w.get('button').trigger('click');await flushPromises()
    expect(w.get('[role=alert]').text()).toContain('同步服务')
    expect(w.text()).toContain('上次查询')
    expect(w.text()).toContain('qq@test')
    expect(w.text()).not.toContain('暂无操作记录')
    await w.get('button').trigger('click');await flushPromises()
    expect(w.text()).toContain('暂无操作记录')
    expect(w.find('[role=alert]').exists()).toBe(false)
    for(const [path,options] of api.request.mock.calls){
      expect(path).toBe('/external/operations')
      expect(options.method??'GET').toBe('GET')
    }
  })
  it('never prints unknown diagnostic details or substitutes an empty result on outage',async()=>{
    api.request.mockRejectedValueOnce({code:'private-detail'}).mockResolvedValueOnce({operations:[{...record,state:'failed',kind:'mark-read',errorCode:'private-detail'}]})
    const w=render(History);await flushPromises()
    expect(w.get('[role=alert]').text()).toContain('稍后')
    expect(w.text()).not.toContain('private-detail')
    expect(w.text()).not.toContain('暂无操作记录')
    await w.get('button').trigger('click');await flushPromises()
    expect(w.text()).toContain('标为已读')
    expect(w.text()).not.toContain('private-detail')
  })
  it('fails closed on malformed results and clears cached records on owner switch',async()=>{
    api.request.mockResolvedValueOnce({operations:[record]}).mockResolvedValueOnce({operations:[null]})
    const w=render(History);await flushPromises()
    await w.get('button').trigger('click');await flushPromises()
    expect(w.text()).toContain('上次查询')
    owner.store.user.email='other@test';await flushPromises()
    expect(w.find('article').exists()).toBe(false)
    expect(w.find('[role=alert]').exists()).toBe(false)
  })
  it('shows the original uncertain ledger outcome without a resend action',async()=>{
    api.request.mockResolvedValue({operations:[{id:'lost-response',accountId:'1',kind:'send',state:'uncertain',errorCode:'SEND_UNCERTAIN',createdAt:1}]})
    const w=render(History);await flushPromises();expect(w.text()).toContain('发送状态不确定');expect(w.text()).toContain('SEND_UNCERTAIN')
    expect(w.findAll('button')).toHaveLength(1);expect(w.get('button').text()).toBe('查询最新结果')
  })
  it('ignores a late history response after the owner changes',async()=>{
    let resolve;api.request.mockImplementation(()=>new Promise(r=>resolve=r));const w=render(History);session.advance();owner.store.user.email='next-owner@test'
    resolve({operations:[{id:'old',accountId:'private-old-account',kind:'send',state:'succeeded',createdAt:1}]});await flushPromises()
    expect(w.text()).not.toContain('private-old-account')
  })
})
function storeRow(ref){return useUnifiedStore().items.find(row=>row.ref===ref)}
describe('safe external body', () => {
  it('blocks executable markup, styles and remote requests at the final rendered boundary', () => {
    const w=render(SafeBody,{props:{html:'<style>body{background:url(https://tracker.test)}</style><script>alert(1)</script><svg onload="alert(1)"></svg><img src="https://tracker.test/a" onerror="alert(1)"><a href="javascript:alert(1)">unsafe</a><p style="background:url(https://tracker.test)">Hello</p>'}})
    expect(w.html()).toContain('Hello')
    expect(w.find('script,style,svg,img,[style],[onerror],[onload]').exists()).toBe(false)
    expect(w.html()).not.toContain('javascript:')
    expect(w.html()).not.toContain('tracker.test')
  })
  it('blocks entity-obfuscated JavaScript, CSS escapes, SVG foreign content and data URLs',()=>{
    const w=render(SafeBody,{props:{html:'<a href="jav&#x61;script:alert(1)">bad</a><p style="background-image:u\\72l(https://escaped-tracker.test)">Visible</p><svg><foreignObject><iframe srcdoc="script"></iframe></foreignObject></svg><math href="javascript:alert(1)"></math><img src="data:image/svg+xml,attack"><a href="https://safe.example.test/path">good</a>'}})
    expect(w.text()).toContain('Visible');expect(w.find('svg,math,iframe,img,[style]').exists()).toBe(false)
    expect(w.html()).not.toContain('javascript:');expect(w.html()).not.toContain('escaped-tracker.test');expect(w.find('a[href="https://safe.example.test/path"]').exists()).toBe(true)
  })
})

describe('overlapping responses in unified search', () => {
  function inbox() {
    setActivePinia(createPinia())
    session.advance()
    session.authenticated = true
    const store = useUnifiedStore()
    store.setSearch('receipt', 'body')
    store.items = [message('receipt')]
    store.detail = {...message('receipt'), text: 'receipt body'}
    return store
  }

  it.each(['read', 'trash'])('a late search refresh cannot undo a confirmed %s', async kind => {
    const store = inbox()
    let finish
    api.request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({operation: {state: 'succeeded'}})
    const pending = store.load({refresh:true})
    await store.mutate(kind, 'receipt', {unread:false})
    finish({...page([message('new'), message('receipt')]), nextCursor:'next'})
    await pending
    expect(store.items.map(row => row.ref)).toEqual(kind === 'trash' ? ['new'] : ['new','receipt'])
    expect(store.nextCursor).toBe('next')
    if (kind === 'trash') expect(store.detail).toBeNull()
    else {
      expect(store.items[1].unread).toBe(false)
      expect(store.detail.unread).toBe(false)
    }
    // The next, independent source refresh may legitimately restore the message or change flags.
    api.request.mockResolvedValueOnce(page([message('receipt')]))
    await store.load({refresh:true})
    expect(store.items).toEqual([message('receipt')])
  })

  it('a failed or queued trash request leaves refreshed mail visible', async () => {
    const store = inbox()
    let finish
    api.request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({operation:{id:'job',state:'queued'}})
      .mockResolvedValueOnce({operation:{id:'job',state:'failed'}})
    const pending = store.load({refresh:true})
    await store.mutate('trash','receipt')
    expect(store.items).toHaveLength(1)
    await store.checkOperation()
    finish(page([message('receipt')]))
    await pending
    expect(store.operation.state).toBe('failed')
    expect(store.items).toEqual([message('receipt')])
    expect(store.detail.ref).toBe('receipt')
  })

  it('a late status poll cannot revert a successful action to running', async () => {
    const store = inbox()
    let finish
    api.request.mockResolvedValueOnce({operation:{id:'job',state:'queued'}})
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({operation:{id:'job',state:'succeeded'}})
    await store.mutate('read','receipt',{unread:false})
    const slow = store.checkOperation()
    await store.checkOperation()
    finish({operation:{id:'job',state:'running'}})
    await slow
    expect(store.operation.state).toBe('succeeded')
    expect(store.detail.unread).toBe(false)
  })
})

describe('binding boundaries', () => {
  async function start() {
    api.request.mockResolvedValue({accounts:[]})
    const w=render(Binding)
    await flushPromises()
    await w.findAll('button').find(b=>b.text().includes('绑定邮箱')).trigger('click')
    return w
  }
  it('discards manual hosts, port, username and secret on provider switch', async () => {
    const w=await start()
    await w.get('select').setValue('school')
    await w.get('input[autocomplete="off"]').setValue('school-login')
    await w.get('input[type="password"]').setValue('sample')
    const fields=w.get('fieldset').findAll('input')
    await fields[0].setValue('imap.school.test')
    await fields[2].setValue('smtp.school.test')
    await fields[3].setValue('587')
    await w.get('fieldset select').setValue('starttls')
    await w.get('select').setValue('imap')
    expect(w.get('input[autocomplete="off"]').element.value).toBe('')
    expect(w.get('input[type="password"]').element.value).toBe('')
    expect(w.get('fieldset').findAll('input').map(f=>f.element.value)).toEqual(['','993','','465'])
    expect(w.get('fieldset select').element.value).toBe('implicit')
  })
  it('excludes hidden Gmail password settings after switching to OAuth', async () => {
    const w=await start()
    const auth=w.findAll('select')[1]
    await auth.setValue('password')
    await w.get('input[autocomplete="off"]').setValue('alternate')
    await w.get('input[type="checkbox"]').setValue(true)
    await w.get('fieldset input').setValue('imap.other.test')
    await auth.setValue('oauth')
    api.request.mockRejectedValueOnce({code:'SERVICE_UNAVAILABLE'})
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(api.request.mock.calls.at(-1)[1].body.credentials).toEqual({authType:'oauth'})
  })
  it('explains Proton persistence and keeps a malformed code from consuming its one-use challenge', async () => {
    const w=await start()
    await w.get('select').setValue('proton')
    expect(w.text()).toContain('加密保存')
    expect(w.text()).toContain('单密码')
    await w.get('input[type="email"]').setValue('sample@example.test')
    await w.get('input[type="password"]').setValue('sample')
    api.request.mockResolvedValueOnce({account:{id:'p',provider:'proton'}})
      .mockResolvedValueOnce({step:'totp',state:'one-use-state',expiresIn:300})
    await w.get('form').trigger('submit')
    await flushPromises()
    const code=w.get('input[autocomplete="one-time-code"]')
    await code.setValue('12')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(api.request.mock.calls.some(([path])=>path.endsWith('/complete'))).toBe(false)
    expect(w.text()).toContain('6 至 8 位')
    await code.setValue('012345')
    api.request.mockResolvedValueOnce({step:'mailbox-password',state:'second-step'})
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(api.request).toHaveBeenCalledWith('/external/accounts/p/proton/complete',expect.objectContaining({body:{state:'one-use-state',code:'012345'}}))
    expect(w.text()).toContain('邮箱解密密码')
  })
  it('locks the submitted account until creation returns and ignores a closed form', async () => {
    const w=await start()
    await w.get('select').setValue('proton')
    await w.get('input[type="email"]').setValue('user@example.test')
    await w.get('input[type="password"]').setValue('first')
    let finish
    api.request.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    await w.get('form').trigger('submit')
    expect(w.get('select').element.disabled).toBe(true)
    expect(w.get('input[type="email"]').element.disabled).toBe(true)
    expect(w.get('input[type="password"]').element.disabled).toBe(true)
    await w.get('button[type="button"]').trigger('click')
    finish({account:{id:'old',provider:'proton'}})
    await flushPromises()
    expect(api.request.mock.calls.some(([path])=>path.endsWith('/start'))).toBe(false)
    expect(w.find('form').exists()).toBe(false)
  })
})

describe('returning to a hidden mail tab', () => {
  let hidden
  beforeEach(() => {
    vi.useFakeTimers()
    hidden = true
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  })
  afterEach(() => vi.restoreAllMocks())
  async function reveal() {
    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
  }
  async function sendQueued() {
    const w = render(Composer)
    useUnifiedStore().accounts = [account]
    w.vm.open()
    await flushPromises()
    await w.get('input[placeholder]').setValue('recipient@test')
    await w.get('form').trigger('submit')
    await flushPromises()
    return w
  }
  it('resumes one pending send lookup without submitting the message again', async () => {
    api.request.mockResolvedValueOnce({operation:{id:'send-1',state:'queued'}})
      .mockResolvedValue({operation:{id:'send-1',state:'succeeded'}})
    const w = await sendQueued()
    await vi.advanceTimersByTimeAsync(7000)
    expect(api.request).toHaveBeenCalledTimes(1)
    await reveal()
    expect(w.text()).toContain('操作成功')
    expect(api.request.mock.calls.map(([path])=>path)).toEqual(['/unified/messages/send','/external/operations/send-1'])
  })
  it('resumes a pending read confirmation after the poll deadline', async () => {
    api.request.mockImplementation(async path => {
      if(path==='/unified/messages')return page([message('pending')])
      if(path.endsWith('/read'))return {operation:{id:'read-1',state:'queued'}}
      if(path==='/external/operations/read-1')return {operation:{id:'read-1',state:'succeeded'}}
      return {message:message('pending')}
    })
    const w = render(Unified)
    await flushPromises()
    await w.get('[data-message-ref]').trigger('click')
    await flushPromises()
    await w.get('[data-mark-read]').trigger('click')
    await vi.advanceTimersByTimeAsync(3000)
    expect(useUnifiedStore().detail.unread).toBe(true)
    await reveal()
    expect(useUnifiedStore().detail.unread).toBe(false)
    expect(api.request.mock.calls.filter(([path])=>path.endsWith('/read'))).toHaveLength(1)
  })
  it.each(['before', 'after'])('resumes mailbox confirmation when navigating away %s the initial response', async timing => {
    hidden = false
    let finish
    api.request.mockImplementation(async path => {
      if(path === '/unified/messages') return page([message('pending')])
      if(path.endsWith('/read')) return new Promise(resolve => { finish = resolve })
      if(path === '/external/operations/read-1') return {operation:{id:'read-1',state:'succeeded'}}
      return {message:message('pending')}
    })
    const pinia = createPinia()
    const visit = () => {
      const view = mount(Unified,{global:{plugins:[pinia]}})
      wrappers.push(view)
      return view
    }
    session.advance()
    session.authenticated = true
    const first = visit()
    await flushPromises()
    await first.get('[data-message-ref]').trigger('click')
    await flushPromises()
    await first.get('[data-mark-read]').trigger('click')
    const acknowledge = () => finish({operation:{id:'read-1',state:'queued'}})
    if(timing === 'after') { acknowledge(); await flushPromises() }
    wrappers.splice(wrappers.indexOf(first),1)
    first.unmount()
    if(timing === 'before') { acknowledge(); await flushPromises() }
    await vi.advanceTimersByTimeAsync(2500)
    expect(api.request.mock.calls.some(([path])=>path.includes('/operations/'))).toBe(false)
    const second = visit()
    await flushPromises()
    await vi.advanceTimersByTimeAsync(2500)
    expect(second.get('[data-mark-read]').element.disabled).toBe(false)
    expect(useUnifiedStore().detail.unread).toBe(false)
    expect(api.request.mock.calls.filter(([path])=>path.endsWith('/read'))).toHaveLength(1)
    expect(api.request.mock.calls.filter(([path])=>path.includes('/operations/'))).toHaveLength(1)
  })
  it('resumes a missed index retry without losing the applied search', async () => {
    api.request.mockResolvedValueOnce(page([])).mockRejectedValueOnce({code:'LOCAL_INDEX_NOT_READY'}).mockResolvedValue(page([message('found')]))
    const w=render(Unified)
    await flushPromises()
    await w.get('[data-search-text]').setValue('receipt')
    await w.get('[data-mail-search]').trigger('submit')
    await vi.advanceTimersByTimeAsync(1500)
    await reveal()
    expect(w.find('[data-message-ref="found"]').exists()).toBe(true)
    expect(api.request.mock.calls.at(-1)[1].query.search).toBe('receipt')
    expect(api.request).toHaveBeenCalledTimes(3)
  })
  it('cancels a delayed lookup on unmount',async()=>{
    api.request.mockResolvedValue({operation:{id:'send-1',state:'queued'}})
    const w=await sendQueued()
    await vi.advanceTimersByTimeAsync(3000)
    wrappers.splice(wrappers.indexOf(w),1)
    w.unmount()
    await reveal()
    expect(api.request).toHaveBeenCalledTimes(1)
  })
  it('rejects the result of a different send',async()=>{
    api.request.mockResolvedValueOnce({operation:{id:'send-1',state:'queued'}})
      .mockResolvedValue({operation:{id:'send-2',state:'succeeded'}})
    const w=await sendQueued()
    await vi.advanceTimersByTimeAsync(3000)
    await reveal()
    expect(w.text()).not.toContain('操作成功')
    expect(w.find('[role="alert"]').exists()).toBe(true)
  })
  it('does not query the previous user after session invalidation',async()=>{
    api.request.mockResolvedValue({operation:{id:'send-1',state:'queued'}})
    await sendQueued()
    await vi.advanceTimersByTimeAsync(3000)
    session.advance()
    await reveal()
    expect(api.request).toHaveBeenCalledTimes(1)
  })
  it('does not let an earlier running response replace a manual confirmation',async()=>{
    hidden=false
    let resolveOld
    api.request.mockResolvedValueOnce({operation:{id:'send-1',state:'queued'}})
      .mockImplementationOnce(()=>new Promise(resolve=>{resolveOld=resolve}))
      .mockResolvedValue({operation:{id:'send-1',state:'succeeded'}})
    const w=await sendQueued()
    await vi.advanceTimersByTimeAsync(2100)
    await w.get('.actions button[type="button"]').trigger('click')
    await flushPromises()
    resolveOld({operation:{id:'send-1',state:'running'}})
    await flushPromises()
    expect(w.text()).toContain('操作成功')
  })
})

describe('desktop account diagnostics',()=>{
  const observedAt=1800000000000
  it('discards an in-flight status snapshot on disconnect and checks once when the network returns',async()=>{
    vi.useFakeTimers()
    const good={accounts:[{...account,status:'active',errorCode:null,health:{lastSuccessAt:observedAt}}],observedAt}
    const pending=Promise.withResolvers()
    const recovery=Promise.withResolvers()
    api.request.mockResolvedValueOnce(good).mockReturnValueOnce(pending.promise).mockReturnValueOnce(recovery.promise)
    const w=render(Sidebar);await flushPromises()
    const store=useUnifiedStore()
    expect(w.text()).toContain('已同步')
    await vi.advanceTimersByTimeAsync(10000)
    const signal=api.request.mock.calls[1][1].signal
    window.dispatchEvent(new Event('offline'));await flushPromises()
    expect(signal.aborted).toBe(true)
    expect(w.text()).toContain('浏览器已离线')
    expect(w.text()).toContain('状态待刷新')
    expect(w.text()).not.toContain('已同步')
    expect(store.accountsLoading).toBe(false)
    window.dispatchEvent(new Event('online'))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(api.request).toHaveBeenCalledTimes(3)
    recovery.resolve({accounts:[account],observedAt:observedAt+20000});await flushPromises()
    pending.resolve(good);await flushPromises()
    expect(w.text()).toContain('需要重新授权')
    expect(w.text()).not.toContain('状态待刷新')
    expect(store.accountsObservedAt).toBe(observedAt+20000)
  })
  it('expires a stalled status poll and ignores a late reply while retaining the previous mailbox',async()=>{
    vi.useFakeTimers()
    const stalled=Promise.withResolvers()
    api.request.mockResolvedValueOnce({accounts:[account],observedAt}).mockReturnValueOnce(stalled.promise)
      .mockResolvedValue({accounts:[account],observedAt:observedAt+30000})
    const w=render(Sidebar);await flushPromises()
    const store=useUnifiedStore()
    await vi.advanceTimersByTimeAsync(25001)
    expect(w.text()).toContain('账号状态查询超时')
    expect(store.accountsLoading).toBe(false)
    expect(w.text()).toContain('状态待刷新')
    expect(w.text()).toContain(account.address)
    expect(api.request.mock.calls[1][1].signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    stalled.resolve({accounts:[],observedAt});await flushPromises()
    expect(store.accountsObservedAt).toBe(observedAt+30000)
    expect(w.text()).toContain(account.address)
    expect(store.accountsError).toBe('')
  })
  it('rejects a buffered response delivered before the suspended timeout callback',async()=>{
    vi.useFakeTimers()
    const pending=Promise.withResolvers()
    api.request.mockReturnValueOnce(pending.promise)
    const w=render(Sidebar)
    vi.setSystemTime(Date.now()+60000)
    pending.resolve({accounts:[account],observedAt})
    await flushPromises()
    expect(w.text()).toContain('账号状态查询超时')
    expect(useUnifiedStore().accounts).toEqual([])
    expect(useUnifiedStore().accountsReceivedAt).toBeNull()
  })
  it('rechecks a stale restored page once without guessing the server clock or clearing the inbox',async()=>{
    vi.useFakeTimers()
    const fresh=Promise.withResolvers()
    api.request.mockResolvedValueOnce({accounts:[account],observedAt}).mockReturnValueOnce(fresh.promise)
    const w=render(Sidebar);await flushPromises()
    const store=useUnifiedStore()
    store.items=[message('keep')]
    vi.setSystemTime(Date.now()+600000)
    window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(api.request).toHaveBeenCalledTimes(2)
    expect(w.text()).toContain('正在重新核对')
    expect(w.text()).not.toContain('需要重新授权')
    expect(store.items[0].ref).toBe('keep')
    fresh.resolve({accounts:[{...account,status:'active',health:{lastSuccessAt:observedAt}}],observedAt})
    await flushPromises()
    expect(w.text()).toContain('已同步')
    expect(w.text()).not.toContain('同步延迟')
  })
  it('splits 50 accounts by actionable diagnosis, combines search, and hides stale retry advice offline',async()=>{
    const accounts=Array.from({length:50},(_,i)=>({...account,id:String(i),address:'user'+i+'@test',status:'active',errorCode:null}))
    accounts[0].status='needs-auth'
    accounts[1].status='paused'
    accounts[2].status='pending'
    Object.assign(accounts[3],{status:'error',errorCode:'PROVIDER_TIMEOUT',health:{nextRetryAt:observedAt+61000}})
    Object.assign(accounts[4],{status:'error',health:{nextRetryAt:observedAt}})
    accounts[5].health={lastSuccessAt:observedAt-600000}
    Object.assign(accounts[6],{status:'error',health:{phase:'partial',pendingMessageCount:1}})
    api.request.mockResolvedValue({accounts,observedAt})
    const w=render(Binding);await flushPromises()
    await w.get('.health-tools button:last-child').trigger('click')
    expect(w.findAll('.summary')).toHaveLength(7)
    const category=key=>w.get('[data-issue="'+key+'"]')
    expect(category('auth').text()).toContain('授权与验证 2')
    expect(category('retry').text()).toContain('等待重试 1')
    expect(category('paused').text()).toContain('已暂停 1')
    expect(category('sync').text()).toContain('同步问题 3')
    await category('auth').trigger('click')
    await w.get('[aria-label="筛选账号"]').setValue('user2@')
    expect(w.get('.summary').text()).toContain('user2@test')
    expect(category('auth').text()).toContain('授权与验证 1')
    await w.get('[aria-label="筛选账号"]').setValue('')
    await category('retry').trigger('click')
    expect(w.findAll('.summary')).toHaveLength(1)
    expect(w.get('.summary').text()).toContain('等待自动重试')
    await w.get('.summary').trigger('click')
    expect(w.get('.diagnosis').text()).toContain('最早自动重试时间')
    expect(w.get('.diagnosis').text()).toContain('邮件服务响应超时')
    expect(w.get('.diagnosis').text()).toContain('系统将自动重试')
    expect(w.get('.diagnosis').text()).not.toContain('请稍后重试')
    api.request.mockRejectedValue(new Error('offline'))
    await useUnifiedStore().loadAccounts()
    expect(w.find('[data-issue]').exists()).toBe(false)
    expect(w.text()).not.toContain('最早自动重试时间')
    expect(w.text()).not.toContain('刚刚')
    expect(w.findAll('.summary')).toHaveLength(50)
  })
  it('keeps an open diagnosis until collapse as the retry deadline passes, without assuming success',async()=>{
    const retry={...account,status:'error',errorCode:'RATE_LIMITED',health:{nextRetryAt:observedAt+1000}}
    api.request.mockResolvedValue({accounts:[retry],observedAt})
    const w=render(Binding);await flushPromises()
    await w.get('.health-tools button:last-child').trigger('click')
    await w.get('[data-issue="retry"]').trigger('click')
    await w.get('.summary').trigger('click')
    api.request.mockResolvedValue({accounts:[retry],observedAt:observedAt+1000})
    await useUnifiedStore().loadAccounts()
    expect(w.get('[data-issue="retry"]').text()).toContain('等待重试 0')
    expect(w.get('[data-issue="sync"]').text()).toContain('同步问题 1')
    expect(w.get('.diagnosis').text()).toContain('尚未确认新结果')
    expect(w.get('.diagnosis').text()).toContain('限制了请求频率')
    expect(w.get('.diagnosis').text()).not.toContain('请稍后再试')
    expect(w.get('.diagnosis').text()).not.toContain('系统将自动重试')
    expect(w.get('.diagnosis').text()).toContain('收起后')
    await w.get('.summary').trigger('click')
    expect(w.find('.summary').exists()).toBe(false)
    await w.get('[data-issue="sync"]').trigger('click')
    expect(w.get('.summary').text()).toContain('同步异常')
  })
  const delayed={...account,status:'active',errorCode:null,health:{lastSuccessAt:observedAt-42*60000,phase:'complete'}}
  it('does not compare a device clock to a legacy service with no observation time',async()=>{
    api.request.mockResolvedValue({accounts:[delayed]})
    const w=render(Binding);await flushPromises()
    expect(w.get('.health-tools').text()).toContain('需要处理 0')
    expect(w.get('.summary').text()).not.toContain('同步延迟')
    expect(w.get('.summary').text()).not.toContain('天前')
    expect(useUnifiedStore().accountsObservedAt).toBeNull()
  })
  it('distinguishes an incomplete search from no results, and an exact unread count from a partial page',async()=>{
    api.request.mockResolvedValue(page([]))
    const w=render(Unified);await flushPromises()
    const s=useUnifiedStore()
    s.accounts=[delayed];s.accountsObservedAt=observedAt;await flushPromises()
    expect(w.get('.message-list').text()).toContain('部分账号')
    expect(w.text()).not.toContain('暂无邮件')
    s.accounts=[];s.items=[message('new'),{...message('read'),unread:false}]
    await flushPromises()
    expect(w.get('.unified-toolbar').text()).not.toContain('未读 1')
    expect(w.get('.message-row').text()).toContain('状态待刷新')
    s.accounts=[{...delayed,health:{lastSuccessAt:observedAt}}]
    s.nextCursor='more';await flushPromises()
    expect(w.get('.unified-toolbar').text()).toContain('已加载 2 封')
    expect(w.get('.unified-toolbar').text()).not.toContain('未读 1')
    s.nextCursor=null;await flushPromises()
    expect(w.get('.unified-toolbar').text()).toContain('未读 1')
    s.accountsError='SYNC_UNAVAILABLE';await flushPromises()
    expect(w.get('.unified-toolbar').text()).not.toContain('未读 1')
    expect(w.get('.message-row time').attributes('title')).toBeTruthy()
    expect(w.get('.message-row strong').attributes('title')).toBe('sender@test')
  })
  it('surfaces stale success and prolonged connections using server time, without guessing failed authorization',async()=>{
    const accounts=[delayed,{...delayed,id:'2',status:'connecting',health:{lastAttemptAt:observedAt-610000}},
      {...delayed,id:'3',status:'connecting',health:{lastAttemptAt:observedAt-1000}},
      {...delayed,id:'4',health:{lastSuccessAt:observedAt-599999}},
      {...delayed,id:'5',health:undefined}]
    api.request.mockResolvedValue({accounts,observedAt})
    const w=render(Binding);await flushPromises()
    await w.get('.health-tools button:last-child').trigger('click')
    expect(w.findAll('.summary')).toHaveLength(2)
    expect(w.findAll('.summary')[0].text()).toContain('同步延迟')
    expect(w.findAll('.summary')[1].text()).toContain('检查用时较长')
    await w.findAll('.summary')[0].trigger('click')
    expect(w.get('.diagnosis p').text()).toContain('原邮箱')
    expect(w.get('.diagnosis p').text()).not.toContain('授权失效')
    api.request.mockResolvedValue({accounts:[{...delayed,health:{lastSuccessAt:observedAt}}],observedAt})
    await useUnifiedStore().loadAccounts()
    expect(w.get('.summary').text()).toContain('已同步')
    expect(w.get('.health-tools').text()).toContain('需要处理 0')
  })
  it('uses the same server observation in the sidebar, inbox banner and message status',async()=>{
    api.request.mockResolvedValue({accounts:[delayed],observedAt})
    const sidebar=render(Sidebar);await flushPromises()
    expect(sidebar.get('.external-account').text()).toContain('同步延迟')
    expect(sidebar.get('.filter').text()).toContain('需处理 1')
    api.request.mockResolvedValue(page([message('delayed')]))
    const inbox=render(Unified);await flushPromises()
    const store=useUnifiedStore();store.accounts=[delayed];store.accountsObservedAt=observedAt;await flushPromises()
    expect(inbox.get('.attention-banner').text()).toContain('1 个账号')
    expect(inbox.get('.message-row').text()).toContain('同步延迟')
  })
  it('gives safe guidance on binding failure and does not echo unknown response data',async()=>{
    api.request.mockResolvedValue({accounts:[account]})
    const w=render(Binding);await flushPromises()
    await w.get('[data-reauth="1"]').trigger('click')
    for(const [code,expected] of [['PROVIDER_TIMEOUT','响应超时'],['untrusted-private-detail','未确认']]){
      api.request.mockRejectedValueOnce({response:{data:{error:{code}}}})
      await w.get('input[type="password"]').setValue('private')
      await w.get('form').trigger('submit');await flushPromises()
      expect(w.get('[role="alert"]').text()).toContain(expected)
      expect(w.text()).not.toContain('untrusted-private-detail')
      expect(w.get('input[type="password"]').element.value).toBe('')
    }
  })
  it('filters 50 same-provider accounts, exposes incomplete ingestion and drops stale guidance offline',async()=>{
    const accounts=Array.from({length:50},(_,i)=>({...account,id:String(i),address:'user'+i+'@test',status:'active',errorCode:null}))
    accounts[49].health={lastSuccessAt:1000,pendingMessageCount:1,phase:'partial'}
    accounts[49].status='error'
    api.request.mockResolvedValue({accounts,observedAt:181000})
    const w=render(Binding);await flushPromises()
    expect(w.findAll('.summary')).toHaveLength(50)
    await w.get('.health-tools button:last-child').trigger('click')
    expect(w.findAll('.summary')).toHaveLength(1)
    expect(w.get('.summary').text()).toContain('3 分钟前')
    await w.get('.summary').trigger('click')
    expect(w.get('.diagnosis').text()).toContain('1 封邮件超出')
    api.request.mockResolvedValueOnce({account:accounts[49]})
    await w.findAll('button').find(b=>b.text()==='重试收录超限邮件').trigger('click')
    await flushPromises()
    expect(api.request).toHaveBeenCalledWith('/external/accounts/49/connect',expect.objectContaining({body:{retryOversized:true}}))
    api.request.mockRejectedValue(new Error('offline'))
    await useUnifiedStore().loadAccounts()
    expect(w.get('.summary').text()).toContain('状态待刷新')
    expect(w.get('[data-reauth="49"]').element.disabled).toBe(true)
  })
  it('suppresses empty results on an incomplete response',async()=>{
    api.request.mockResolvedValue({...page([]),incomplete:true})
    const w=render(Unified);await flushPromises()
    expect(w.text()).toContain('列表不完整')
    expect(w.text()).not.toContain('暂无邮件')
  })
})

describe('desktop send safeguards',()=>{
  const active={...account,status:'active',errorCode:null}
  it('requires a sender for all mail and never substitutes another after removal',async()=>{
    const w=render(Composer),store=useUnifiedStore()
    store.accounts=[active,{...active,id:'2',address:'other@test'}]
    w.vm.open();await flushPromises()
    expect(w.get('select').element.value).toBe('')
    await w.get('input[placeholder]').setValue('target@test')
    await w.get('form').trigger('submit')
    expect(api.request).not.toHaveBeenCalled()
    await w.get('select').setValue('2')
    store.accounts=[active]
    await w.get('form').trigger('submit')
    expect(api.request).not.toHaveBeenCalled()
  })
  it.each(['reply@example.test',''])('respects explicit Reply-To including ambiguous headers (%s)',async replyTo=>{
    const w=render(Composer)
    useUnifiedStore().accounts=[active]
    w.vm.open({...message('mail'),replyTo},'reply');await flushPromises()
    expect(w.get('input[placeholder]').element.value).toBe(replyTo)
    expect(w.text()).toContain('Reply-To')
  })
  it('preflights the entire UTF-8 JSON payload, including escapes, before submitting',async()=>{
    const w=render(Composer)
    useUnifiedStore().accounts=[active];w.vm.open();await flushPromises()
    await w.get('input[placeholder]').setValue('target@test')
    await w.get('textarea').setValue('猫"\n'.repeat(10000))
    await w.get('form').trigger('submit')
    expect(api.request).not.toHaveBeenCalled()
    expect(w.text()).toContain('超出')
    await w.get('textarea').setValue('ok')
    api.request.mockResolvedValue({operation:{state:'succeeded'}})
    await w.get('form').trigger('submit');await flushPromises()
    expect(api.request).toHaveBeenCalledTimes(1)
  })
  it('checks a lost response by the original request identifier without posting twice',async()=>{
    api.request.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce({operation:{id:'found',accountId:'1',kind:'send',state:'succeeded'}})
    const w=render(Composer)
    useUnifiedStore().features={...desktopFeatures}
    useUnifiedStore().accounts=[active];w.vm.open();await flushPromises()
    await w.get('input[placeholder]').setValue('target@test')
    await w.get('form').trigger('submit');await flushPromises()
    const {requestId}=api.request.mock.calls[0][1].body
    expect(requestId).toBeTruthy()
    await w.get('.actions button[type=button]').trigger('click');await flushPromises()
    expect(api.request.mock.calls.map(([path])=>path)).toEqual(['/unified/messages/send','/external/accounts/1/requests/'+requestId])
    expect(w.text()).toContain('操作成功')
  })
  it('protects a draft containing only CC',async()=>{
    const w=render(Composer)
    useUnifiedStore().accounts=[active];w.vm.open();await flushPromises()
    await w.findAll('input')[1].setValue('cc@test')
    await w.get('header button').trigger('click')
    expect(w.text()).toContain('继续编辑')
  })
})
