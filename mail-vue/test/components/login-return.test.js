import { afterEach, expect, it, vi } from 'vitest'
import router from '@/router'
import { session } from '@/auth/session.js'
import { installPermissionRoutes } from '@/auth/permission-routes.mjs'
import { permsToRouter } from '@/perm/perm.js'
import { rememberOAuthPage, takeOAuthPage } from '@/auth/login-return.mjs'

vi.mock('@/store/setting.js', () => ({ useSettingStore: () => ({ settings: {} }) }))
vi.mock('@/store/ui.js', () => ({ useUiStore: () => ({}) }))
vi.mock('@/utils/convert.js', () => ({ cvtR2Url: v => v }))
vi.mock('nprogress', () => ({ default: { configure() {}, start() {}, done() {} } }))
vi.mock('@/views/login/index.vue', () => ({ default: {} }))
vi.mock('@/layout/index.vue', () => ({ default: {} }))
vi.mock('@/views/unified/index.vue', () => ({ default: {} }))
vi.mock('@/views/setting/index.vue', () => ({ default: {} }))
vi.mock('@/views/email/index.vue', () => ({ default: {} }))
vi.mock('@/views/user/index.vue', () => ({ default: {} }))

afterEach(() => { session.reset(); sessionStorage.clear() })

it('keeps the normal homepage for a direct login', async () => {
  session.authenticated = true
  await router.push('/login')
  expect(router.currentRoute.value.fullPath).toBe('/unified')
})

it('carries only one allowed page key for the same OAuth provider', () => {
  sessionStorage.setItem('oauthProvider', 'github')
  rememberOAuthPage(sessionStorage, 'attention')
  expect(takeOAuthPage(sessionStorage, 'google')).toBeUndefined()
  expect(takeOAuthPage(sessionStorage, 'github')).toBeUndefined()
  rememberOAuthPage(sessionStorage, 'user')
  rememberOAuthPage(sessionStorage, 'https://example.test')
  expect(sessionStorage.length).toBe(1)
  rememberOAuthPage(sessionStorage, 'attention')
  expect(takeOAuthPage(sessionStorage, 'github')).toBe('attention')
  expect(takeOAuthPage(sessionStorage, 'github')).toBeUndefined()
})

it.each([
  ['/inbox?query=private', 'email', '/inbox'],
  ['/settings#external-mailboxes', 'external', '/settings#external-mailboxes'],
  ['/settings?health=attention&q=private#external-mailboxes', 'attention', '/settings?health=attention#external-mailboxes'],
  ['/unified?ref=private#private', 'unified', '/unified']
])('retains a safe destination for %s through the login guard', async (url, key, expected) => {
  await router.push(url)
  expect(router.currentRoute.value.fullPath).toBe('/login?resume=' + key)
  session.authenticated = true
  await router.replace({ path: '/login', query: { resume: key, other: 'ignored' } })
  expect(router.currentRoute.value.fullPath).toBe(expected)
})

it('rechecks the new owner’s routes when restoring an admin page', async () => {
  await router.push('/all-users?email=private')
  expect(router.currentRoute.value.fullPath).toBe('/login?resume=user')
  installPermissionRoutes(router, permsToRouter(['user:query']))
  session.authenticated = true
  await router.replace('/login?resume=user&other=ignored')
  expect(router.currentRoute.value.fullPath).toBe('/all-users')
  session.reset()
  await router.replace('/all-users?again=true')
  session.authenticated = true
  await router.replace('/login?resume=user&other=ignored')
  expect(router.currentRoute.value.fullPath).toBe('/inbox')
})

it('does not propagate private message IDs or unsupported paths', async () => {
  for (const path of ['/inbox/messages?id=private', '/unknown?q=private', '/login-fake']) {
    await router.push(path)
    expect(router.currentRoute.value.fullPath).toBe('/login')
  }
})

it('rejects URLs, arrays, inherited keys, and names outside the return list', async () => {
  session.authenticated = true
  for (const resume of ['//example.test', 'https://example.test', '%2F%2Fexample.test', ['email','user'], '__proto__', 'constructor', 'login', 'test']) {
    await router.push({ name: 'login', query: { resume } })
    expect(router.currentRoute.value.fullPath).toBe('/inbox')
  }
})
