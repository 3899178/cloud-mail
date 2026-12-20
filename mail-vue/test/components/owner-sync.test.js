import {it, expect, vi} from 'vitest'
import {mount, flushPromises} from '@vue/test-utils'
import {createI18n} from 'vue-i18n'
import zh from '@/i18n/zh.js'
import en from '@/i18n/en.js'
import OwnerSyncNotice from '@/views/user/OwnerSyncNotice.vue'
import {retryOwnerSync} from '@/request/user.js'

vi.mock('@/request/user.js', () => ({retryOwnerSync:vi.fn()}))
const render=(status,canRetry=true,locale='zh')=>mount(OwnerSyncNotice, {
  props:{status,canRetry},
  global:{plugins:[createI18n({legacy:false,locale,messages:{zh,en}})]}
})

it('hides a healthy queue and shows a bounded backlog without offering a privileged action to a reader',async()=>{
  const w=render({pending:0},false)
  expect(w.find('[role=status]').exists()).toBe(false)
  await w.setProps({status:{pending:5,more:true}})
  expect(w.text()).toContain('5+')
  expect(w.text()).toContain('可能仍在收信')
  expect(w.find('button').exists()).toBe(false)
  w.unmount()
})

it('sends a single retry without user-controlled targets and waits for confirmation',async()=>{
  const pending=Promise.withResolvers()
  retryOwnerSync.mockReturnValueOnce(pending.promise)
  const w=render({pending:1})
  const button=w.get('button')
  await button.trigger('click')
  await button.trigger('click')
  expect(button.element.disabled).toBe(true)
  expect(retryOwnerSync).toHaveBeenCalledTimes(1)
  expect(retryOwnerSync).toHaveBeenCalledWith()
  expect(w.emitted('checked')).toBeUndefined()
  pending.resolve({pending:0,more:false})
  await flushPromises()
  expect(w.emitted('checked')).toEqual([[{pending:0,more:false}]])
  w.unmount()
})

it('keeps a failed or malformed retry unconfirmed and never displays raw gateway errors',async()=>{
  retryOwnerSync.mockRejectedValueOnce(Error('private')).mockResolvedValueOnce(null)
  const w=render({unavailable:true},true,'en')
  expect(w.text()).toContain('Cannot confirm')
  for (let i=0;i<2;i++) {
    await w.get('button').trigger('click')
    await flushPromises()
    expect(w.emitted('checked')[i]).toEqual([{unavailable:true}])
    expect(w.text()).not.toContain('private')
    expect(w.get('button').element.disabled).toBe(false)
  }
  w.unmount()
})
