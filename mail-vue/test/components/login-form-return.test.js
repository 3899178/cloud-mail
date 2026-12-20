import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import Login from '@/views/login/index.vue'
import { rememberOAuthPage } from '@/auth/login-return.mjs'

const boundary = vi.hoisted(() => ({
  query: {}, replace: vi.fn(), load: vi.fn(), login: vi.fn(), github: vi.fn(),
  adopt: vi.fn(), hasRoute: vi.fn()
}))
vi.mock('@/router', () => ({ default: { replace: boundary.replace, hasRoute: boundary.hasRoute } }))
vi.mock('vue-router', () => ({ useRoute: () => ({ query: boundary.query }) }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: k => k }) }))
vi.mock('@/auth/session.js', () => ({ session: { adopt: boundary.adopt } }))
vi.mock('@/auth/owner.js', () => ({ ownerSession: () => ({ load: boundary.load }) }))
vi.mock('@/request/my.js', () => ({ loginUserInfo: vi.fn() }))
vi.mock('@/request/login.js', () => ({ login: boundary.login, register: vi.fn() }))
vi.mock('@/request/ouath.js', () => ({
  oauthLinuxDoLogin: vi.fn(), oauthGithubLogin: boundary.github, oauthGoogleLogin: vi.fn(), oauthBindUser: vi.fn()
}))
vi.mock('@/request/setting.js', () => ({ websiteConfig: async () => ({ domainList: [] }) }))
vi.mock('@/store/setting.js', () => ({ useSettingStore: () => ({ settings: {loginDomain: 1}, domainList: [] }) }))
vi.mock('@/store/ui.js', () => ({ useUiStore: () => ({ showNotice: vi.fn() }) }))
vi.mock('@/utils/convert.js', () => ({ cvtR2Url: v => v }))

let wrapper
function renderLogin() {
  wrapper = mount(Login, {global: {
    mocks: { $t: k => k }, directives: {loading: {}},
    stubs: {
      ElInput: {props: ['modelValue'], emits: ['update:modelValue'], template: '<input @input="$emit(\'update:modelValue\', $event.target.value)"/>'},
      ElButton: {template: '<button><slot /></button>'},
      ElDialog: true, ElAvatar: true, ElSelect: true, ElOption: true, Icon: true
    }
  }})
}
afterEach(() => {
  wrapper?.unmount()
  sessionStorage.clear()
  window.history.replaceState({}, '', '/')
})

it('submits the password form and waits for the owner profile before restoring a permission route', async () => {
  boundary.query = {resume:'user'}
  boundary.login.mockResolvedValue({token:'fixture'})
  let ready
  boundary.load.mockImplementationOnce(() => new Promise(resolve => { ready = resolve }))
  renderLogin()
  const inputs = wrapper.findAll('input')
  await inputs[0].setValue('login@example.test')
  await inputs[1].setValue('fixture')
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(boundary.adopt).toHaveBeenCalledWith('fixture')
  expect(boundary.hasRoute).not.toHaveBeenCalled()
  expect(boundary.replace).not.toHaveBeenCalled()
  boundary.hasRoute.mockReturnValue(true)
  ready()
  await flushPromises()
  expect(boundary.replace).toHaveBeenCalledWith({name:'user'})
})

it('uses the original issue filter once after the same-tab OAuth callback', async () => {
  boundary.query = {state:'github', code:'fixture'}
  window.history.replaceState({}, '', '/login?code=fixture&state=github')
  sessionStorage.setItem('oauthProvider','github')
  rememberOAuthPage(sessionStorage,'attention')
  boundary.github.mockResolvedValue({token:'fixture',userInfo:{}})
  renderLogin()
  await flushPromises()
  expect(window.location.search).toBe('')
  expect(sessionStorage.length).toBe(0)
  expect(boundary.replace).toHaveBeenCalledWith({name:'setting', hash:'#external-mailboxes', query:{health:'attention'}})
})
