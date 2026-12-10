import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import Drafts from '@/views/draft/index.vue'
import { session } from '@/auth/session.js'
import { userDraftStore } from '@/store/draft.js'
import { useUiStore } from '@/store/ui.js'

const boundary = vi.hoisted(() => ({ database: { value: null } }))
vi.mock('@/db/db.js', () => ({ default: boundary.database }))
vi.mock('@/request/email.js', () => ({ emailDelete: vi.fn() }))
vi.mock('@/request/star.js', () => ({ starAdd: vi.fn(), starCancel: vi.fn() }))
vi.mock('@/components/email-scroll/index.vue', () => ({
  default: {
    name: 'DraftList',
    emits: ['jump', 'delete-draft'],
    data: () => ({ emailList: [] }),
    methods: { handleList() {} },
    render: () => null,
  },
}))

function database() {
  const ordered = { reverse: () => ({ toArray: async () => [] }) }
  return {
    draft: { bulkDelete: vi.fn().mockResolvedValue(), orderBy: () => ordered },
    att: { get: vi.fn().mockResolvedValue(undefined), bulkDelete: vi.fn().mockResolvedValue() },
    transaction: vi.fn((_mode, _draft, _att, operation) => operation()),
  }
}

let wrapper, list, openDraft, errors
beforeEach(() => {
  session.advance()
  boundary.database.value = database()
  const pinia = createPinia()
  setActivePinia(pinia)
  openDraft = vi.fn()
  errors = vi.fn()
  useUiStore().writerRef = { openDraft }
  const i18n = createI18n({ legacy: false, locale: 'en', messages: { en: {} } })
  wrapper = mount(Drafts, { global: { plugins: [pinia, i18n], config: { errorHandler: errors } } })
  list = wrapper.getComponent({ name: 'DraftList' })
})
afterEach(() => wrapper.unmount())

it('opens older drafts that have no attachment row', async () => {
  const row = { draftId: 3, subject: 'An older local draft' }
  list.vm.$emit('jump', row)
  await flushPromises()
  expect(openDraft).toHaveBeenCalledWith({ ...row, attachments: [] })
  expect(errors).not.toHaveBeenCalled()
})

it('keeps a previous account’s delayed attachment read out of the new editor', async () => {
  let complete
  boundary.database.value.att.get.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
  list.vm.$emit('jump', { draftId: 3, subject: 'First account draft' })
  session.advance()
  boundary.database.value = database()
  complete({ attachments: [{ filename: 'fixture.txt' }] })
  await flushPromises()
  expect(openDraft).not.toHaveBeenCalled()
  expect(errors).not.toHaveBeenCalled()
})

it('removes only selected drafts together with their attachment rows', async () => {
  const active = boundary.database.value
  list.vm.$emit('delete-draft', [2, 5])
  await flushPromises()
  expect(active.transaction).toHaveBeenCalledWith('rw', active.draft, active.att, expect.any(Function))
  expect(active.draft.bulkDelete).toHaveBeenCalledWith([2, 5])
  expect(active.att.bulkDelete).toHaveBeenCalledWith([2, 5])
  expect(errors).not.toHaveBeenCalled()
})

it('accepts resetting the draft display store during account changes', async () => {
  const drafts = userDraftStore()
  drafts.setDraft = { draftId: 3, receiveEmail: [], subject: 'Retained' }
  drafts.$reset()
  await flushPromises()
  expect(boundary.database.value.transaction).not.toHaveBeenCalled()
  expect(errors).not.toHaveBeenCalled()
})
