// These are page identities, never user-supplied paths or query strings.
// Some routes only exist after the new owner's profile has loaded.
const pages = new Map([
  ['/inbox', 'email'], ['/unified', 'unified'], ['/settings', 'setting'],
  ['/starred', 'star'], ['/sent', 'send'], ['/drafts', 'draft'],
  ['/all-users', 'user'], ['/role', 'role'], ['/system-settings', 'sys-setting'],
  ['/invite-code', 'reg-key'], ['/all-mail', 'all-email'], ['/dashboard', 'analysis']
])
const allowed = new Set([...pages.values(), 'external', 'attention'])

export function loginLocation(route) {
  let resume = pages.get(route?.path)
  if (resume === 'setting' && route.hash === '#external-mailboxes') {
    resume = route.query?.health === 'attention' ? 'attention' : 'external'
  }
  return resume ? { name: 'login', query: { resume } } : { name: 'login' }
}

export function afterLogin(router, resume) {
  if (resume === undefined) return { name: 'layout' }
  if (!allowed.has(resume)) return { name: 'email' }
  if (resume === 'external' || resume === 'attention') {
    const target = { name: 'setting', hash: '#external-mailboxes' }
    if (resume === 'attention') target.query = { health: 'attention' }
    return target
  }
  return { name: router.hasRoute(resume) ? resume : 'email' }
}

// Keep the existing OAuth callback URL and state. Only carry one page key
// across the same-tab redirect, and discard it even on a mismatched callback.
const storageKey = 'oauthResumePage'
export function rememberOAuthPage(storage, resume) {
  storage.removeItem(storageKey)
  if (allowed.has(resume)) storage.setItem(storageKey, resume)
}

export function takeOAuthPage(storage, provider) {
  const resume = storage.getItem(storageKey)
  storage.removeItem(storageKey)
  if (storage.getItem('oauthProvider') === provider && allowed.has(resume)) return resume
}
